// Runs only on the selected Herdr machine. Its persistent store stays there.
import os from "node:os";
import path from "node:path";
import { readFile, readlink, readdir, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { collectSnapshot } from "./collector.mjs";
import { diffExport, encodeWirePayload, exportSnapshot, isValidCursor } from "./core/fleet.mjs";
import { atomicWriteJson, hashKey, withStoreLock } from "./core/util.mjs";
import { emptyScanState, emptyStore, loadStore } from "./core/store.mjs";
import { collectNudges } from "./core/events.mjs";

const MAX_RETAINED_CURSORS = 8;

async function readCursorState(cursorFile, requestedCursor) {
  if (!isValidCursor(requestedCursor)) return null;
  try {
    const data = JSON.parse(await readFile(cursorFile, "utf8"));
    const entry = data?.cursors?.[requestedCursor];
    if (!entry || entry.version !== 1 || entry.cursor !== requestedCursor) return null;
    return entry;
  } catch {
    return null;
  }
}

async function saveCursorState(cursorFile, nextState, nowMs) {
  try {
    let data = { version: 1, cursors: {} };
    try {
      const existing = JSON.parse(await readFile(cursorFile, "utf8"));
      if (existing?.version === 1 && existing.cursors && typeof existing.cursors === "object" && !Array.isArray(existing.cursors)) {
        data = existing;
      }
    } catch { /* Missing or corrupt cursor cache resets cleanly. */ }
    data.cursors[nextState.cursor] = { ...nextState, updatedAt: nowMs };
    const entries = Object.entries(data.cursors).sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
    data.cursors = Object.fromEntries(entries.slice(0, MAX_RETAINED_CURSORS));
    await atomicWriteJson(cursorFile, data);
  } catch { /* Cursor persistence is best-effort; next sync falls back to full. */ }
}

export async function runtimeIdentity() {
  // A stable SSH name identifies a connection, not the lifetime/PID namespace
  // of its destination. Never reclaim a different instance's writer lock.
  if (process.platform !== "linux") return os.hostname();
  const [boot, namespace] = await Promise.all([
    readFile("/proc/sys/kernel/random/boot_id", "utf8"), readlink("/proc/self/ns/pid"),
  ]);
  return hashKey(os.hostname(), boot.trim(), namespace);
}

export async function prepareRemoteStore({ home, timezone, machineId, instance }) {
  const data = path.join(home, ".cache", "herdr-insights", "data");
  const directory = path.join(data, hashKey("connection", machineId, timezone));
  const instances = path.join(directory, "instances");
  const storePath = path.join(instances, hashKey(instance), "insights.json");
  try { await stat(storePath); return storePath; } catch (error) { if (error.code !== "ENOENT") throw error; }
  await withStoreLock(storePath, async () => {
    try { await stat(storePath); return; } catch (error) { if (error.code !== "ENOENT") throw error; }
    const candidates = [path.join(data, hashKey(timezone), "insights.json")];
    try {
      for (const entry of await readdir(instances, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[a-f0-9]{24}$/.test(entry.name)) candidates.push(path.join(instances, entry.name, "insights.json"));
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const existing = [];
    for (const file of candidates) {
      if (file === storePath) continue;
      try { const info = await stat(file); if (info.isFile()) existing.push({ file, mtime: info.mtimeMs }); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    existing.sort((a, b) => b.mtime - a.mtime);
    // Read one atomically committed store. Preserve usage and incremental
    // offsets, but never copy locks, worker claims, fences or pending jobs.
    const store = existing.length ? (await loadStore(existing[0].file, { readOnly: true })).store : emptyStore();
    store.scan = { ...emptyScanState(), generation: store.generation, dataAsOf: store.scan.dataAsOf };
    await atomicWriteJson(storePath, store);
    if (existing.length) {
      const prevCursorFile = path.join(path.dirname(existing[0].file), "export-cursors.json");
      const nextCursorFile = path.join(path.dirname(storePath), "export-cursors.json");
      try {
        const cursorData = JSON.parse(await readFile(prevCursorFile, "utf8"));
        if (cursorData?.version === 1 && cursorData.cursors && typeof cursorData.cursors === "object") {
          await atomicWriteJson(nextCursorFile, cursorData);
        }
      } catch { /* Missing or unreadable cursor cache resets cleanly to full export. */ }
    }
  });
  return storePath;
}

export async function runRemoteExport({
  home = os.homedir(),
  now = Date.now,
  cursor = process.env.HERDR_INSIGHTS_CURSOR || null,
  machineId = process.env.HERDR_INSIGHTS_MACHINE_ID || "standalone",
} = {}) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const store = await prepareRemoteStore({ home, timezone, machineId, instance: await runtimeIdentity() });
  // Herdr ends remote exec descendants when the request returns.
  const snapshot = await collectSnapshot("snapshot", { store, home, now, budgetMs: 8000, lockWaitMs: 0, backgroundIndexer: false });
  const events = await collectNudges(path.dirname(store), home);
  const full = exportSnapshot(snapshot, timezone, events);
  const cursorFile = path.join(path.dirname(store), "export-cursors.json");
  const previousCursor = await readCursorState(cursorFile, cursor);
  const { payload, nextState } = diffExport(full, previousCursor);
  await saveCursorState(cursorFile, nextState, now());
  return payload;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const payload = await runRemoteExport();
  const compress = process.env.HERDR_INSIGHTS_ACCEPT_GZIP === "1";
  console.log(encodeWirePayload(payload, { compress }));
}
