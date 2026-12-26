// Local orchestration of Herdr's connected machines. Only normalized metadata
// crosses the core connection; transcripts and credentials stay on their host.
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { atomicWriteJson, hashKey, isLockBusyError, withStoreLock } from "./util.mjs";
import { cleanEvent } from "./events.mjs";

const MOD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT_BYTES = 64 * 1024 * 1024;
const SAFE_SSH_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}$/;
export const REMOTE_PROTOCOL = 1;
export const GZIP_KIND = "insights-remote-gzip";

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function sshControlPath(target) {
  return path.join(os.tmpdir(), "herdr-ins-ssh", `${hashKey("ssh-ctl", String(target)).slice(0, 16)}.sock`);
}

export function canUseDirectSsh(machine) {
  return Boolean(machine && typeof machine.target === "string" && SAFE_SSH_TARGET_RE.test(machine.target) && !machine.via);
}

export async function ensureSshControlMaster(target, controlPath, { timeout = 8000, runner = execute } = {}) {
  await mkdir(path.dirname(controlPath), { recursive: true, mode: 0o700 });
  try {
    await runner("ssh", ["-o", "BatchMode=yes", "-S", controlPath, "-O", "check", "--", target], {
      timeout: Math.min(timeout, 1500),
    });
    return true;
  } catch { /* Start a dedicated mux master when none is alive. */ }
  await unlink(controlPath).catch(() => {});
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ssh",
      [
        "-f", "-N",
        "-o", "ControlMaster=yes",
        "-o", "ControlPersist=10m",
        "-o", `ControlPath=${controlPath}`,
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=6",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "LogLevel=ERROR",
        "--",
        target,
      ],
      { shell: false, stdio: "ignore" },
    );
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      reject(new Error("SSH ControlMaster timed out"));
    }, timeout);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(true);
      else reject(new Error(`SSH ControlMaster exited ${code}`));
    });
  });
}

export function execute(program, args, { input, timeout = 24000, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    let stdout = "", stderr = "", bytes = 0, failure = null;
    const timer = setTimeout(() => { failure = new Error("Remote request timed out"); child.kill("SIGKILL"); }, timeout);
    child.stdout.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > LIMIT_BYTES) { failure = new Error("Remote response exceeds limit"); child.kill("SIGKILL"); }
      else stdout += chunk;
    });
    child.stderr.on("data", (chunk) => { if (stderr.length < 4096) stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`Helper exited ${code}: ${stderr.slice(0, 500)}`));
      else resolve(stdout);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function text(value, fallback = "unknown") {
  return typeof value === "string" && value.length <= 4096 && !/[\u0000-\u001f]/.test(value) ? value : fallback;
}
function counter(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid usage counter");
  return value;
}

/** Explicit allowlist: never persist arbitrary remote JSON or source records. */
export function usageRows(rows) {
  if (!Array.isArray(rows) || rows.length > 500000) throw new Error("Invalid remote rows");
  return rows.map((row) => {
    if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(row.day)) throw new Error("Invalid usage day");
    const tokens = {};
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning"]) tokens[key] = counter(row.tokens?.[key] ?? 0);
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    return { day: row.day, session: text(row.session, ""), harness: text(row.harness),
      provider: text(row.provider), model: text(row.model), project: text(row.project, ""), tokens,
      messages: counter(row.messages ?? 0), activeMs: counter(row.activeMs ?? 0), longestTaskMs: counter(row.longestTaskMs ?? 0) };
  });
}

export function dayCoverage(rows) {
  let minDay = null;
  let maxDay = null;
  for (const row of rows ?? []) {
    const day = row?.day;
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (minDay === null || day < minDay) minDay = day;
    if (maxDay === null || day > maxDay) maxDay = day;
  }
  return minDay ? `${minDay} – ${maxDay}` : "No cached usage";
}

function cleanBucketPart(value, allowEmpty = false) {
  if (typeof value !== "string" || value.length > 4096 || /[\u0000-\u001f]/.test(value)) {
    throw new Error("Invalid bucket key");
  }
  if (!allowEmpty && !value) throw new Error("Invalid bucket key");
  return value;
}

export function cleanBucketKey(value) {
  if (typeof value !== "string" || value.length > 16384) throw new Error("Invalid bucket key");
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length !== 6) throw new Error("Invalid bucket key");
  const [day, session, harness, provider, model, project] = parsed;
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Invalid bucket key");
  return JSON.stringify([
    day,
    cleanBucketPart(session, true),
    cleanBucketPart(harness),
    cleanBucketPart(provider),
    cleanBucketPart(model),
    cleanBucketPart(project, true),
  ]);
}

export function exportSnapshot(snapshot, timezone, events = []) {
  const errors = counter(snapshot.stats?.errors ?? snapshot.scan?.errors ?? 0);
  const deferred = counter(snapshot.scan?.deferred ?? 0);
  const sourceErrors = Object.fromEntries(Object.entries(snapshot.scan?.sourceErrors ?? snapshot.sourceStats ?? {})
    .filter(([id]) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id))
    .map(([id, source]) => [id, counter(typeof source === "number" ? source : source?.errors ?? 0)])
    .filter(([, count]) => count > 0).slice(0, 32));
  const status = snapshot.scan?.status === "complete" && (errors || deferred) ? "degraded" : text(snapshot.scan?.status);
  // An error-free complete scan verifies freshness, even when it has no new rows.
  const committedTime = snapshot.scan?.dataAsOf !== undefined ? snapshot.scan.dataAsOf
    : snapshot.savedAt ?? snapshot.lastScanAt ?? snapshot.lastCompletedScanAt ?? null;
  const dataAsOf = snapshot.dataAsOf !== undefined ? snapshot.dataAsOf
    : status === "complete" ? snapshot.generatedAt : committedTime;
  if (dataAsOf !== null && (typeof dataAsOf !== "string" || !Number.isFinite(Date.parse(dataAsOf)))) throw new Error("Invalid data timestamp");
  const rows = usageRows(snapshot.rows);
  const activeKeys = new Set(rows.map(bucketKey));
  const removed = Array.isArray(snapshot.removed)
    ? [...new Set(snapshot.removed.map(cleanBucketKey))].filter((key) => !activeKeys.has(key))
    : [];
  return { version: REMOTE_PROTOCOL, kind: "insights-remote", timezone,
    generatedAt: snapshot.generatedAt, lastCompletedScanAt: snapshot.lastCompletedScanAt,
    dataAsOf,
    scan: { status, processed: counter(snapshot.scan?.processed ?? 0), total: counter(snapshot.scan?.total ?? 0), errors, deferred, sourceErrors },
    rows, ...(removed.length ? { removed } : {}), events: events.map(cleanEvent) };
}

export function bucketKey(row) {
  return JSON.stringify([row.day, row.session, row.harness, row.provider, row.model, row.project]);
}

export function rowFingerprint(row) {
  return hashKey(row);
}

export function isValidCursor(value) {
  return typeof value === "string" && /^[a-f0-9]{16,64}$/.test(value);
}

export function encodeWirePayload(payload, { compress = true } = {}) {
  const raw = JSON.stringify(payload);
  if (!compress || raw.length <= 1024) return raw;
  const compressed = gzipSync(Buffer.from(raw, "utf8"), { level: 6 }).toString("base64");
  const wrapped = JSON.stringify({ version: REMOTE_PROTOCOL, kind: GZIP_KIND, data: compressed });
  return wrapped.length < raw.length ? wrapped : raw;
}

export function decodeWirePayload(raw) {
  const parsed = JSON.parse(raw);
  if (parsed?.kind === GZIP_KIND) {
    if (parsed.version !== REMOTE_PROTOCOL || typeof parsed.data !== "string") {
      throw new Error("Incompatible compressed remote snapshot");
    }
    const inflated = gunzipSync(Buffer.from(parsed.data, "base64"), { maxOutputLength: LIMIT_BYTES });
    return JSON.parse(inflated.toString("utf8"));
  }
  return parsed;
}

export function diffExport(fullExport, previousCursorState) {
  const rowsIndex = Object.fromEntries(fullExport.rows.map((row) => [bucketKey(row), rowFingerprint(row)]));
  const eventIds = fullExport.events.map((event) => event.id);
  const nextCursor = hashKey("cursor", fullExport.timezone, rowsIndex, eventIds);
  const nextState = { version: 1, cursor: nextCursor, timezone: fullExport.timezone, rows: rowsIndex, eventIds };
  if (
    previousCursorState &&
    previousCursorState.timezone === fullExport.timezone &&
    previousCursorState.rows &&
    typeof previousCursorState.rows === "object" &&
    !Array.isArray(previousCursorState.rows) &&
    Array.isArray(previousCursorState.eventIds)
  ) {
    const deltaRows = fullExport.rows.filter((row) => {
      const key = bucketKey(row);
      return previousCursorState.rows[key] !== rowsIndex[key];
    });
    const removedSet = new Set(Array.isArray(fullExport.removed) ? fullExport.removed : []);
    for (const key of Object.keys(previousCursorState.rows)) {
      if (!Object.hasOwn(rowsIndex, key)) removedSet.add(key);
    }
    for (const key of Object.keys(rowsIndex)) removedSet.delete(key);
    const removed = [...removedSet];
    const seenEvents = new Set(previousCursorState.eventIds);
    const deltaEvents = fullExport.events.filter((event) => !seenEvents.has(event.id));
    return {
      payload: {
        ...fullExport,
        mode: "delta",
        cursor: nextCursor,
        rows: deltaRows,
        ...(removed.length ? { removed } : {}),
        events: deltaEvents,
      },
      nextState,
    };
  }
  return { payload: { ...fullExport, mode: "full", cursor: nextCursor }, nextState };
}

export function validateExport(value, timezone) {
  if (value?.version !== REMOTE_PROTOCOL || value.kind !== "insights-remote" || value.timezone !== timezone
    || !Number.isFinite(Date.parse(value.generatedAt))) throw new Error("Incompatible remote snapshot");
  if (value.mode !== undefined && value.mode !== "full" && value.mode !== "delta") {
    throw new Error("Incompatible remote snapshot");
  }
  if (value.cursor !== undefined && value.cursor !== null && !isValidCursor(value.cursor)) {
    throw new Error("Incompatible remote snapshot");
  }
  if (value.removed !== undefined && (!Array.isArray(value.removed) || value.removed.length > 500000)) {
    throw new Error("Invalid removed buckets");
  }
  const clean = exportSnapshot({ ...value, rows: usageRows(value.rows) }, timezone);
  if (Array.isArray(value.removed)) {
    const activeKeys = new Set(clean.rows.map(bucketKey));
    const removed = [...new Set(value.removed.map(cleanBucketKey))].filter((key) => !activeKeys.has(key));
    if (removed.length) clean.removed = removed;
  }
  // Event validation is centralized with locally captured events.
  if (!Array.isArray(value.events) || value.events.length > 500000) throw new Error("Invalid remote events");
  clean.events = value.events.map(cleanEvent);
  if (value.mode !== undefined) clean.mode = value.mode;
  if (value.cursor !== undefined && value.cursor !== null) clean.cursor = value.cursor;
  return clean;
}

async function readRegistry(file) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    if (value.version !== 1 || !value.machines || typeof value.machines !== "object" || Array.isArray(value.machines)) throw new Error("Invalid machine history");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, machines: {} };
    throw error;
  }
}

async function collectorBundle() {
  const files = {};
  for (const name of ["collector.mjs", "indexer.mjs", "remote-export.mjs"]) files[name] = await readFile(path.join(MOD_ROOT, name), "utf8");
  for (const name of (await readdir(path.join(MOD_ROOT, "core"))).sort()) {
    if (name.endsWith(".mjs")) files[`core/${name}`] = await readFile(path.join(MOD_ROOT, "core", name), "utf8");
  }
  return { files, revision: hashKey(files) };
}

// Constant program; all variable data arrives as JSON stdin, never shell text.
const DEPLOY = `const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
(async()=>{let data='';for await(const c of process.stdin)data+=c;const b=JSON.parse(data);
const root=path.join(os.homedir(),'.cache','herdr-insights','collectors',b.revision);
await fs.mkdir(root,{recursive:true,mode:448});
for(const [name,content]of Object.entries(b.files)){if(!/^(?:core\\/)?[a-z-]+\\.mjs$/.test(name))throw Error('Invalid file');
const target=path.join(root,name);await fs.mkdir(path.dirname(target),{recursive:true,mode:448});
try{await fs.writeFile(target,content,{flag:'wx',mode:384});}catch(e){if(e.code!=='EEXIST')throw e;
let same=false;try{same=(await fs.readFile(target,'utf8'))===content;}catch{}
if(!same){const tmp=target+'.'+process.pid+'.tmp';await fs.writeFile(tmp,content,{mode:384});await fs.rename(tmp,target);}}}
console.log(JSON.stringify({node:process.execPath,bundle:root}));})().catch(e=>{console.error(e.message);process.exitCode=1;});`;

class RemoteStepError extends Error {
  constructor(message, { step, timedOut = false, rawMessage = "", invalidateRuntime = false } = {}) {
    super(message);
    this.step = step;
    this.timedOut = timedOut;
    this.rawMessage = rawMessage;
    this.invalidateRuntime = invalidateRuntime;
  }
}

function isMissingRemoteRuntimeError(error, runtime) {
  if (!error || error.timedOut) return false;
  const raw = String(error.rawMessage ?? "");
  if (/Helper exited 12[67]\b|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|Cannot find package|No such file or directory|not found|ENOENT/i.test(raw)) {
    return true;
  }
  return Boolean(runtime?.bundle && raw.includes(runtime.bundle));
}

export function createRemoteExecutor(machine, { runner = execute, ensureMaster, deadline = Date.now() + 24000 } = {}) {
  const remaining = (maximum) => Math.max(1, Math.min(maximum, deadline - Date.now()));
  const formatStepError = (step, error, tool) => {
    const rawMessage = String(error?.message || "");
    const timedOut = /timed? out|timeout|deadline/i.test(rawMessage);
    const reason = timedOut ? "timed out"
      : error?.code === "ENOENT" ? `could not start ${tool}` : "failed";
    return new RemoteStepError(`Remote ${step} ${reason}.`, { step, timedOut, rawMessage });
  };
  let directSshFailed = process.env.HERDR_INSIGHTS_TRANSPORT === "hc" || !canUseDirectSsh(machine);
  let masterReady = false;
  const ensureMasterFn = ensureMaster ?? (runner === execute ? ensureSshControlMaster : async () => true);

  // Prefer a dedicated SSH ControlMaster so periodic Insights syncs never share
  // or stall Herdr's single `hc connect` pipe; fall back to `hc exec` if SSH fails.
  const runRemote = async (step, { hcArgs, sshCommand, input, timeout }) => {
    if (!directSshFailed) {
      const ctl = sshControlPath(machine.target);
      try {
        if (!masterReady) {
          await ensureMasterFn(machine.target, ctl, { timeout: remaining(8000), runner });
          masterReady = true;
        }
        const sshArgs = [
          "-T",
          ...(input === undefined ? ["-n"] : []),
          "-o", "BatchMode=yes",
          "-o", "ControlMaster=no",
          "-o", `ControlPath=${ctl}`,
          "-o", "ConnectTimeout=6",
          "-o", "LogLevel=ERROR",
          "--",
          machine.target,
          sshCommand,
        ];
        return await runner("ssh", sshArgs, { input, timeout: remaining(timeout) });
      } catch (error) {
        directSshFailed = true;
        if (remaining(timeout) < 3000) throw formatStepError(step, error, "ssh");
      }
    }
    try { return await runner("hc", hcArgs, { input, timeout: remaining(timeout) }); }
    catch (error) { throw formatStepError(step, error, "hc"); }
  };

  return { runRemote, remaining };
}

export async function syncMachine(machine, previous, bundle, timezone, runner = execute, { ensureMaster } = {}) {
  const { runRemote, remaining } = createRemoteExecutor(machine, { runner, ensureMaster });

  async function deployRuntime() {
    const node = (await runRemote("Node lookup", {
      hcArgs: ["exec", "--on", machine.name, "--timeout", "5", "--", "sh", "-lc", "command -v node"],
      sshCommand: "sh -lc 'command -v node'",
      timeout: 7000,
    })).trim();
    if (!node.startsWith("/") || /[\r\n\0]/.test(node)) {
      throw new RemoteStepError("Remote Node executable is unavailable.", { step: "Node lookup" });
    }
    return { ...JSON.parse(await runRemote("collector deployment", {
      hcArgs: ["exec", "--on", machine.name, "--timeout", "5", "-i", "--", node, "-e", DEPLOY],
      sshCommand: `${shellQuote(node)} -e ${shellQuote(DEPLOY)}`,
      input: JSON.stringify(bundle),
      timeout: 7000,
    })), revision: bundle.revision };
  }

  async function runExport(targetRuntime, cursor) {
    const envPairs = [
      `TZ=${timezone}`,
      `HERDR_INSIGHTS_MACHINE_ID=${machine.id}`,
      "HERDR_INSIGHTS_ACCEPT_GZIP=1",
    ];
    if (cursor) envPairs.push(`HERDR_INSIGHTS_CURSOR=${cursor}`);
    const remoteScript = path.join(targetRuntime.bundle, "remote-export.mjs");
    const execArgs = ["exec", "--on", machine.name, "--timeout", "18"];
    for (const pair of envPairs) execArgs.push("--env", pair);
    execArgs.push("--", targetRuntime.node, remoteScript);
    const sshCommand = `env ${envPairs.map(shellQuote).join(" ")} ${shellQuote(targetRuntime.node)} ${shellQuote(remoteScript)}`;
    return runRemote("usage export", { hcArgs: execArgs, sshCommand, timeout: 21000 });
  }

  let runtime = previous?.runtime;
  let deployedNow = false;
  if (!runtime || runtime.revision !== bundle.revision || !runtime.node || !runtime.bundle) {
    runtime = await deployRuntime();
    deployedNow = true;
  }
  const sentCursor = isValidCursor(previous?.cursor) && previous?.snapshot?.timezone === timezone && Array.isArray(previous?.snapshot?.rows)
    ? previous.cursor
    : null;
  let raw;
  try {
    raw = await runExport(runtime, sentCursor);
  } catch (error) {
    if (!deployedNow && !error?.timedOut) {
      if (isMissingRemoteRuntimeError(error, runtime) && remaining(21000) >= 4000) {
        try {
          runtime = await deployRuntime();
          deployedNow = true;
          raw = await runExport(runtime, sentCursor);
        } catch (retryError) {
          if (!retryError?.timedOut && retryError instanceof RemoteStepError) retryError.invalidateRuntime = true;
          throw retryError;
        }
      } else {
        if (error instanceof RemoteStepError) error.invalidateRuntime = true;
        throw error;
      }
    } else {
      throw error;
    }
  }
  const incoming = validateExport(decodeWirePayload(raw), timezone);
  if (incoming.mode === "delta" && !sentCursor) {
    throw new Error("Unexpected delta snapshot without cursor");
  }
  const mode = incoming.mode ?? "full";
  const removed = incoming.removed ?? [];
  const nextCursor = isValidCursor(incoming.cursor) ? incoming.cursor : null;
  delete incoming.mode;
  delete incoming.cursor;
  delete incoming.removed;
  // Retain accepted history even if a remote store is reset or logs disappear.
  // Repeated buckets replace previous values, never add the same export twice,
  // while explicitly invalidated or revised active-session buckets are dropped.
  const rows = new Map((previous?.snapshot?.timezone === timezone ? previous.snapshot.rows : []).map((row) => [bucketKey(row), row]));
  for (const key of removed) rows.delete(key);
  if (mode === "full" && incoming.scan?.status === "complete") {
    const incomingKeys = new Set(incoming.rows.map(bucketKey));
    const activeSessions = new Set(incoming.rows.map((row) => row.session).filter(Boolean));
    for (const [key, existing] of rows) {
      if (existing.session && activeSessions.has(existing.session) && !incomingKeys.has(key)) {
        rows.delete(key);
      }
    }
  }
  for (const row of incoming.rows) rows.set(bucketKey(row), row);
  const events = new Map((previous?.snapshot?.events ?? []).map((event) => [event.id, cleanEvent(event)]));
  for (const event of incoming.events) events.set(event.id, event);
  incoming.rows = [...rows.values()]; incoming.events = [...events.values()];
  return { runtime, snapshot: incoming, cursor: nextCursor, syncedAt: new Date().toISOString(), retryPending: false, error: null };
}

/** Discovery is dynamic. Removed/offline hosts stay in the registry indefinitely. */
export async function fleetSnapshots(storePath, { refresh = false, runner = execute, now = Date.now() } = {}) {
  const file = path.join(path.dirname(storePath), "fleet.json");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const warnings = [];
  let registry = await readRegistry(file);
  let connectionKnown = false;
  if (refresh) {
    try {
      await withStoreLock(file, async () => {
        registry = await readRegistry(file);
        const discovery = JSON.parse(await runner("hc", ["machine", "ls"], { timeout: 3000 }));
        if (!Array.isArray(discovery.machines)) throw new Error("Invalid Herdr machine list");
        connectionKnown = true;
        for (const value of Object.values(registry.machines)) {
          value.listed = false;
          value.connected = false;
        }
        for (const machine of discovery.machines) {
          if (machine.temporary || !machine.id || !machine.name) continue;
          const key = hashKey("machine", machine.id);
          const previous = registry.machines[key];
          registry.machines[key] = { ...previous, id: machine.id, name: machine.name, listed: true,
            target: typeof machine.target === "string" && machine.target ? machine.target : (previous?.target ?? null),
            via: machine.via !== undefined ? Boolean(machine.via) : Boolean(previous?.via),
            connected: machine.state === "connected", lastSeenAt: new Date(now).toISOString() };
        }
        const due = Object.values(registry.machines).filter((machine) => {
          if (!machine.connected) return false;
          if (!machine.attemptedAt || (!machine.error && machine.snapshot?.timezone !== timezone)) return true;
          const scanning = !machine.error && ["partial", "running", "starting"].includes(machine.snapshot?.scan?.status);
          const interval = machine.retryPending || scanning ? 3000 : 60000;
          return now - Date.parse(machine.attemptedAt) >= interval;
        });
        // At most two concurrent remote requests keep each refresh bounded.
        due.sort((a, b) => Date.parse(a.attemptedAt ?? 0) - Date.parse(b.attemptedAt ?? 0));
        if (due.length) {
          const bundle = await collectorBundle();
          await Promise.all(due.slice(0, 2).map(async (machine) => {
            machine.attemptedAt = new Date(now).toISOString();
            try { Object.assign(machine, await syncMachine(machine, machine, bundle, timezone, runner)); }
            catch (error) {
              if (error?.invalidateRuntime) machine.runtime = null;
              machine.retryPending = !machine.error;
              const step = error instanceof RemoteStepError ? error.message : "Collector response could not be processed.";
              const retained = machine.snapshot ? "Showing the last successful snapshot." : "No remote snapshot yet.";
              machine.error = `Remote refresh failed. ${step} ${retained}`;
            }
          }));
        }
        await atomicWriteJson(file, registry);
      }, { timeoutMs: 0 });
    } catch (error) {
      warnings.push(isLockBusyError(error) ? "Remote refresh already in progress." : "Cannot refresh Herdr machines; retained machine history is shown.");
    }
  }
  const rows = [], machines = [], events = [];
  for (const machine of Object.values(registry.machines)) {
    let snapshot = null;
    try { if (machine.snapshot?.timezone === timezone) snapshot = validateExport(machine.snapshot, timezone); }
    catch { warnings.push(`Invalid cached snapshot for ${text(machine.name)}.`); }
    const name = text(machine.name), id = `remote:${text(machine.id)}`;
    const scan = snapshot?.scan;
    const scanStatus = scan?.status ?? "pending";
    const dataAsOf = snapshot?.dataAsOf ?? null;
    const stale = snapshot && (!dataAsOf || now - Date.parse(dataAsOf) > 10 * 60 * 1000);
    const failedSources = Object.entries(scan?.sourceErrors ?? {}).map(([source, count]) => `${source}: ${count}`).join(", ");
    const issues = [
      scan?.errors ? `${scan.errors} scan ${scan.errors === 1 ? "error" : "errors"}${failedSources ? ` (${failedSources})` : ""}` : null,
      scan?.deferred ? `${scan.deferred} ${scan.deferred === 1 ? "file" : "files"} deferred after repeated timeouts` : null,
    ].filter(Boolean);
    const freshnessError = stale ? "Usage data has not advanced for over 10 minutes or has no saved timestamp; the last sync may contain old data." : null;
    const error = machine.listed === false ? null : machine.error ?? (issues.length ? issues.join(" · ") : freshnessError);
    const status = machine.listed === false ? "retired" : !machine.connected ? "offline" : (machine.error || (stale && scanStatus !== "degraded")) ? "stale" : scanStatus;
    const continuing = machine.connected && (machine.retryPending === true || (!machine.error && ["partial", "running", "starting", "pending"].includes(scanStatus)));
    machines.push({ id, name, status, continuing, dataAsOf, syncedAt: machine.syncedAt ?? null, lastCompletedScanAt: snapshot?.lastCompletedScanAt ?? null,
      processed: scan?.processed ?? 0, total: scan?.total ?? 0, coverage: dayCoverage(snapshot?.rows ?? []), error, coverageIssue: machine.connected ? error : null,
      network: machine.network ?? null });
    if (error) warnings.push(`${name}: ${error}`);
    for (const row of snapshot?.rows ?? []) rows.push({ ...row, machine: id, session: row.session ? `${id}:${row.session}` : "" });
    for (const event of snapshot?.events ?? []) events.push({ ...event, machine: id });
  }
  return { rows, machines, events, warnings, connectionKnown };
}

export function mergeFleet(local, fleet) {
  const localErrors = local.scan?.errors ?? local.stats?.errors ?? 0;
  const localDeferred = local.scan?.deferred ?? 0;
  const localIssue = local.scan?.error
    ?? (localErrors || localDeferred
      ? [
        localErrors ? `${localErrors} scan ${localErrors === 1 ? "error" : "errors"}` : null,
        localDeferred ? `${localDeferred} ${localDeferred === 1 ? "file" : "files"} deferred after repeated timeouts` : null,
      ].filter(Boolean).join(" · ")
      : null);
  const localSyncedAt = local.lastCompletedScanAt ?? local.lastScanAt ?? local.generatedAt ?? null;
  return { ...local, rows: [...local.rows.map((row) => ({ ...row, machine: "local", session: row.session ? `local:${row.session}` : "" })), ...fleet.rows],
    machines: [{ id: "local", name: "This Mac", status: local.scan?.status ?? "complete",
      syncedAt: localSyncedAt, dataAsOf: local.scan?.dataAsOf ?? localSyncedAt,
      lastCompletedScanAt: local.lastCompletedScanAt ?? null,
      processed: local.scan?.processed ?? local.stats?.files ?? 0,
      total: local.scan?.total ?? local.stats?.files ?? 0,
      coverage: dayCoverage(local.rows), error: localIssue, coverageIssue: localIssue }, ...fleet.machines],
    events: fleet.events, warnings: [...(local.warnings ?? []), ...fleet.warnings] };
}
