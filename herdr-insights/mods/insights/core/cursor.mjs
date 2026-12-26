// Cursor's local billing cache is account-wide, not attributable to a session
// or machine. Never substitute context-window occupancy for consumed tokens.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRemoteExecutor, execute, shellQuote } from "./fleet.mjs";
import { atomicWriteJson, hashKey, localDay, withStoreLock } from "./util.mjs";

export const CURSOR_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
export const CURSOR_RETRY_INTERVAL_MS = 5 * 60 * 1000;
export const CURSOR_STALE_GRACE_MS = 6 * 60 * 60 * 1000;

function isEncryptedStorageToken(token) {
  return typeof token === "string" && token.startsWith("cursor-safe-storage");
}

class CursorUsageError extends Error {
  constructor(message, { transient = false } = {}) {
    super(message);
    this.transient = transient;
  }
}

export function parseBillingCache(value) {
  const rows = new Map();
  for (const chart of value?.charts ?? []) {
    if (chart.spendType !== "all" || !Number.isFinite(Number(chart.fetchedAt))) continue;
    let response;
    try { response = typeof chart.response === "string" ? JSON.parse(chart.response) : chart.response; } catch { continue; }
    for (const item of response?.dailySpend ?? []) {
      const timestamp = Number(item.day), total = Number(item.totalTokens);
      if (!Number.isFinite(timestamp) || timestamp < 1e12 || !Number.isSafeInteger(total) || total < 0 || typeof item.category !== "string") continue;
      const day = localDay(timestamp), key = `${day}\0${item.category}`;
      if ((rows.get(key)?.observedAt ?? 0) > Number(chart.fetchedAt)) continue;
      rows.set(key, { day, model: item.category, tokens: { total }, observedAt: Number(chart.fetchedAt), origin: "billing-cache" });
    }
  }
  return [...rows.values()];
}

export function parseCsv(csv) {
  const rows = []; let row = [], field = "", quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (ch === '"') { if (quoted && csv[i + 1] === '"') { field += '"'; i++; } else quoted = !quoted; }
    else if (ch === "," && !quoted) { row.push(field); field = ""; }
    else if (ch === "\n" && !quoted) { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += ch;
  }
  if (quoted) throw new Error("Incomplete Cursor CSV");
  if (field || row.length) { row.push(field.replace(/\r$/, "")); rows.push(row); }
  return rows;
}

const CURSOR_TOKEN_COLUMNS = [
  "Input (w/ Cache Write)",
  "Input (w/o Cache Write)",
  "Cache Read",
  "Output Tokens",
  "Total Tokens",
];

function isBlankFreeRow(record, index) {
  if (!Object.hasOwn(index, "Requests")) return false;
  if (String(record[index.Requests] ?? "").trim() !== "Free") return false;
  return CURSOR_TOKEN_COLUMNS.every((column) =>
    !Object.hasOwn(index, column) || String(record[index[column]] ?? "").trim() === ""
  );
}

export function parseUsageCsv(csv, observedAt = Date.now()) {
  if (/^# Export incomplete:/mi.test(csv)) throw new Error("Incomplete Cursor CSV");
  const [header, ...records] = parseCsv(csv);
  if (!header?.includes("Date") || !header.includes("Model") || !header.includes("Total Tokens")) {
    throw new Error("Unsupported Cursor usage export");
  }
  const index = Object.fromEntries(header.map((name, i) => [name, i]));
  const rows = new Map();
  for (const record of records) {
    if (!record.some((cell) => String(cell ?? "").trim() !== "")) continue;
    if (String(record[0] ?? "").trim().startsWith("#")) throw new Error("Incomplete Cursor CSV");
    if (record.length !== header.length) throw new Error("Malformed Cursor usage CSV");
    const rawDate = String(record[index.Date] ?? "").trim();
    const timestamp = Date.parse(rawDate);
    const model = String(record[index.Model] ?? "").trim();
    if (
      !rawDate || !Number.isFinite(timestamp) ||
      !model || model.length > 256 || /[\x00-\x1f]/.test(model)
    ) {
      throw new Error("Malformed Cursor usage CSV");
    }
    const rawTotal = String(record[index["Total Tokens"]] ?? "").trim();
    if (rawTotal === "" && isBlankFreeRow(record, index)) continue;
    const total = rawTotal === "" ? NaN : Number(rawTotal);
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new Error("Malformed Cursor usage CSV");
    }
    const day = localDay(timestamp), key = `${day}\0${model}`;
    const row = rows.get(key) ?? { day, model, tokens: { total: 0 }, observedAt, origin: "account-export" };
    if (!Number.isSafeInteger(row.tokens.total + total)) throw new Error("Malformed Cursor usage CSV");
    row.tokens.total += total;
    rows.set(key, row);
  }
  return [...rows.values()];
}

async function readLocal(home) {
  const locations = [path.join(home, "Library/Application Support/Cursor/User/globalStorage/state.vscdb"),
    path.join(home, ".config/Cursor/User/globalStorage/state.vscdb")];
  const { DatabaseSync } = await import("node:sqlite");
  for (const location of locations) {
    let db;
    try {
      db = new DatabaseSync(location, { readOnly: true });
      const get = (key) => { const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key); return row ? String(row.value) : null; };
      const cached = get("aiSettings.enterprisePlanUsageSnapshot");
      let authId = null;
      try { authId = JSON.parse(get("cursorAuth/cachedScopedProfile"))?.authId ?? null; } catch { /* Legacy Cursor has a JWT subject instead. */ }
      const rawToken = get("cursorAuth/accessToken");
      const encryptedLocalToken = isEncryptedStorageToken(rawToken);
      return {
        rows: cached ? parseBillingCache(JSON.parse(cached)) : [],
        token: encryptedLocalToken ? null : rawToken,
        authId,
        encryptedLocalToken,
      };
    } catch { /* Missing database or cache: try the next platform location. */ }
    finally { db?.close(); }
  }
  return { rows: [], token: null, authId: null, encryptedLocalToken: false };
}

function accountSubject(token, authId) {
  let subject = authId;
  if (typeof token === "string" && token.split(".").length === 3) {
    let payload;
    try {
      payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    } catch {
      throw new Error("Cursor local login format unsupported");
    }
    subject = payload.sub ?? subject;
  }
  if (typeof subject !== "string" || !subject) throw new Error("Cursor local login format unsupported");
  return subject.replace(/^auth0\|/, "");
}

function assertFreshToken(token) {
  if (isEncryptedStorageToken(token)) throw new Error("Cursor local login encrypted");
  if (typeof token !== "string" || !token) throw new Error("Cursor local login format unsupported");
  if (token.split(".").length === 3) {
    let payload;
    try {
      payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    } catch {
      throw new Error("Cursor local login format unsupported");
    }
    if (payload.exp && payload.exp * 1000 <= Date.now()) throw new Error("Cursor login expired");
  }
}

function accountUser(token, authId) {
  assertFreshToken(token);
  return accountSubject(token, authId);
}

function resolveAccountKey(local, cache) {
  if (local?.token || local?.authId) {
    try {
      return hashKey("cursor-account", accountSubject(local.token, local.authId));
    } catch {
      // Fall back to the previously verified hashed account key when local auth metadata is absent.
    }
  }
  return typeof cache?.accountKey === "string" && /^[a-f0-9]{16,64}$/.test(cache.accountKey)
    ? cache.accountKey
    : null;
}

function exportWindow(nowMs = Date.now()) {
  const end = new Date(nowMs);
  const start = new Date(end);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 30);
  return {
    start,
    end,
    windowStartDay: localDay(start.getTime()),
    todayDay: localDay(end.getTime()),
  };
}

async function liveRows(token, fetcher, authId, window = exportWindow(), observedAt = Date.now()) {
  const user = accountUser(token, authId);
  // Bound the export to complete local calendar days plus today. An
  // unbounded account export can exceed the refresh deadline.
  const url = new URL("https://cursor.com/api/dashboard/export-usage-events-csv?strategy=requests");
  url.searchParams.set("startDate", String(window.start.getTime()));
  url.searchParams.set("endDate", String(window.end.getTime()));
  const response = await fetcher(url.href, {
    headers: { Cookie: `WorkosCursorSessionToken=${user}::${token}`, Accept: "text/csv", Referer: "https://cursor.com/dashboard/usage" },
    signal: AbortSignal.timeout(10000), redirect: "error",
  });
  if (!response.ok) throw new Error(`Cursor usage HTTP ${response.status}`);
  const csv = await response.text();
  if (csv.length > 32 * 1024 * 1024) throw new Error("Cursor export exceeds limit");
  return parseUsageCsv(csv, observedAt);
}

// Run on the connected machine. Only daily aggregates leave this process.
export async function cliUsage(home, expected, fetcher = fetch) {
  const { accessToken } = JSON.parse(await readFile(path.join(home, ".config/cursor/auth.json"), "utf8"));
  if (hashKey("cursor-account", accountUser(accessToken)) !== expected) throw new Error("Cursor account mismatch");
  return liveRows(accessToken, fetcher);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href && process.argv[2] === "--usage") {
  try { console.log(JSON.stringify(await cliUsage(process.env.HOME, process.argv[3]))); }
  catch (error) {
    console.error(error?.message || "Cursor usage unavailable");
    process.exitCode = 1;
  }
}

async function connectedUsage(storePath, accountKey, runner, { ensureMaster, now = Date.now() } = {}) {
  if (!accountKey || !/^[a-f0-9]{16,64}$/.test(accountKey)) throw new CursorUsageError("Cursor has no active local login");
  const fleet = JSON.parse(await readFile(path.join(path.dirname(storePath), "fleet.json"), "utf8"));
  const machines = Object.values(fleet?.machines ?? {})
    .filter((m) => m && m.connected && m.listed !== false && m.runtime?.node && m.runtime?.bundle)
    .sort((a, b) => (Date.parse(b.syncedAt ?? 0) || 0) - (Date.parse(a.syncedAt ?? 0) || 0));
  if (!machines.length) throw new CursorUsageError("No connected collector", { transient: true });
  const deadline = Date.now() + 20000;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let lastError = null;
  for (let i = 0; i < machines.length; i += 1) {
    const machine = machines[i];
    const remainingMs = deadline - Date.now();
    if (remainingMs < 1500) break;
    const perMachineBudget = machines.length - i > 1 ? Math.min(13000, remainingMs) : remainingMs;
    const machineDeadline = Date.now() + perMachineBudget;
    const hcTimeout = Math.max(1, Math.min(12, Math.floor((perMachineBudget - 500) / 1000)));
    const remoteScript = path.join(machine.runtime.bundle, "core/cursor.mjs");
    const envPairs = [`TZ=${tz}`];
    const hcArgs = [
      "exec", "--on", machine.name, "--timeout", String(hcTimeout),
      "--env", `TZ=${tz}`, "--", machine.runtime.node, remoteScript, "--usage", accountKey,
    ];
    const sshCommand = `env ${envPairs.map(shellQuote).join(" ")} ${shellQuote(machine.runtime.node)} ${shellQuote(remoteScript)} --usage ${shellQuote(accountKey)}`;
    const { runRemote } = createRemoteExecutor(machine, { runner, ensureMaster, deadline: machineDeadline });
    try {
      const raw = await runRemote("usage export", { hcArgs, sshCommand, timeout: perMachineBudget });
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows) || !rows.length || rows.length > 50000) throw new Error("Invalid Cursor export");
      const observedAt = now;
      return rows.map(({ day, model, tokens }) => {
        if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
            typeof model !== "string" || !model || model.length > 256 || /[\x00-\x1f]/.test(model) ||
            !Number.isSafeInteger(tokens?.total) || tokens.total < 0) throw new Error("Invalid Cursor aggregate");
        return { day, model, tokens: { total: tokens.total }, observedAt, origin: "account-export" };
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new CursorUsageError("No connected collector", { transient: true });
}

function assertSafeCursorExport(existingRows, incomingRows, { windowStartDay, todayDay }) {
  const confirmedExportByDay = new Map();
  const confirmedAnyByDay = new Map();
  for (const row of existingRows) {
    const total = Number(row?.tokens?.total);
    if (!row?.day || !Number.isSafeInteger(total) || total < 0) continue;
    confirmedAnyByDay.set(row.day, (confirmedAnyByDay.get(row.day) ?? 0) + total);
    if (row.origin === "account-export") {
      confirmedExportByDay.set(row.day, (confirmedExportByDay.get(row.day) ?? 0) + total);
    }
  }
  const incomingByDay = new Map();
  for (const row of incomingRows) {
    incomingByDay.set(row.day, (incomingByDay.get(row.day) ?? 0) + row.tokens.total);
  }
  if (incomingRows.length === 0) {
    for (const [day, total] of confirmedAnyByDay) {
      if (day > windowStartDay && total > 0) {
        throw new Error("Cursor export returned no usage for active window");
      }
    }
    return;
  }
  for (const [day, incomingTotal] of incomingByDay) {
    if (incomingTotal < (confirmedExportByDay.get(day) ?? 0)) {
      throw new Error(`Cursor export regressed confirmed usage on ${day}`);
    }
    if (incomingTotal === 0 && (confirmedAnyByDay.get(day) ?? 0) > 0) {
      throw new Error(`Cursor export zeroed confirmed usage on ${day}`);
    }
  }
  for (const [day, confirmedTotal] of confirmedExportByDay) {
    if (day > windowStartDay && day <= todayDay && confirmedTotal > 0 && !incomingByDay.has(day)) {
      throw new Error(`Cursor export omitted confirmed day ${day}`);
    }
  }
}

const CURSOR_ERROR_RE = new RegExp([
  "Cursor login expired",
  "Cursor local login encrypted",
  "Cursor local login format unsupported",
  "Cursor usage HTTP \\d{3}",
  "Incomplete Cursor CSV",
  "Malformed Cursor usage CSV",
  "Unsupported Cursor usage export",
  "Cursor export exceeds limit",
  "Cursor export returned no usage for active window",
  "Cursor export regressed confirmed usage on \\d{4}-\\d{2}-\\d{2}",
  "Cursor export omitted confirmed day \\d{4}-\\d{2}-\\d{2}",
  "Cursor export zeroed confirmed usage on \\d{4}-\\d{2}-\\d{2}",
  "Invalid Cursor export",
  "Invalid Cursor aggregate",
  "Cursor account mismatch",
  "No connected collector",
  "Cursor has no active local login",
  "Cursor request timed out",
  "Remote Cursor fetch timed out",
].join("|"));

function isTransientCursorReason(reason) {
  if (!reason) return true;
  if (reason === "No connected collector" || reason === "Cursor request timed out" || reason === "Remote Cursor fetch timed out") {
    return true;
  }
  const httpMatch = /^Cursor usage HTTP (\d{3})$/.exec(reason);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    return code === 429 || code >= 500;
  }
  return false;
}

function classifyCursorError(error, scope = "local") {
  if (error instanceof CursorUsageError) {
    return { reason: error.message, transient: error.transient };
  }
  const candidates = [String(error?.rawMessage ?? ""), String(error?.message ?? "")];
  for (const text of candidates) {
    const matched = CURSOR_ERROR_RE.exec(text)?.[0];
    if (matched) return { reason: matched, transient: isTransientCursorReason(matched) };
  }
  const combined = candidates.join(" ");
  if (error?.timedOut || error?.name === "TimeoutError" || /timed? out|timeout|deadline/i.test(combined)) {
    return {
      reason: scope === "remote" ? "Remote Cursor fetch timed out" : "Cursor request timed out",
      transient: true,
    };
  }
  return { reason: null, transient: true };
}

function combineCursorErrors(primaryError, fallbackError) {
  const local = classifyCursorError(primaryError, "local");
  const remote = classifyCursorError(fallbackError, "remote");
  if (remote.reason === "No connected collector") {
    if (local.reason === "Cursor login expired" || local.reason === "Cursor local login encrypted") {
      return { reason: local.reason, transient: false };
    }
    return {
      reason: local.reason ? `${local.reason}; remote: ${remote.reason}` : remote.reason,
      transient: local.transient,
    };
  }
  if (local.reason === "Cursor login expired" || local.reason === "Cursor local login encrypted") {
    return remote;
  }
  if (local.reason && remote.reason) {
    return {
      reason: `${local.reason}; remote: ${remote.reason}`,
      transient: local.transient && remote.transient,
    };
  }
  return remote.reason ? remote : local;
}

function cursorCoverage(rows) {
  if (!rows.length) return "No cached usage";
  let minDay = rows[0].day;
  let maxDay = rows[0].day;
  for (let i = 1; i < rows.length; i += 1) {
    const day = rows[i].day;
    if (day < minDay) minDay = day;
    if (day > maxDay) maxDay = day;
  }
  return `${minDay} – ${maxDay}`;
}

function isRefreshDue(cache, now) {
  if (!cache.attemptedAt) return true;
  const lastAttemptMs = Date.parse(cache.attemptedAt);
  if (!Number.isFinite(lastAttemptMs)) return true;
  const hadError = Boolean(cache.lastError || cache.error);
  const interval = hadError ? CURSOR_RETRY_INTERVAL_MS : CURSOR_REFRESH_INTERVAL_MS;
  return now - lastAttemptMs >= interval;
}

export async function cursorSnapshot(storePath, home, { refresh = false, fetcher = fetch, runner = execute, ensureMaster, now = Date.now() } = {}) {
  const file = path.join(path.dirname(storePath), "cursor-account.json");
  let cache = { version: 1, rows: [], attemptedAt: null, syncedAt: null, accountKey: null, error: null, lastError: null };
  try {
    cache = JSON.parse(await readFile(file, "utf8"));
    if (cache.version !== 1 || !Array.isArray(cache.rows)) throw new Error("Invalid Cursor cache");
  } catch (error) {
    if (error.code !== "ENOENT") return { rows: [], warnings: ["Cursor usage cache could not be read; it was preserved."], machines: [] };
  }
  if (refresh && isRefreshDue(cache, now)) {
    try {
      await withStoreLock(file, async () => {
        try {
          const loaded = JSON.parse(await readFile(file, "utf8"));
          if (loaded?.version === 1 && Array.isArray(loaded.rows)) cache = loaded;
        } catch (error) { if (error.code !== "ENOENT") throw error; }
        const local = await readLocal(home);
        const accountKey = resolveAccountKey(local, cache);
        if (accountKey) cache.accountKey = accountKey;
        const rows = new Map(cache.rows.map((row) => [`${row.day}\0${row.model}`, row]));
        const exportDays = new Set(cache.rows.filter((row) => row.origin === "account-export").map((row) => row.day));
        for (const row of local.rows) {
          if (exportDays.has(row.day)) continue;
          const existing = rows.get(`${row.day}\0${row.model}`);
          if (existing && (existing.observedAt > row.observedAt || existing.tokens.total > row.tokens.total)) continue;
          rows.set(`${row.day}\0${row.model}`, row);
        }
        cache.error = null;
        cache.lastError = null;
        if (local.token || accountKey) {
          const window = exportWindow(now);
          try {
            const fetchAndValidateRemote = async () => {
              const candidate = await connectedUsage(storePath, accountKey, runner, { ensureMaster, now });
              assertSafeCursorExport([...rows.values()], candidate, window);
              return candidate;
            };
            let incoming;
            if (local.token) {
              try {
                const candidate = await liveRows(local.token, fetcher, local.authId, window, now);
                assertSafeCursorExport([...rows.values()], candidate, window);
                incoming = candidate;
              } catch (primaryError) {
                if (!accountKey) throw primaryError;
                try {
                  incoming = await fetchAndValidateRemote();
                } catch (fallbackError) {
                  const combined = combineCursorErrors(primaryError, fallbackError);
                  throw new CursorUsageError(combined.reason ?? "Cursor live usage unavailable", { transient: combined.transient });
                }
              }
            } else {
              incoming = await fetchAndValidateRemote();
            }
            const days = new Set(incoming.map((row) => row.day));
            // The two account sources may use different model display names.
            // One export owns a day's totals; never add both representations.
            for (const [key, row] of rows) if (days.has(row.day)) rows.delete(key);
            for (const row of incoming) rows.set(`${row.day}\0${row.model}`, row);
            cache.syncedAt = new Date(now).toISOString();
          } catch (error) {
            const info = classifyCursorError(error, local.token ? "local" : "remote");
            const detail = info.reason ?? "Cursor live usage unavailable";
            const lastSyncedMs = cache.syncedAt ? Date.parse(cache.syncedAt) : NaN;
            const withinGrace = info.transient && Number.isFinite(lastSyncedMs) && now - lastSyncedMs < CURSOR_STALE_GRACE_MS;
            cache.lastError = detail;
            cache.error = withinGrace ? null : `${detail}; showing retained billing data.`;
          }
        } else {
          const detail = local.encryptedLocalToken
            ? "Cursor local login encrypted"
            : "Cursor has no active local login";
          cache.lastError = detail;
          cache.error = `${detail}; showing retained billing data.`;
        }
        cache.rows = [...rows.values()];
        cache.attemptedAt = new Date(now).toISOString();
        await atomicWriteJson(file, cache);
      }, { timeoutMs: 0 });
    } catch {
      cache.lastError = "Cursor refresh unavailable";
      cache.error = "Cursor refresh unavailable; showing retained billing data.";
    }
  }
  const newest = Math.max(0, ...cache.rows.map((row) => row.observedAt ?? 0));
  const syncedAt = cache.syncedAt ?? (newest ? new Date(newest).toISOString() : null);
  return {
    rows: cache.rows.map((row) => ({
      day: row.day, session: "", machine: "cursor-account", harness: "cursor", provider: "cursor",
      model: row.model, project: "", tokens: { total: row.tokens.total }, messages: 0, activeMs: 0, longestTaskMs: 0,
    })),
    machines: [{
      id: "cursor-account", name: "Cursor account", origin: "account billing data",
      status: cache.error ? "stale" : "account-wide",
      coverageIssue: cache.error,
      syncedAt,
      dataAsOf: syncedAt,
      error: cache.error,
      coverage: cursorCoverage(cache.rows),
    }],
    warnings: cache.error ? [cache.error] : [],
  };
}
