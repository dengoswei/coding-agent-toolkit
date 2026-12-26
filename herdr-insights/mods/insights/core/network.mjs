// Per-machine SSH network inspection and safe local tunnel reset.
// Only inspects or resets the local Herdr SSH client process; never restarts
// remote herdr-core or touches running remote agent terminals.
import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { execute } from "./fleet.mjs";
import { atomicWriteJson, hashKey, withStoreLock } from "./util.mjs";

const SSH_SOCKET_RE = /-S\s+\S+\/herdr-core\/\S+\/ssh-[0-9a-f]+/;
const LSOF_TCP_RE = /TCP\s+(\S+)->(\S+)\s+\(ESTABLISHED\)/;
const VALID_MACHINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SSH_FASTPATH_BIN = "/Users/bytedance/.local/bin/ssh-fastpath";

export const SENDQ_CONGESTED_BYTES = 2048;
export const LATENCY_HIGH_MS = 1500;
export const SUBOPTIMAL_DELTA_MS = 100;
export const SUBOPTIMAL_RATIO = 1.5;

function normalizeIp(ip) {
  return String(ip ?? "").split("%", 1)[0].replace(/^\[|\]$/g, "");
}

function splitHostPortLsof(endpoint) {
  if (endpoint.startsWith("[")) {
    const idx = endpoint.lastIndexOf("]:");
    if (idx < 0) return null;
    return [normalizeIp(endpoint.slice(1, idx)), Number(endpoint.slice(idx + 2))];
  }
  const idx = endpoint.lastIndexOf(":");
  if (idx < 0) return null;
  return [normalizeIp(endpoint.slice(0, idx)), Number(endpoint.slice(idx + 1))];
}

function splitHostPortNetstat(endpoint) {
  const idx = endpoint.lastIndexOf(".");
  if (idx < 0) return null;
  return [normalizeIp(endpoint.slice(0, idx)), Number(endpoint.slice(idx + 1))];
}

export function parseIfconfig(output) {
  const ipToIface = {};
  const ifaceIps = {};
  let current = null;
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (line && !/^\s/.test(line) && line.includes(":")) {
      current = line.split(":", 1)[0].trim();
      ifaceIps[current] ??= { tcp4: [], tcp6: [] };
      continue;
    }
    if (!current) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("inet ")) {
      const parts = trimmed.split(/\s+/);
      if (parts[1]) {
        const ip = normalizeIp(parts[1]);
        ipToIface[ip] = current;
        ifaceIps[current].tcp4.push(ip);
      }
    } else if (trimmed.startsWith("inet6 ")) {
      const parts = trimmed.split(/\s+/);
      if (parts[1]) {
        const ip = normalizeIp(parts[1]);
        if (!ip.startsWith("fe80:")) ipToIface[ip] = current;
        ifaceIps[current].tcp6.push(ip);
      }
    }
  }
  return { ipToIface, ifaceIps };
}

export function parseLsofRows(output) {
  const rows = {};
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 9 || !/^\d+$/.test(parts[1])) continue;
    const pid = Number(parts[1]);
    const match = LSOF_TCP_RE.exec(line);
    if (!match) continue;
    const local = splitHostPortLsof(match[1]);
    const foreign = splitHostPortLsof(match[2]);
    if (!local || !foreign || !Number.isFinite(local[1]) || !Number.isFinite(foreign[1])) continue;
    rows[pid] = {
      proto: foreign[0].includes(":") ? "tcp6" : "tcp4",
      localIp: local[0],
      localPort: local[1],
      foreignIp: foreign[0],
      foreignPort: foreign[1],
    };
  }
  return rows;
}

export function parseNetstatRows(output, pids) {
  const wanted = new Set(pids.map((pid) => Number(pid)));
  const rows = {};
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 11 || parts[5] !== "ESTABLISHED") continue;
    const colonIdx = parts[10].lastIndexOf(":");
    if (colonIdx < 0) continue;
    const pid = Number(parts[10].slice(colonIdx + 1));
    if (!Number.isFinite(pid) || !wanted.has(pid)) continue;
    const local = splitHostPortNetstat(parts[3]);
    const foreign = splitHostPortNetstat(parts[4]);
    if (!local || !foreign) continue;
    const recvQ = Number(parts[1]);
    const sendQ = Number(parts[2]);
    const rxBytes = Number(parts[6]);
    const txBytes = Number(parts[7]);
    const rhiwat = Number(parts[8]);
    const shiwat = Number(parts[9]);
    if (!Number.isFinite(sendQ)) continue;
    rows[pid] = {
      proto: parts[0],
      recvQ,
      sendQ,
      localIp: local[0],
      localPort: local[1],
      foreignIp: foreign[0],
      foreignPort: foreign[1],
      rxBytes,
      txBytes,
      rhiwat,
      shiwat,
    };
  }
  return rows;
}

export function parseRouteIface(output) {
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("interface:")) {
      return trimmed.slice("interface:".length).trim() || null;
    }
  }
  return null;
}

export function matchHerdrSshProcesses(psOutput, machines) {
  const matched = {};
  for (const line of String(psOutput ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+\d+\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const cmd = match[2];
    if (!SSH_SOCKET_RE.test(cmd) || !cmd.includes("herdr-core") || !cmd.includes("connect")) continue;
    const tokens = cmd.split(/\s+/);
    for (const machine of machines) {
      const name = machine?.name || "";
      const target = machine?.target || "";
      if ((target && tokens.includes(target)) || (name && tokens.includes(name))) {
        matched[name] = pid;
        break;
      }
    }
  }
  return matched;
}

export function findChildPids(psOutput, parentPids = []) {
  const wanted = new Set(parentPids.map((p) => Number(p)).filter(Number.isFinite));
  const childMap = new Map([...wanted].map((p) => [p, [p]]));
  if (!wanted.size) return childMap;
  for (const line of String(psOutput ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (wanted.has(ppid) && pid !== ppid) {
      childMap.get(ppid).push(pid);
    }
  }
  return childMap;
}

export function classifyMachineNetwork({
  connected = false,
  conn = null,
  sshIface = null,
  routeIface = null,
  sendQ = null,
  latencyMs = null,
  tcpRttMs = null,
  bestIface = null,
  bestRttMs = null,
  hasPathProbe = false,
  hcLsOk = true,
  hcLsHasRemote = true,
  requireSocket = true,
} = {}) {
  if (!connected || (requireSocket && !conn)) return "disconnected";
  if (requireSocket && (!sshIface || sshIface === "missing")) return "route_mismatch";
  if (!hasPathProbe && routeIface && sshIface !== routeIface) return "route_mismatch";
  if (Number.isFinite(sendQ) && sendQ > SENDQ_CONGESTED_BYTES) return "congested";
  if (
    hasPathProbe &&
    bestIface &&
    bestIface !== sshIface &&
    Number.isFinite(tcpRttMs) &&
    Number.isFinite(bestRttMs) &&
    tcpRttMs - bestRttMs >= SUBOPTIMAL_DELTA_MS &&
    tcpRttMs >= bestRttMs * SUBOPTIMAL_RATIO
  ) {
    return "suboptimal";
  }
  if (!hcLsOk || !hcLsHasRemote || (Number.isFinite(latencyMs) && latencyMs > LATENCY_HIGH_MS)) {
    return "latency_high";
  }
  return "ok";
}

export async function defaultProbePaths(host, port, timeoutMs = 1500, runner = execute) {
  if (!host || !Number.isFinite(Number(port))) return null;
  try {
    const stdout = await runner(
      SSH_FASTPATH_BIN,
      ["--probe", "--timeout-ms", String(timeoutMs), String(host), String(port)],
      { timeout: timeoutMs + 1000 },
    );
    const parsed = JSON.parse(String(stdout ?? "").trim());
    return {
      best: parsed?.best ?? null,
      candidates: Array.isArray(parsed?.candidates) ? parsed.candidates : [],
    };
  } catch {
    return null;
  }
}

function defaultTcpProbe(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const done = (ok, error = null) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve({ ok, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true, null));
    socket.once("timeout", () => done(false, "TCP connect timed out"));
    socket.once("error", (err) => done(false, err?.message || "TCP connect failed"));
  });
}

async function safeExec(runner, program, args, timeout) {
  try {
    const stdout = await runner(program, args, { timeout });
    return { ok: true, stdout, error: null };
  } catch (error) {
    return { ok: false, stdout: "", error: error?.message || String(error) };
  }
}

function normalizeMachineList(machines = []) {
  return (Array.isArray(machines) ? machines : [])
    .filter((m) => m && m.listed !== false && m.status !== "retired" && !m.temporary && m.id && m.name && !String(m.id).startsWith("local"))
    .map((m) => ({
      id: String(m.id).replace(/^remote:/, ""),
      name: String(m.name),
      target: String(m.target || m.name),
      connected: m.state ? m.state === "connected" : Boolean(m.connected),
    }));
}

export async function inspectMachineNetworks(
  machines = [],
  { runner = execute, platform = process.platform, now = Date.now, probePaths } = {},
) {
  const checkedAt = new Date(now()).toISOString();
  const activeProbePaths = probePaths !== undefined ? probePaths : (runner === execute ? defaultProbePaths : null);
  const discoveryRes = await safeExec(runner, "hc", ["machine", "ls", "--json"], 2500);
  let liveMachines;
  if (discoveryRes.ok) {
    try {
      const parsed = JSON.parse(discoveryRes.stdout);
      if (Array.isArray(parsed?.machines)) liveMachines = parsed.machines;
    } catch { /* fallback to passed machines */ }
  }
  const merged = normalizeMachineList(liveMachines ?? machines);
  const resultMachines = {};
  if (!merged.length) return { checkedAt, machines: resultMachines };

  // Overlap `hc ls --json` with local socket inspection and `ssh-fastpath --probe`
  // so an unreachable-interface probe (1500ms) does not starve the 3.5s/6s refresh budget.
  const lsPromise = (async () => {
    const lsStart = now();
    const lsRes = await safeExec(runner, "hc", ["ls", "--json"], 3000);
    const latencyMs = Math.max(0, Math.round(now() - lsStart));
    let hcLsOk = false;
    let hcLsHasRemote = false;
    if (lsRes.ok) {
      try {
        const parsed = JSON.parse(lsRes.stdout);
        const terms = Array.isArray(parsed) ? parsed : parsed?.terminals;
        if (Array.isArray(terms)) {
          hcLsOk = true;
          hcLsHasRemote = terms.some((t) => typeof t?.address === "string" && t.address.includes("/"));
        }
      } catch { /* ignore */ }
    }
    return { lsRes, latencyMs, hcLsOk, hcLsHasRemote };
  })();

  if (platform !== "darwin") {
    const { lsRes, latencyMs, hcLsOk, hcLsHasRemote } = await lsPromise;
    for (const m of merged) {
      const remoteId = `remote:${m.id}`;
      const status = classifyMachineNetwork({
        connected: m.connected,
        latencyMs,
        hcLsOk,
        hcLsHasRemote,
        requireSocket: false,
      });
      resultMachines[remoteId] = {
        id: remoteId,
        name: m.name,
        target: m.target,
        status,
        sshPid: null,
        socketPid: null,
        sshIface: null,
        localIp: null,
        routeIface: null,
        routeIp: null,
        foreignIp: null,
        foreignPort: null,
        sendQ: null,
        rhiwat: null,
        tcpRttMs: null,
        bestIface: null,
        bestRttMs: null,
        pathCandidates: null,
        latencyMs,
        checkedAt,
        detail: status === "ok" ? null : (lsRes.error || status),
      };
    }
    return { checkedAt, machines: resultMachines };
  }

  const [psRes, ifRes] = await Promise.all([
    safeExec(runner, "/bin/ps", ["-eo", "pid=,ppid=,command="], 2500),
    safeExec(runner, "/sbin/ifconfig", [], 2500),
  ]);
  const sshPids = psRes.ok ? matchHerdrSshProcesses(psRes.stdout, merged) : {};
  const { ipToIface, ifaceIps } = ifRes.ok ? parseIfconfig(ifRes.stdout) : { ipToIface: {}, ifaceIps: {} };
  const parentPidList = Object.values(sshPids);
  const childMap = psRes.ok ? findChildPids(psRes.stdout, parentPidList) : new Map();
  const pidList = [...new Set([...parentPidList, ...[...childMap.values()].flat()])];

  let lsofRows = {};
  let netstatRows = {};
  if (pidList.length) {
    const [lsofRes, netstatRes] = await Promise.all([
      safeExec(runner, "/usr/sbin/lsof", ["-n", "-P", "-a", "-p", pidList.join(","), "-iTCP", "-sTCP:ESTABLISHED"], 2500),
      safeExec(runner, "/usr/sbin/netstat", ["-anv", "-p", "tcp"], 2500),
    ]);
    if (lsofRes.ok) lsofRows = parseLsofRows(lsofRes.stdout);
    if (netstatRes.ok) netstatRows = parseNetstatRows(netstatRes.stdout, pidList);
  }

  const routeCache = new Map();
  const pathProbeCache = new Map();
  const inspected = [];
  for (const m of merged) {
    const remoteId = `remote:${m.id}`;
    const pid = sshPids[m.name] ?? null;
    const searchPids = pid !== null ? (childMap.get(pid) ?? [pid]) : [];
    let socketPid = null;
    let linfo = null;
    let ninfo = null;
    for (const candPid of searchPids) {
      const li = lsofRows[candPid] ?? null;
      const ni = netstatRows[candPid] ?? null;
      if (li || ni) {
        socketPid = candPid;
        linfo = li;
        ninfo = ni;
        break;
      }
    }
    const conn = (linfo || ninfo) ? { ...(ninfo ?? {}), ...(linfo ?? {}) } : null;

    let sshIface = null;
    let routeIface = null;
    let routeIp = null;
    let tcpRttMs = null;
    let bestIface = null;
    let bestRttMs = null;
    let pathCandidates = null;
    let hasPathProbe = false;

    if (conn) {
      sshIface = ipToIface[conn.localIp] ?? "missing";
      const routeKey = `${conn.proto}:${conn.foreignIp}`;
      if (!routeCache.has(routeKey)) {
        const routeArgs = ["-n", "get", ...(conn.proto === "tcp6" ? ["-inet6"] : []), conn.foreignIp];
        const routeRes = await safeExec(runner, "/sbin/route", routeArgs, 2500);
        routeCache.set(routeKey, routeRes.ok ? parseRouteIface(routeRes.stdout) : null);
      }
      routeIface = routeCache.get(routeKey);
      if (routeIface && ifaceIps[routeIface]) {
        const list = ifaceIps[routeIface][conn.proto] ?? [];
        routeIp = list[0] ?? null;
      }

      if (activeProbePaths && conn.foreignIp && conn.foreignPort) {
        const probeKey = `${conn.foreignIp}:${conn.foreignPort}`;
        if (!pathProbeCache.has(probeKey)) {
          const probed = await activeProbePaths(conn.foreignIp, conn.foreignPort, 1500).catch(() => null);
          pathProbeCache.set(probeKey, probed);
        }
        const probeRes = pathProbeCache.get(probeKey);
        if (probeRes) {
          const cands = Array.isArray(probeRes.candidates) ? probeRes.candidates : [];
          pathCandidates = cands;
          const best = probeRes.best ?? null;
          bestIface = best?.iface ?? null;
          bestRttMs = Number.isFinite(best?.rttMs) ? best.rttMs : null;
          const exactCand = cands.find((c) => c.iface === sshIface && c.proto === conn.proto && c.ok)
            ?? cands.find((c) => c.iface === sshIface && c.ok)
            ?? (best && best.iface === sshIface ? best : null);
          tcpRttMs = Number.isFinite(exactCand?.rttMs) ? exactCand.rttMs : null;
          hasPathProbe = Boolean(best || cands.some((c) => c.ok));
        }
      }
    }

    inspected.push({
      m,
      remoteId,
      pid,
      socketPid,
      conn,
      sshIface,
      routeIface,
      routeIp,
      tcpRttMs,
      bestIface,
      bestRttMs,
      pathCandidates,
      hasPathProbe,
      sendQ: ninfo?.sendQ ?? null,
      rhiwat: ninfo?.rhiwat ?? null,
    });
  }

  const { lsRes, latencyMs, hcLsOk, hcLsHasRemote } = await lsPromise;
  for (const item of inspected) {
    const {
      m,
      remoteId,
      pid,
      socketPid,
      conn,
      sshIface,
      routeIface,
      routeIp,
      tcpRttMs,
      bestIface,
      bestRttMs,
      pathCandidates,
      hasPathProbe,
      sendQ,
      rhiwat,
    } = item;
    const status = classifyMachineNetwork({
      connected: m.connected,
      conn,
      sshIface,
      routeIface,
      sendQ,
      latencyMs,
      tcpRttMs,
      bestIface,
      bestRttMs,
      hasPathProbe,
      hcLsOk,
      hcLsHasRemote,
      requireSocket: true,
    });
    let detail = null;
    if (status === "route_mismatch") {
      detail = `SSH on ${sshIface ?? "missing"} (${conn?.localIp ?? "?"}), route expects ${routeIface} (${routeIp ?? "?"})`;
    } else if (status === "congested") {
      detail = `SSH send queue ${sendQ} B`;
    } else if (status === "suboptimal") {
      detail = `SSH on ${sshIface} (${Math.round(tcpRttMs)}ms), ${bestIface} is faster (${Math.round(bestRttMs)}ms)`;
    } else if (status === "latency_high") {
      const ifacePrefix = sshIface
        ? `SSH on ${sshIface}${Number.isFinite(tcpRttMs) ? ` (${Math.round(tcpRttMs)}ms)` : ""}, `
        : "";
      detail = lsRes.ok ? `${ifacePrefix}hc ls took ${latencyMs} ms` : (lsRes.error || "hc ls failed");
    } else if (status === "disconnected") {
      detail = m.connected ? "No established Herdr SSH socket" : "Machine disconnected";
    }

    resultMachines[remoteId] = {
      id: remoteId,
      name: m.name,
      target: m.target,
      status,
      sshPid: pid,
      socketPid,
      sshIface,
      localIp: conn?.localIp ?? null,
      routeIface,
      routeIp,
      foreignIp: conn?.foreignIp ?? null,
      foreignPort: conn?.foreignPort ?? null,
      sendQ,
      rhiwat,
      tcpRttMs,
      bestIface,
      bestRttMs,
      pathCandidates,
      latencyMs,
      checkedAt,
      detail,
    };
  }

  return { checkedAt, machines: resultMachines };
}

async function readFleetMachines(storePath) {
  const file = path.join(path.dirname(storePath), "fleet.json");
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return Object.values(parsed?.machines ?? {});
  } catch {
    return [];
  }
}

export async function persistMachineNetworks(storePath, networksById) {
  if (!networksById || typeof networksById !== "object") return;
  const file = path.join(path.dirname(storePath), "fleet.json");
  try {
    await withStoreLock(file, async () => {
      let registry;
      try {
        registry = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (registry?.version !== 1 || !registry.machines || typeof registry.machines !== "object") return;
      let changed = false;
      for (const machine of Object.values(registry.machines)) {
        const remoteId = `remote:${machine.id}`;
        const netInfo = networksById[remoteId] ?? networksById[machine.id];
        if (netInfo) {
          machine.network = netInfo;
          changed = true;
        }
      }
      if (changed) await atomicWriteJson(file, registry);
    }, { timeoutMs: 1000 });
  } catch { /* Network status persistence is best-effort. */ }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultKillPid = (pid, sig) => process.kill(pid, sig);

export async function resetMachineNetwork(
  storePath,
  machineName,
  {
    runner = execute,
    platform = process.platform,
    killPid = defaultKillPid,
    probeTcp = defaultTcpProbe,
    probePaths,
    sleepFn = defaultSleep,
    now = Date.now,
  } = {},
) {
  if (!VALID_MACHINE_NAME_RE.test(String(machineName ?? ""))) {
    throw new Error("Invalid machine name");
  }
  const activeProbePaths = probePaths !== undefined ? probePaths : (runner === execute ? defaultProbePaths : null);
  const fleetMachines = await readFleetMachines(storePath);
  const inspectedBefore = await inspectMachineNetworks(fleetMachines, { runner, platform, now, probePaths: activeProbePaths });
  const before = Object.values(inspectedBefore.machines).find(
    (entry) => entry.name === machineName || entry.target === machineName || entry.id === machineName,
  );
  if (!before) {
    throw new Error(`Unknown machine: ${machineName}`);
  }

  const oldPid = before.sshPid;
  if (oldPid === null) {
    const afterCheck = await inspectMachineNetworks(fleetMachines, { runner, platform, now, probePaths: activeProbePaths });
    await persistMachineNetworks(storePath, afterCheck.machines);
    const current = afterCheck.machines[before.id] ?? before;
    return {
      version: 1,
      kind: "insights-network-reset",
      ok: false,
      machine: before.name,
      id: before.id,
      action: "skipped",
      oldPid: null,
      newPid: null,
      before,
      after: current,
      checkedAt: afterCheck.checkedAt,
      message: "No local Herdr SSH process found for this machine.",
    };
  }

  if (before.foreignIp && Number.isFinite(before.foreignPort)) {
    let reachable = null;
    let reachErr = null;
    if (activeProbePaths) {
      const pathProbe = await activeProbePaths(before.foreignIp, Number(before.foreignPort), 2000).catch(() => null);
      if (pathProbe) {
        reachable = Boolean(pathProbe.best);
        reachErr = reachable ? null : "no reachable interface path";
      }
    }
    if (reachable === null) {
      const probe = await probeTcp(before.foreignIp, Number(before.foreignPort), 3000);
      reachable = probe.ok;
      reachErr = probe.error;
    }
    if (!reachable) {
      return {
        version: 1,
        kind: "insights-network-reset",
        ok: false,
        machine: before.name,
        id: before.id,
        action: "skipped",
        oldPid,
        newPid: oldPid,
        before,
        after: before,
        checkedAt: new Date(now()).toISOString(),
        message: `Target unreachable on current route (${reachErr}); kept existing SSH.`,
      };
    }
  }

  try {
    killPid(oldPid, "SIGTERM");
  } catch (error) {
    if (error?.code !== "ESRCH") {
      throw new Error(`Could not stop SSH process ${oldPid}: ${error?.message || error}`);
    }
  }

  let newPid = null;
  const deadline = now() + 10000;
  while (now() < deadline) {
    await sleepFn(500);
    const probe = await inspectMachineNetworks(fleetMachines, { runner, platform, now, probePaths: activeProbePaths });
    const cand = probe.machines[before.id];
    if (cand && cand.sshPid && cand.sshPid !== oldPid && cand.status !== "disconnected") {
      newPid = cand.sshPid;
      await persistMachineNetworks(storePath, probe.machines);
      const rttLabel = cand.tcpRttMs != null
        ? `${Math.round(cand.tcpRttMs)}ms`
        : (cand.latencyMs != null ? `${cand.latencyMs}ms` : null);
      return {
        version: 1,
        kind: "insights-network-reset",
        ok: true,
        machine: before.name,
        id: before.id,
        action: "reconnected",
        oldPid,
        newPid,
        before,
        after: cand,
        checkedAt: probe.checkedAt,
        message: `Reconnected SSH (${before.sshIface ?? "?"} -> ${cand.sshIface ?? "?"}${rttLabel ? `, ${rttLabel}` : ""}).`,
      };
    }
  }

  const finalCheck = await inspectMachineNetworks(fleetMachines, { runner, platform, now, probePaths: activeProbePaths });
  await persistMachineNetworks(storePath, finalCheck.machines);
  const after = finalCheck.machines[before.id] ?? before;
  return {
    version: 1,
    kind: "insights-network-reset",
    ok: Boolean(after.sshPid && after.sshPid !== oldPid),
    machine: before.name,
    id: before.id,
    action: after.sshPid && after.sshPid !== oldPid ? "reconnected" : "restarting",
    oldPid,
    newPid: after.sshPid ?? null,
    before,
    after,
    checkedAt: finalCheck.checkedAt,
    message: after.sshPid && after.sshPid !== oldPid
      ? `Reconnected SSH (${before.sshIface ?? "?"} -> ${after.sshIface ?? "?"}).`
      : "Sent SIGTERM to local SSH; waiting for herdr-core to finish reconnecting.",
  };
}
