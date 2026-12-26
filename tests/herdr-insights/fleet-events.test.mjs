import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GZIP_KIND,
  canUseDirectSsh,
  decodeWirePayload,
  diffExport,
  encodeWirePayload,
  exportSnapshot,
  fleetSnapshots,
  mergeFleet,
  sshControlPath,
  syncMachine,
  validateExport,
} from "../../herdr-insights/mods/insights/core/fleet.mjs";
import { appendEvent, clearScreams, collectNudges, nudgeEvent, readUserEvents } from "../../herdr-insights/mods/insights/core/events.mjs";
import {
  CURSOR_REFRESH_INTERVAL_MS,
  CURSOR_RETRY_INTERVAL_MS,
  CURSOR_STALE_GRACE_MS,
  cursorSnapshot,
  parseBillingCache,
  parseUsageCsv,
} from "../../herdr-insights/mods/insights/core/cursor.mjs";
import { deriveDashboard, eventStatistics } from "../../herdr-insights/mods/insights/analytics.js";
import { terminalFooterModel, resolveSession } from "../../herdr-insights/mods/insights/core/session.mjs";
import { captureScream } from "../../herdr-insights/mods/insights/actions.mjs";
import { DatabaseSync } from "node:sqlite";
import { withScreamControl } from "../../herdr-insights/scripts/toolbar.mjs";
import { prepareRemoteStore, runRemoteExport, runtimeIdentity } from "../../herdr-insights/mods/insights/remote-export.mjs";
import {
  classifyMachineNetwork,
  inspectMachineNetworks,
  matchHerdrSshProcesses,
  parseIfconfig,
  parseLsofRows,
  parseNetstatRows,
  parseRouteIface,
  resetMachineNetwork,
} from "../../herdr-insights/mods/insights/core/network.mjs";
import { run as runPresenter } from "../../herdr-insights/mods/insights/presenter.mjs";
import { emptyStore, newFileEntry, addUsage, beginStoreTransaction, resetFileEntry, rollbackStoreTransaction, snapshotRows } from "../../herdr-insights/mods/insights/core/store.mjs";
import { atomicWriteJson, hashKey, localDay, withStoreLock } from "../../herdr-insights/mods/insights/core/util.mjs";

const at = "2026-11-05T12:00:00Z";
const row = { day: "2026-11-05", session: "session1", harness: "codex", provider: "openai", model: "model-a", project: "", tokens: { input: 10, output: 5 }, messages: 1, activeMs: 0, longestTaskMs: 0 };
const snapshot = { version: 1, generatedAt: at, lastCompletedScanAt: at, rows: [row], scan: { status: "complete", processed: 1, total: 1 }, config: { sources: [] } };
async function temporary(t) { const dir = await mkdtemp(path.join(os.tmpdir(), "insights-fleet-test-")); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }

test("remote contract allowlists metadata and rejects invalid counters/timezones", () => {
  const remote = exportSnapshot({ ...snapshot, secret: "private", rows: [{ ...row, prompt: "private" }] }, "Asia/Shanghai");
  assert.equal(JSON.stringify(remote).includes("private"), false);
  assert.equal(remote.rows[0].tokens.total, 15);
  assert.throws(() => validateExport(remote, "UTC"));
  assert.throws(() => exportSnapshot({ ...snapshot, rows: [{ ...row, tokens: { input: -1 } }] }, "UTC"));
});

test("replacement instances seed committed history without inheriting or removing foreign locks", async (t) => {
  const home = await temporary(t), timezone = "Asia/Shanghai";
  const legacy = path.join(home, ".cache/herdr-insights/data", hashKey(timezone), "insights.json");
  const data = emptyStore({ sources: [] });
  const file = newFileEntry(data, { sourceId: "fixture", adapter: "pi", path: "/fixture.jsonl", size: 0, mtimeMs: 0 });
  addUsage(data, file, row, { ...row.tokens, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, "fixture-response");
  data.lastCompletedScanAt = at;
  data.lastScanAt = at;
  data.scan.pendingFile = { path: "/old-instance-only" };
  data.scan.workerPid = 1234;
  await atomicWriteJson(legacy, data);
  const original = await readFile(legacy, "utf8");
  await mkdir(`${legacy}.lock`);
  const owner = { host: "old-container", pid: process.pid, token: "foreign-live-owner" };
  await writeFile(`${legacy}.lock/owner-fixture.json`, JSON.stringify(owner));
  const options = { home, timezone, machineId: "stable-ssh-connection", instance: "boot-a:pidns-a" };
  const [first, concurrent] = await Promise.all([prepareRemoteStore(options), prepareRemoteStore(options)]);
  assert.equal(first, concurrent);
  const seeded = JSON.parse(await readFile(first, "utf8"));
  assert.deepEqual(snapshotRows(seeded), snapshotRows(data));
  assert.equal(seeded.scan.pendingFile, null);
  assert.equal(seeded.scan.workerPid, null);
  assert.equal(seeded.lastCompletedScanAt, at);
  seeded.lastScanAt = "2026-11-16T00:00:00Z";
  await atomicWriteJson(first, seeded);
  // Even an active first-instance writer must not block the replacement.
  await withStoreLock(first, async () => {
    const second = await prepareRemoteStore({ ...options, instance: "boot-b:pidns-b" });
    assert.notEqual(second, first);
    assert.equal(JSON.parse(await readFile(second, "utf8")).lastScanAt, seeded.lastScanAt);
    await withStoreLock(second, async () => {});
  });
  assert.equal(await readFile(legacy, "utf8"), original);
  assert.deepEqual(JSON.parse(await readFile(`${legacy}.lock/owner-fixture.json`, "utf8")), owner);
  assert.equal(await runtimeIdentity(), await runtimeIdentity());
});

test("a newly synced partial snapshot exposes stale data; a complete no-op scan verifies freshness", async (t) => {
  const directory = await temporary(t), store = path.join(directory, "insights.json");
  const now = Date.parse("2026-11-16T00:00:00Z");
  const partial = exportSnapshot({ ...snapshot, generatedAt: new Date(now).toISOString(), savedAt: at,
    scan: { status: "partial", processed: 1, total: 1 } }, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(partial.dataAsOf, at);
  assert.equal(validateExport(partial, partial.timezone).dataAsOf, at);
  await atomicWriteJson(path.join(directory, "fleet.json"), { version: 1, machines: { stable: {
    id: "stable", name: "ssh-alias", connected: true, syncedAt: partial.generatedAt, snapshot: partial,
  } } });
  const stale = await fleetSnapshots(store, { now });
  assert.equal(stale.machines[0].status, "stale");
  assert.equal(stale.machines[0].dataAsOf, at);
  assert.match(stale.machines[0].error, /old data/);
  assert.equal(stale.rows.length, 1);
  const complete = exportSnapshot({ ...snapshot, savedAt: at, generatedAt: partial.generatedAt }, partial.timezone);
  assert.equal(complete.dataAsOf, partial.generatedAt);
  assert.throws(() => validateExport({ ...complete, dataAsOf: "invalid" }, partial.timezone));
  await atomicWriteJson(path.join(directory, "fleet.json"), { version: 1, machines: { stable: {
    id: "stable", name: "ssh-alias", connected: true, snapshot: complete,
  } } });
  assert.equal((await fleetSnapshots(store, { now })).machines[0].status, "complete");
});

test("dynamic discovery replaces snapshots, follows stable identity across rename, and retains removed hosts", async (t) => {
  const directory = await temporary(t), store = path.join(directory, "insights.json");
  let machines = [{ id: "host-id", name: "devbox", state: "connected", temporary: false }];
  const calls = [];
  const runner = async (_program, args, options) => {
    calls.push({ args, options });
    if (args[0] === "machine") return JSON.stringify({ machines });
    if (args.includes("command -v node")) return "/remote/node\n";
    if (args.includes("-e")) { assert.ok(JSON.parse(options.input).files["remote-export.mjs"]); return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" }); }
    return JSON.stringify(exportSnapshot(snapshot, Intl.DateTimeFormat().resolvedOptions().timeZone));
  };
  const first = await fleetSnapshots(store, { refresh: true, runner });
  assert.equal(first.rows.length, 1); assert.equal(first.rows[0].machine, "remote:host-id");
  machines[0].name = "renamed";
  const second = await fleetSnapshots(store, { refresh: true, runner, now: Date.now() + 70000 });
  assert.equal(second.rows.length, 1); assert.equal(second.machines[0].name, "renamed");
  machines[0].state = "disconnected";
  assert.equal((await fleetSnapshots(store, { refresh: true, runner })).machines[0].status, "offline");
  machines = [];
  const offline = await fleetSnapshots(store, { refresh: true, runner, now: Date.now() + 140000 });
  assert.deepEqual(offline.rows, second.rows);
  assert.deepEqual(offline.events, second.events);
  assert.equal(offline.machines[0].status, "retired");
  assert.equal((await fleetSnapshots(store)).machines[0].status, "retired");
  const network = await inspectMachineNetworks(offline.machines, { runner: async (program, args) => {
    assert.deepEqual([program, ...args], ["hc", "machine", "ls", "--json"]);
    return JSON.stringify({ machines: [] });
  } });
  assert.deepEqual(network.machines, {});
  assert.ok(calls.every((call) => Array.isArray(call.args)));
  assert.ok(calls.some((call) => call.args.includes("HERDR_INSIGHTS_MACHINE_ID=host-id")));
  const merged = mergeFleet(snapshot, first);
  assert.notEqual(merged.rows[0].session, merged.rows[1].session);
});

test("one failed export retries promptly, retains history and backs off repeated failures", async (t) => {
  const store = path.join(await temporary(t), "insights.json");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = Date.now();
  let attempts = 0;
  const runner = async (_program, args) => {
    if (args[0] === "machine") return JSON.stringify({ machines: [{ id: "id", name: "devbox", state: "connected" }] });
    if (args.includes("command -v node")) return "/remote/node";
    if (args.includes("-e")) return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" });
    attempts++;
    if ([2, 3].includes(attempts)) throw new Error("Timed out; private remote output");
    return JSON.stringify(exportSnapshot({ ...snapshot, generatedAt: new Date(now).toISOString() }, timezone));
  };
  const refresh = (delta) => fleetSnapshots(store, { refresh: true, runner, now: now + delta });
  const initial = await refresh(0);
  const failure = await refresh(60000);
  assert.deepEqual(failure.rows, initial.rows);
  assert.match(failure.machines[0].coverageIssue, /Remote usage export timed out/);
  assert.doesNotMatch(failure.machines[0].error, /private/);
  assert.equal(failure.machines[0].continuing, true);
  await refresh(61000);
  assert.equal(attempts, 2);
  assert.equal((await refresh(64000)).machines[0].continuing, false);
  await refresh(68000);
  assert.equal(attempts, 3);
  const recovered = await refresh(124000);
  assert.equal(recovered.machines[0].coverageIssue, null);
  assert.deepEqual(recovered.rows, initial.rows);
});

test("machine selector scopes lifetime, heatmap and model totals; account usage has no invented sessions", () => {
  const fleet = { rows: [{ ...row, machine: "remote:host", session: "remote:session" }], machines: [], events: [], warnings: [] };
  const combined = mergeFleet(snapshot, fleet);
  combined.rows.push({ ...row, machine: "cursor-account", session: "", tokens: { total: 50 } });
  const one = deriveDashboard(combined, { today: row.day, filters: { machine: "local" } });
  assert.equal(one.lifetime.total, 15); assert.equal(one.totals.total, 15);
  assert.equal(one.heatmap.windowTotal, 15);
  const cursor = deriveDashboard(combined, { today: row.day, filters: { machine: "cursor-account" } });
  assert.equal(cursor.lifetime.total, 50); assert.equal(cursor.lifetime.sessions, 0);
  const machines = deriveDashboard(combined, { today: row.day, filters: { machine: "machines" } });
  assert.equal(machines.lifetime.total, 30); assert.equal(machines.lifetime.sessions, 2);
});

test("Cursor billing cache deduplicates overlapping all-spend charts and never counts context occupancy", () => {
  const chart = (tokens, fetchedAt, spendType = "all") => ({ fetchedAt, spendType, response: JSON.stringify({ dailySpend: [{ day: String(Date.parse(at)), category: "model", totalTokens: String(tokens) }] }) });
  const rows = parseBillingCache({ charts: [chart(10, 100), chart(20, 200), chart(99, 300, "included")], contextTokensUsed: 999999 });
  assert.equal(rows.length, 1); assert.deepEqual(rows[0].tokens, { total: 20 });
  const csv = 'Date,Model,Total Tokens\n"2026-11-05T12:00:00Z","model, with comma",42\n';
  assert.equal(parseUsageCsv(csv)[0].tokens.total, 42);
  assert.throws(() => parseUsageCsv(csv + "# Export incomplete: timed out"), /Incomplete Cursor CSV/);
});

test("nudge accounting distinguishes ack, issued, attempted, held and judge models", () => {
  const base = { ts: at, agent: "codex", would_action: "nudge_continue", model: "judge-model" };
  assert.equal(nudgeEvent({ ...base, injected: true }, "shepherd").outcome, "sent");
  assert.equal(nudgeEvent({ ...base, inject_error: "precheck" }, "shepherd").outcome, "attempted");
  assert.equal(nudgeEvent({ ...base, injected: true, dry_run: true }, "shepherd").outcome, "held");
  const hook = nudgeEvent({ ts: at, agent: "pi", action: "continue", result: "continue", continued: true, model: "judge-model", session: "opaque" }, "stop-hook");
  assert.equal(hook.outcome, "issued"); assert.equal(hook.model, "unknown"); assert.notEqual(hook.sessionId, "opaque");
  assert.equal(nudgeEvent({ ts: at, action: "ask_to_structure", counted: true, result: "continue" }, "stop-hook"), null);
});

test("producer pruning, duplicate copies, and incomplete final lines preserve exactly-once retained history", async (t) => {
  const home = await temporary(t), directory = path.join(home, "data");
  const logs = path.join(home, ".local/state/herdr-autopilot"); await mkdir(logs, { recursive: true });
  const file = path.join(logs, "decisions.jsonl");
  const first = JSON.stringify({ ts: at, agent: "codex", would_action: "nudge_continue", injected: true, secret: "not exported" });
  const second = JSON.stringify({ ts: "2026-11-05T12:01:00Z", agent: "codex", would_action: "nudge_continue", injected: true });
  await writeFile(file, `${first}\n${second}`);
  assert.equal((await collectNudges(directory, home)).length, 1);
  await writeFile(file, `${first}\n${second}\n`);
  assert.equal((await collectNudges(directory, home)).length, 2);
  await rename(file, `${file}.old`); await writeFile(file, `${second}\n`);
  assert.equal((await collectNudges(directory, home)).length, 2);
  assert.equal((await readFile(path.join(directory, "autopilot.json"), "utf8")).includes("not exported"), false);
});

test("Screams persist as user events, repeated clicks count, and undo removes only the targeted event", async (t) => {
  const directory = await temporary(t);
  const first = await appendEvent(directory, { type: "scream", at, model: "model-a" });
  await appendEvent(directory, { type: "scream", at, model: "model-a" });
  await appendEvent(directory, { type: "scream_undo", at, target: first.id });
  const events = await readUserEvents(directory); assert.equal(events.length, 1);
  const stats = eventStatistics(events, { today: row.day });
  assert.equal(stats.screams[0].week, 1); assert.equal(stats.screams[0].month, 1); assert.equal(stats.screams[0].year, 1);
});

test("session resolution keeps absent identity unknown instead of selecting a recent unrelated session", async () => {
  const resolved = await resolveSession({ foreground: { name: "codex", argv: ["codex"], cwd: "/same" }, status: { app: "codex" } }, "/nonexistent");
  assert.equal(resolved.sessionId, ""); assert.equal(resolved.model, "unknown");
});

test("Cursor opaque login uses its account profile and never persists credentials", async (t) => {
  const home = await temporary(t), directory = path.join(home, ".config/Cursor/User/globalStorage");
  await mkdir(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
  const put = db.prepare("INSERT INTO ItemTable VALUES(?,?)");
  put.run("cursorAuth/accessToken", "opaque-fixture-token");
  put.run("cursorAuth/cachedScopedProfile", JSON.stringify({ authId: "auth0|fixture-user" })); db.close();
  const store = path.join(home, "data/insights.json");
  const result = await cursorSnapshot(store, home, { refresh: true, fetcher: async (url, options) => {
    assert.equal(new URL(url).hostname, "cursor.com");
    const params = new URL(url).searchParams;
    const span = Number(params.get("endDate")) - Number(params.get("startDate"));
    assert.ok(span > 29 * 86400000 && span < 32 * 86400000);
    assert.equal(options.headers.Cookie, "WorkosCursorSessionToken=fixture-user::opaque-fixture-token");
    return new Response("Date,Model,Total Tokens\n2026-11-05T12:00:00Z,model-a,42\n");
  } });
  assert.equal(result.rows[0].tokens.total, 42); assert.deepEqual(result.warnings, []);
  const persisted = await readFile(path.join(home, "data/cursor-account.json"), "utf8");
  assert.equal(persisted.includes("opaque-fixture-token"), false); assert.equal(persisted.includes("fixture-user"), false);
});

test("chicken button precedes native right controls, reacts immediately, and never blocks repeated clicks", () => {
  const source = 'import { image } from "gpui-kit";\nconst ui = row.child(button("tab-new", "+"));';
  const result = withScreamControl(source);
  assert.ok(result.indexOf('.id("insights-scream-chicken")') < result.indexOf('.child(button("tab-new",'));
  assert.match(result, /playSound\("mods\/insights\/scream.wav"\)/);
  assert.match(result, /scream-chicken-pressed\.svg/);
  assert.doesNotMatch(result, /Saving|screamBusy|undo|lastScream/);
  assert.throws(() => withScreamControl("unsupported tabs"));
});

test("models come from the current status bar without a provider or tool whitelist", () => {
  const classic = "GPT-6.1-Sol high · ~/work · Task · Main [default]";
  const modern = "Context 20% used · 475K window · GPT-6-Astra high · weekly 60% left";
  assert.equal(terminalFooterModel(classic), "gpt-6.1-sol");
  assert.equal(terminalFooterModel(modern), "gpt-6-astra");
  assert.equal(terminalFooterModel("unlisted-provider/future-model high · ~/work · Main"), "unlisted-provider/future-model");
  const thinking = "Never Ask  K3.1 Pro thinking: high  /opt/tiger/verl  branch [+1 -0]    ctrl+o expand\n   context: 8% (77.5k/1M)";
  assert.equal(terminalFooterModel(thinking), "K3.1 Pro");
  assert.equal(terminalFooterModel(thinking.replace("K3.1 Pro", "Future 4 Turbo")), "Future 4 Turbo");
  assert.equal(terminalFooterModel("› use GPT-6-Astra high · Main"), null);
  assert.equal(terminalFooterModel("The config model is gpt-6-astra"), null);
  assert.equal(terminalFooterModel("› " + thinking), null);
  assert.equal(terminalFooterModel("K3.1 Pro thinking: high\ncontext: 8%"), null, "body text without status-bar layout is not evidence");
  assert.equal(terminalFooterModel("Never Ask  K3.1 Pro thinking: high  /repo  ctrl+o expand"), null, "require the accompanying context status");
  assert.equal(terminalFooterModel("› GPT-6-Astra high · Main\n" + classic), "gpt-6.1-sol");
  assert.equal(terminalFooterModel(classic + "\n".repeat(10) + "unrelated output"), null, "old scrollback is not current model evidence");

  const agyNeon = "● ✦ Orchestrator (Neon) [accept-edits]  verl ⎇ perf/rl222-27b-on-develop  ▰▰▱▱▱▱▱▱ 27% (260k/1M)  ⚡5h:94% wk:65%(1d5h) left";
  const agyCarbon = "● ✦ Orchestrator (Carbon) [accept-edits]  Abbie ⎇ develop  ▰▰▰▱▱▱▱▱ 42% (442k/1M)  ⚡5h:94% left";
  const agyPlain = "✦ Gemini 4 Hydrogen  verl ⎇ main  ▰▰▱▱ 20% (200k/1M)";
  assert.equal(terminalFooterModel(agyNeon), "Orchestrator (Neon)");
  assert.equal(terminalFooterModel(agyCarbon), "Orchestrator (Carbon)");
  assert.equal(terminalFooterModel(agyPlain), "Gemini 4 Hydrogen");
  assert.equal(terminalFooterModel("● ✦ Orchestrator (Neon) [accept-edits]  verl ⎇ main"), null, "require context meter on antigravity footer");
  assert.equal(terminalFooterModel("● GPT-6-Astra high · ~/work · Main (200k/1M)"), null, "bullet lines without ✦ stay excluded");

  const piFooter = " \uEC19 GPT-6.2 Sol \uE0B1 think:xhigh \uE0B1 \uF115 verl \uE0B1 \uF126 main \uE0B1 \uF1C0 57k/512k (11.1%) \u{F0068} \uE0B1 (sub)";
  assert.equal(terminalFooterModel(piFooter), "GPT-6.2 Sol");
  assert.equal(terminalFooterModel(" \uEC19 GPT-6.2 Sol \uE0B1 think:xhigh \uE0B1 verl"), null, "require context meter on pi footer");
});

test("generic model labels and launch flags work for previously unknown tools", async () => {
  for (const argv of [["future-tool", "--model", "future-v3"], ["future-tool", "--model=future-v3"]]) {
    const resolved = await resolveSession({ status: { app: "future-tool" }, foreground: { argv } }, "/nonexistent");
    assert.equal(resolved.model, "future-v3"); assert.equal(resolved.modelEvidence, "launch-argument");
  }
  const labeled = await resolveSession({ status: { app: "future-tool" }, labels: { "agent.model": "live-v4" } }, "/nonexistent");
  assert.equal(labeled.model, "live-v4"); assert.equal(labeled.modelEvidence, "explicit-label");
});

test("remote feedback can read the displayed model without a deployed tool-specific resolver", async (t) => {
  const directory = await temporary(t);
  const terminal = { status: { app: "kimi-code" }, foreground: { pid: 100, argv: ["kimi-code"] } };
  const event = await captureScream(directory, { terminal: "devbox/t2", machine: "devbox" }, {
    runner: async (_program, args) => {
      if (args[0] === "get") return JSON.stringify(terminal);
      if (args[0] === "machine") return JSON.stringify({ machines: [{ name: "devbox", id: "machine-id" }] });
      if (args[0] === "read") return "PRIVATE_PROMPT\nNever Ask  K3.1 Pro thinking: high  /repo  ctrl+o expand\n  context: 8% (80k/1M)";
      throw new Error("No remote helper available");
    },
  });
  assert.equal(event.tool, "kimi-code"); assert.equal(event.machine, "remote:machine-id");
  assert.equal(event.model, "K3.1 Pro"); assert.equal(event.modelEvidence, "terminal-footer");
  assert.equal(event.sessionId, "");
  assert.equal((await readFile(path.join(directory, "events.jsonl"), "utf8")).includes("PRIVATE_PROMPT"), false);
});

test("explicit model metadata wins over a footer and a changed process invalidates attribution", async (t) => {
  const directory = await temporary(t);
  const terminal = { status: { app: "future-tool" }, foreground: { pid: 100 }, labels: { "agent.model": "live-model" } };
  for (const changed of [false, true]) {
    let reads = 0;
    const event = await captureScream(directory, { terminal: "t2" }, {
      runner: async (_program, args) => args[0] === "get"
        ? JSON.stringify({ ...terminal, foreground: { pid: changed && reads++ ? 101 : 100 } })
        : "other-model high · ~/work · Main",
    });
    assert.equal(event.model, changed ? "unknown" : "live-model");
    assert.equal(event.modelEvidence, changed ? "unknown" : "explicit-label");
    if (changed) assert.equal(event.attribution, "process-changed");
  }
});

test("new local Codex feedback records a verified footer model while leaving unproven session identity empty", async (t) => {
  const directory = await temporary(t);
  const terminal = { status: { app: "codex" }, foreground: { pid: 100, name: "codex", argv: ["codex"] } };
  const event = await captureScream(directory, { terminal: "t2", machine: null }, {
    runner: async (_program, args) => args[0] === "get" ? JSON.stringify(terminal)
      : "PRIVATE_PROMPT\nGPT-6.1-Sol high · ~/work · Task · Main [default]",
    resolver: async () => ({ tool: "codex", sessionId: "", model: "unknown", attribution: "unknown" }),
  });
  assert.equal(event.model, "gpt-6.1-sol"); assert.equal(event.modelEvidence, "terminal-footer"); assert.equal(event.sessionId, "");
  const raw = await readFile(path.join(directory, "events.jsonl"), "utf8");
  assert.equal(raw.includes("PRIVATE_PROMPT"), false);
});

test("resolveSession supports pi agent_session transcripts and agy --conversation arguments", async (t) => {
  const home = await temporary(t);
  const piId = "01a215e7-6c7f-717f-94af-ae73aeb6171e";
  const piDir = path.join(home, ".pi/agent/sessions/--opt-tiger-verl--");
  await mkdir(piDir, { recursive: true });
  await writeFile(path.join(piDir, `2026-11-26T03-30-17-856Z_${piId}.jsonl`), [
    JSON.stringify({ type: "model_change", modelId: "gpt-6.2-astra" }),
    JSON.stringify({ type: "message", message: { role: "assistant", model: "gpt-6.2-sol" } }),
  ].join("\n") + "\n");

  const piResolved = await resolveSession({
    status: { app: "pi" },
    foreground: { name: "pi", argv: ["pi"], cwd: "/opt/tiger/verl" },
    labels: { agent_session: piId },
  }, home);
  assert.equal(piResolved.tool, "pi");
  assert.equal(piResolved.sessionId, piId);
  assert.equal(piResolved.model, "gpt-6.2-sol");
  assert.equal(piResolved.modelEvidence, "session-record");

  const convId = "b98b06c9-4def-4f75-8021-3fee858f7f21";
  const agyResolved = await resolveSession({
    foreground: { name: "agy", argv: ["agy", "--dangerously-skip-permissions", `--conversation=${convId}`], cwd: "/opt/tiger/verl" },
  }, home);
  assert.equal(agyResolved.tool, "antigravity");
  assert.equal(agyResolved.sessionId, convId);
  assert.equal(agyResolved.attribution, "launch-argument");
});

test("captureScream keeps canonical session-record on formatting match, prefers footer on model switch, and falls back to agy footer", async (t) => {
  const directory = await temporary(t);
  const piTerminal = {
    status: { app: "pi" },
    foreground: { pid: 201, name: "pi", argv: ["pi"] },
    labels: { agent_session: "01a215e7-6c7f-717f-94af-ae73aeb6171e" },
  };
  const canonical = await captureScream(directory, { terminal: "t69", machine: null }, {
    runner: async (_program, args) => args[0] === "get"
      ? JSON.stringify(piTerminal)
      : " \uEC19 GPT-6.2 Sol \uE0B1 think:xhigh \uE0B1 \uF115 verl \uE0B1 \uF1C0 57k/512k (11.1%) \uE0B1 (sub)",
    resolver: async () => ({ tool: "pi", sessionId: "01a215e7-6c7f-717f-94af-ae73aeb6171e", model: "gpt-6.2-sol", attribution: "explicit-label", modelEvidence: "session-record" }),
  });
  assert.equal(canonical.model, "gpt-6.2-sol");
  assert.equal(canonical.modelEvidence, "session-record");

  const switched = await captureScream(directory, { terminal: "t69", machine: null }, {
    runner: async (_program, args) => args[0] === "get"
      ? JSON.stringify(piTerminal)
      : " \uEC19 Claude Opus 5 \uE0B1 think:high \uE0B1 \uF115 verl \uE0B1 \uF1C0 57k/512k (11.1%) \uE0B1 (sub)",
    resolver: async () => ({ tool: "pi", sessionId: "01a215e7-6c7f-717f-94af-ae73aeb6171e", model: "gpt-6.2-sol", attribution: "explicit-label", modelEvidence: "session-record" }),
  });
  assert.equal(switched.model, "Claude Opus 5");
  assert.equal(switched.modelEvidence, "terminal-footer");

  const agyTerminal = { status: { app: "antigravity" }, foreground: { pid: 301, name: "agy", argv: ["agy"] } };
  const remoteAgy = await captureScream(directory, { terminal: "devbox/t1j", machine: "devbox" }, {
    runner: async (_program, args) => {
      if (args[0] === "get") return JSON.stringify(agyTerminal);
      if (args[0] === "machine") return JSON.stringify({ machines: [{ name: "devbox", id: "machine-id" }] });
      if (args[0] === "read") return "● ✦ Orchestrator (Neon) [accept-edits]  verl ⎇ main  ▰▰▱▱ 27% (260k/1M)  left";
      throw new Error("No remote helper available");
    },
  });
  assert.equal(remoteAgy.tool, "antigravity");
  assert.equal(remoteAgy.model, "Orchestrator (Neon)");
  assert.equal(remoteAgy.modelEvidence, "terminal-footer");
});

test("clearing feedback preserves usage/nudges, excludes late old clicks, and accepts every new click", async (t) => {
  const directory = await temporary(t);
  await writeFile(path.join(directory, "insights.json"), "usage history");
  await appendEvent(directory, { type: "scream", at, model: "unknown" });
  await appendEvent(directory, { type: "nudge_continue", at, model: "unknown" });
  const result = await clearScreams(directory);
  assert.equal(result.removed, 1); assert.deepEqual(await readUserEvents(directory), []);
  await appendEvent(directory, { type: "scream", at, model: "unknown" });
  assert.deepEqual(await readUserEvents(directory), [], "an old click resolving after clear must not reappear");
  await Promise.all(Array.from({ length: 6 }, () => appendEvent(directory, {
    type: "scream", at: new Date(Date.parse(result.clearedAt) + 1000).toISOString(), model: "gpt-6.1-sol",
  })));
  assert.equal((await readUserEvents(directory)).length, 6);
  assert.equal(await readFile(path.join(directory, "insights.json"), "utf8"), "usage history");
  const rows = (await readFile(path.join(directory, "events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(rows.filter((row) => row.type === "nudge_continue").length, 1);
});

test("cursor incremental sync sends only changed/new rows and events, supports retries, and falls back on unknown cursor or timezone change", async (t) => {
  const directory = await temporary(t), store = path.join(directory, "insights.json");
  const remoteHome = await temporary(t);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const machine = { id: "host-inc", name: "devbox", state: "connected", temporary: false };
  const identity = await runtimeIdentity();
  const remoteStore = await prepareRemoteStore({ home: remoteHome, timezone, machineId: machine.id, instance: identity });

  const seedStore = async (entries) => {
    const data = emptyStore({ sources: [] });
    const file = newFileEntry(data, { sourceId: "fixture", adapter: "pi", path: "/fixture.jsonl", size: 0, mtimeMs: 0 });
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i];
      addUsage(data, file, item, { ...item.tokens, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, `resp-${i}`);
    }
    data.lastCompletedScanAt = at;
    data.lastScanAt = at;
    await atomicWriteJson(remoteStore, data);
  };

  const oldRow = { day: "2026-11-01", session: "s-old", harness: "codex", provider: "openai", model: "model-a", project: "/p", tokens: { input: 100, output: 50 }, messages: 2, activeMs: 0, longestTaskMs: 0 };
  const todayRow = { day: "2026-11-27", session: "s-today", harness: "codex", provider: "openai", model: "model-a", project: "/p", tokens: { input: 20, output: 10 }, messages: 1, activeMs: 0, longestTaskMs: 0 };
  await seedStore([oldRow, todayRow]);

  const wireResponses = [];
  const sentCursors = [];
  const runner = async (_program, args, options) => {
    if (args[0] === "machine") return JSON.stringify({ machines: [machine] });
    if (args.includes("command -v node")) return "/remote/node\n";
    if (args.includes("-e")) return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" });
    const cursorEnv = args.find((a) => typeof a === "string" && a.startsWith("HERDR_INSIGHTS_CURSOR="));
    const cursor = cursorEnv ? cursorEnv.slice("HERDR_INSIGHTS_CURSOR=".length) : null;
    sentCursors.push(cursor);
    const prevEnv = process.env.HERDR_INSIGHTS_MACHINE_ID;
    process.env.HERDR_INSIGHTS_MACHINE_ID = machine.id;
    try {
      const payload = await runRemoteExport({ home: remoteHome, now: () => Date.parse(at), cursor });
      const wire = encodeWirePayload(payload, { compress: args.includes("HERDR_INSIGHTS_ACCEPT_GZIP=1") });
      wireResponses.push({ payload, wireBytes: Buffer.byteLength(wire) });
      return wire;
    } finally {
      if (prevEnv === undefined) delete process.env.HERDR_INSIGHTS_MACHINE_ID;
      else process.env.HERDR_INSIGHTS_MACHINE_ID = prevEnv;
    }
  };

  // Sync 1: no cursor -> full snapshot
  const first = await fleetSnapshots(store, { refresh: true, runner, now: 1000 });
  assert.equal(sentCursors[0], null);
  assert.equal(wireResponses[0].payload.mode, "full");
  assert.equal(wireResponses[0].payload.rows.length, 2);
  assert.equal(first.rows.length, 2);

  // Sync 2: no changes -> delta with 0 rows and tiny wire payload
  const second = await fleetSnapshots(store, { refresh: true, runner, now: 70000 });
  assert.ok(sentCursors[1]);
  assert.equal(wireResponses[1].payload.mode, "delta");
  assert.equal(wireResponses[1].payload.rows.length, 0);
  assert.equal(wireResponses[1].payload.events.length, 0);
  assert.ok(wireResponses[1].wireBytes < 1024);
  assert.equal(second.rows.length, 2);

  // Sync 3: update todayRow + backfill a historical day + add nudge event -> only 2 delta rows + 1 delta event
  const updatedToday = { ...todayRow, tokens: { input: 35, output: 15 }, messages: 2 };
  const backfillRow = { day: "2026-10-15", session: "s-hist", harness: "codex", provider: "openai", model: "model-a", project: "/p", tokens: { input: 7, output: 3 }, messages: 1, activeMs: 0, longestTaskMs: 0 };
  await seedStore([oldRow, updatedToday, backfillRow]);
  const logs = path.join(remoteHome, ".local/state/herdr-autopilot");
  await mkdir(logs, { recursive: true });
  await writeFile(path.join(logs, "decisions.jsonl"), JSON.stringify({ ts: at, agent: "codex", would_action: "nudge_continue", injected: true }) + "\n");

  const third = await fleetSnapshots(store, { refresh: true, runner, now: 140000 });
  assert.equal(wireResponses[2].payload.mode, "delta");
  assert.equal(wireResponses[2].payload.rows.length, 2);
  assert.equal(wireResponses[2].payload.events.length, 1);
  assert.equal(third.rows.length, 3);
  assert.equal(third.events.length, 1);
  const mergedToday = third.rows.find((r) => r.session === "remote:host-inc:s-today");
  assert.equal(mergedToday.tokens.total, 50);

  // Retry safety: re-using an earlier retained cursor still produces a valid delta
  const retryDelta = await runRemoteExport({ home: remoteHome, now: () => Date.parse(at), cursor: sentCursors[1], machineId: machine.id });
  assert.equal(retryDelta.mode, "delta");
  assert.equal(retryDelta.rows.length, 2);

  // Unknown cursor or timezone mismatch falls back to full
  const unknownFallback = await runRemoteExport({ home: remoteHome, now: () => Date.parse(at), cursor: "0123456789abcdef", machineId: machine.id });
  assert.equal(unknownFallback.mode, "full");
  assert.equal(unknownFallback.rows.length, 3);
  const tzFallback = diffExport(exportSnapshot(snapshot, "UTC"), { version: 1, cursor: "0123456789abcdef", timezone: "Asia/Shanghai", rows: {}, eventIds: [] });
  assert.equal(tzFallback.payload.mode, "full");

  // Unexpected delta when client did not send a cursor must be rejected
  const freshDir = await temporary(t), freshStore = path.join(freshDir, "insights.json");
  await fleetSnapshots(freshStore, {
    refresh: true,
    now: 210000,
    runner: async (_program, args) => {
      if (args[0] === "machine") return JSON.stringify({ machines: [machine] });
      if (args.includes("command -v node")) return "/remote/node\n";
      if (args.includes("-e")) return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" });
      return JSON.stringify({ ...exportSnapshot(snapshot, timezone), mode: "delta", cursor: "abcdef0123456789" });
    },
  });
  const savedFleet = JSON.parse(await readFile(path.join(freshDir, "fleet.json"), "utf8"));
  const savedMachine = Object.values(savedFleet.machines)[0];
  assert.match(savedMachine.error, /Remote refresh failed/);
});

test("wire payload gzip encoding compresses large exports and rejects corrupt compressed payloads", () => {
  const bigRows = Array.from({ length: 60 }, (_, i) => ({
    ...row,
    session: `session-${i}`,
    project: "/opt/tiger/verl-long-project-name",
  }));
  const large = exportSnapshot({ ...snapshot, rows: bigRows }, "Asia/Shanghai");
  const rawLen = JSON.stringify(large).length;
  const wire = encodeWirePayload(large, { compress: true });
  const envelope = JSON.parse(wire);
  assert.equal(envelope.kind, GZIP_KIND);
  assert.equal(envelope.version, 1);
  assert.ok(wire.length < rawLen);
  assert.deepEqual(decodeWirePayload(wire), large);

  const small = exportSnapshot(snapshot, "Asia/Shanghai");
  const smallWire = encodeWirePayload(small, { compress: true });
  assert.equal(JSON.parse(smallWire).kind, "insights-remote");
  assert.deepEqual(decodeWirePayload(smallWire), small);

  assert.throws(() => decodeWirePayload(JSON.stringify({ version: 1, kind: GZIP_KIND, data: "not-valid-gzip" })));
  assert.throws(() => decodeWirePayload(JSON.stringify({ version: 99, kind: GZIP_KIND, data: envelope.data })));
});

test("network parsers and classifier detect route_mismatch, congested, latency_high, disconnected, and IPv6 ok", async () => {
  const ifOut = `en0: flags=8863<UP> mtu 1500
\tinet 10.70.227.106 netmask 0xfffffc00 broadcast 10.70.227.255
\tinet6 fdbd:ff1:ce00:1d4a::1 prefixlen 64
utun6: flags=8051<UP,POINTOPOINT> mtu 1280
\tinet 10.200.59.73 --> 10.200.59.73 netmask 0xfffff800`;
  const { ipToIface } = parseIfconfig(ifOut);
  assert.equal(ipToIface["10.70.227.106"], "en0");
  assert.equal(ipToIface["10.200.59.73"], "utun6");
  assert.equal(ipToIface["fdbd:ff1:ce00:1d4a::1"], "en0");

  const psOut = `12695 90570 ssh -S /Users/u/.local/state/herdr-core/default/ssh-7ad4056ac9df -T devbox-a sh -c 'exec "$p" connect'
42728 90570 ssh -S /Users/u/.local/state/herdr-core/default/ssh-deadbeef -T devbox-b sh -c 'exec "$p" connect'`;
  const pids = matchHerdrSshProcesses(psOut, [{ name: "devbox-a", target: "devbox-a" }, { name: "devbox-b", target: "devbox-b" }]);
  assert.deepEqual(pids, { "devbox-a": 12695, "devbox-b": 42728 });

  const lsofOut = `ssh 12695 u 5u IPv4 0x1 0t0 TCP 10.70.227.106:62217->10.105.211.183:22222 (ESTABLISHED)
ssh 42728 u 5u IPv6 0x2 0t0 TCP [fdbd:ff1:ce00:1d4a::1]:58153->[2605:340:cda1:35e0::8755]:22222 (ESTABLISHED)`;
  const lrows = parseLsofRows(lsofOut);
  assert.equal(lrows[12695].localIp, "10.70.227.106");
  assert.equal(lrows[42728].foreignIp, "2605:340:cda1:35e0::8755");
  assert.equal(lrows[42728].proto, "tcp6");

  const nsOut = `tcp4 0 3200 10.70.227.106.62217 10.105.211.183.22222 ESTABLISHED 100 200 980312 131072 ssh:12695
tcp6 0 0 fdbd:ff1:ce00:1.58153 2605:340:cda1:35.22222 ESTABLISHED 100 200 131072 131072 ssh:42728`;
  const nrows = parseNetstatRows(nsOut, [12695, 42728]);
  assert.equal(nrows[12695].sendQ, 3200);
  assert.equal(nrows[42728].sendQ, 0);

  assert.equal(parseRouteIface("   route to: 10.105.211.183\n  interface: utun6\n"), "utun6");
  assert.equal(classifyMachineNetwork({ connected: true, conn: lrows[12695], sshIface: "en0", routeIface: "utun6", sendQ: 0, latencyMs: 400 }), "route_mismatch");
  assert.equal(classifyMachineNetwork({ connected: true, conn: lrows[12695], sshIface: "utun6", routeIface: "utun6", sendQ: 4096, latencyMs: 400 }), "congested");
  assert.equal(classifyMachineNetwork({ connected: true, conn: lrows[12695], sshIface: "utun6", routeIface: "utun6", sendQ: 0, latencyMs: 2200 }), "latency_high");
  assert.equal(classifyMachineNetwork({ connected: false, conn: null }), "disconnected");
  assert.equal(classifyMachineNetwork({ connected: true, conn: lrows[42728], sshIface: "en0", routeIface: "en0", sendQ: 0, latencyMs: 400 }), "ok");

  let tick = 1000;
  const inspected = await inspectMachineNetworks([{ id: "m1", name: "devbox-a", connected: true }], {
    platform: "darwin",
    now: () => tick,
    runner: async (program, args) => {
      if (program === "hc" && args[0] === "machine") return JSON.stringify({ machines: [{ id: "m1", name: "devbox-a", target: "devbox-a", state: "connected" }] });
      if (program === "hc" && args[0] === "ls") { tick += 350; return JSON.stringify({ terminals: [{ address: "devbox-a/t1" }] }); }
      if (program === "/bin/ps") return psOut;
      if (program === "/sbin/ifconfig") return ifOut;
      if (program === "/usr/sbin/lsof") return lsofOut;
      if (program === "/usr/sbin/netstat") return nsOut;
      if (program === "/sbin/route") return "  interface: utun6\n";
      throw new Error(`unexpected ${program}`);
    },
  });
  assert.equal(inspected.machines["remote:m1"].status, "route_mismatch");
  assert.equal(inspected.machines["remote:m1"].sshIface, "en0");
  assert.equal(inspected.machines["remote:m1"].routeIface, "utun6");
});

test("resetMachineNetwork probes reachability, kills only local SSH pid, waits for new pid, and preserves fleet cache", async (t) => {
  const dir = await temporary(t), storePath = path.join(dir, "insights.json"), fleetPath = path.join(dir, "fleet.json");
  const baseSnap = exportSnapshot(snapshot, Intl.DateTimeFormat().resolvedOptions().timeZone);
  await atomicWriteJson(fleetPath, {
    version: 1,
    machines: {
      k1: { id: "m1", name: "devbox-a", connected: true, cursor: "abcdef0123456789", snapshot: baseSnap },
    },
  });

  let pid = 12695;
  let iface = "en0";
  let ip = "10.70.227.106";
  const killed = [];
  let tick = 1000;
  const runner = async (program, args) => {
    if (program === "hc" && args[0] === "machine") return JSON.stringify({ machines: [{ id: "m1", name: "devbox-a", target: "devbox-a", state: "connected" }] });
    if (program === "hc" && args[0] === "ls") { tick += 320; return JSON.stringify({ terminals: [{ address: "devbox-a/t1" }] }); }
    if (program === "/bin/ps") return `${pid} 90570 ssh -S /Users/u/.local/state/herdr-core/default/ssh-7ad4056ac9df -T devbox-a sh -c 'exec "$p" connect'\n`;
    if (program === "/sbin/ifconfig") return "en0: flags=8863<UP>\n\tinet 10.70.227.106\nutun6: flags=8051<UP>\n\tinet 10.200.59.73\n";
    if (program === "/usr/sbin/lsof") return `ssh ${pid} u 5u IPv4 0x1 0t0 TCP ${ip}:62217->10.105.211.183:22222 (ESTABLISHED)\n`;
    if (program === "/usr/sbin/netstat") return `tcp4 0 0 ${ip}.62217 10.105.211.183.22222 ESTABLISHED 100 200 4194240 131072 ssh:${pid}\n`;
    if (program === "/sbin/route") return "  interface: utun6\n";
    throw new Error(`unexpected ${program}`);
  };

  // Unreachable target skips kill cleanly
  const skipped = await resetMachineNetwork(storePath, "devbox-a", {
    platform: "darwin",
    runner,
    now: () => tick,
    probeTcp: async () => ({ ok: false, error: "Network down" }),
    killPid: (p, sig) => killed.push([p, sig]),
    sleepFn: async () => { tick += 500; },
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.action, "skipped");
  assert.deepEqual(killed, []);

  // Reachable target kills only oldPid and records new utun6 connection
  const res = await resetMachineNetwork(storePath, "devbox-a", {
    platform: "darwin",
    runner,
    now: () => tick,
    probeTcp: async () => ({ ok: true, error: null }),
    killPid: (p, sig) => {
      killed.push([p, sig]);
      pid = 32583;
      iface = "utun6";
      ip = "10.200.59.73";
    },
    sleepFn: async () => { tick += 500; },
  });
  assert.equal(res.ok, true);
  assert.equal(res.oldPid, 12695);
  assert.equal(res.newPid, 32583);
  assert.equal(res.after.sshIface, "utun6");
  assert.deepEqual(killed, [[12695, "SIGTERM"]]);

  const saved = JSON.parse(await readFile(fleetPath, "utf8"));
  assert.equal(saved.machines.k1.cursor, "abcdef0123456789");
  assert.equal(saved.machines.k1.snapshot.rows.length, 1);
  assert.equal(saved.machines.k1.network.sshIface, "utun6");
  assert.equal(saved.machines.k1.network.status, "ok");

  // Cache-only prepare exposes persisted network without spawning hc
  await writeFile(path.join(dir, "integrations.json"), JSON.stringify({ enabled: true }));
  const prep = await runPresenter(["prepare", "--store", storePath], { home: dir });
  assert.equal(prep.exitCode, 0);
  const prepJson = JSON.parse(prep.stdout);
  const remote = prepJson.snapshot.machines.find((m) => m.id === "remote:m1");
  assert.ok(remote);
  assert.equal(remote.network.sshIface, "utun6");
  assert.equal(remote.network.status, "ok");
});

test("inspectMachineNetworks tracks ProxyCommand child sockets and uses path probes for suboptimal detection", async (t) => {
  const dir = await temporary(t), storePath = path.join(dir, "insights.json"), fleetPath = path.join(dir, "fleet.json");
  const baseSnap = exportSnapshot(snapshot, Intl.DateTimeFormat().resolvedOptions().timeZone);
  await atomicWriteJson(fleetPath, {
    version: 1,
    machines: {
      k1: { id: "m1", name: "devbox-a", connected: true, cursor: "abcdef0123456789", snapshot: baseSnap },
    },
  });

  // 1. Socket lives on ssh-fastpath child PID (12696) of ssh (12695); en0 is faster than utun6 route -> "ok"
  const psFast = [
    "12695 90570 ssh -S /Users/u/.local/state/herdr-core/default/ssh-7ad4056ac9df -T devbox-a sh -c 'exec \"$p\" connect'",
    "12696 12695 /Users/u/.local/bin/ssh-fastpath merlin-ssh-sg.tiktok-row.org 22222",
  ].join("\n");
  const ifOut = "en0: flags=8863<UP>\n\tinet 10.70.227.106\nutun6: flags=8051<UP>\n\tinet 10.254.153.248\n";
  const lsofChild = "ssh-fastp 12696 u 3u IPv4 0x1 0t0 TCP 10.70.227.106:51234->10.105.211.183:22222 (ESTABLISHED)\n";
  const nsChild = "tcp4 0 0 10.70.227.106.51234 10.105.211.183.22222 ESTABLISHED 100 200 4194240 131072 ssh-fastpa:12696\n";

  let tick = 1000;
  const runnerFast = async (program, args) => {
    if (program === "hc" && args[0] === "machine") return JSON.stringify({ machines: [{ id: "m1", name: "devbox-a", target: "devbox-a", state: "connected" }] });
    if (program === "hc" && args[0] === "ls") { tick += 400; return JSON.stringify({ terminals: [{ address: "devbox-a/t1" }] }); }
    if (program === "/bin/ps") return psFast;
    if (program === "/sbin/ifconfig") return ifOut;
    if (program === "/usr/sbin/lsof") return lsofChild;
    if (program === "/usr/sbin/netstat") return nsChild;
    if (program === "/sbin/route") return "  interface: utun6\n";
    throw new Error(`unexpected ${program}`);
  };

  const fastRes = await inspectMachineNetworks([{ id: "m1", name: "devbox-a", connected: true }], {
    platform: "darwin",
    now: () => tick,
    runner: runnerFast,
    probePaths: async () => ({
      best: { iface: "en0", proto: "tcp4", localIp: "10.70.227.106", foreignIp: "10.105.211.183", rttMs: 120.0 },
      candidates: [
        { iface: "en0", proto: "tcp4", ok: true, rttMs: 120.0 },
        { iface: "utun6", proto: "tcp4", ok: true, rttMs: 420.0 },
      ],
    }),
  });
  const mFast = fastRes.machines["remote:m1"];
  assert.equal(mFast.status, "ok");
  assert.equal(mFast.sshPid, 12695);
  assert.equal(mFast.socketPid, 12696);
  assert.equal(mFast.sshIface, "en0");
  assert.equal(mFast.tcpRttMs, 120.0);
  assert.equal(mFast.bestIface, "en0");

  // 2. When ssh is stuck on slow utun6 (420ms) while en0 is 120ms -> "suboptimal"
  const lsofSlow = "ssh-fastp 12696 u 3u IPv4 0x1 0t0 TCP 10.254.153.248:51234->10.105.211.183:22222 (ESTABLISHED)\n";
  const nsSlow = "tcp4 0 0 10.254.153.248.51234 10.105.211.183.22222 ESTABLISHED 100 200 4194240 131072 ssh-fastpa:12696\n";
  const subRes = await inspectMachineNetworks([{ id: "m1", name: "devbox-a", connected: true }], {
    platform: "darwin",
    now: () => tick,
    runner: async (program, args) => {
      if (program === "/usr/sbin/lsof") return lsofSlow;
      if (program === "/usr/sbin/netstat") return nsSlow;
      return runnerFast(program, args);
    },
    probePaths: async () => ({
      best: { iface: "en0", proto: "tcp4", localIp: "10.70.227.106", foreignIp: "10.105.211.183", rttMs: 120.0 },
      candidates: [
        { iface: "en0", proto: "tcp4", ok: true, rttMs: 120.0 },
        { iface: "utun6", proto: "tcp4", ok: true, rttMs: 420.0 },
      ],
    }),
  });
  assert.equal(subRes.machines["remote:m1"].status, "suboptimal");
  assert.match(subRes.machines["remote:m1"].detail, /utun6.*420ms.*en0.*120ms/);

  // 3. resetMachineNetwork respects probePaths reachability
  const blockedReset = await resetMachineNetwork(storePath, "devbox-a", {
    platform: "darwin",
    runner: runnerFast,
    now: () => tick,
    probePaths: async () => ({ best: null, candidates: [] }),
    killPid: () => { throw new Error("should not kill when unreachable"); },
    sleepFn: async () => { tick += 500; },
  });
  assert.equal(blockedReset.ok, false);
  assert.equal(blockedReset.action, "skipped");
});

test("inspectMachineNetworks runs hc ls concurrently with interface path probes", async () => {
  const psFast = [
    "12695 90570 ssh -S /Users/u/.local/state/herdr-core/default/ssh-7ad4056ac9df -T devbox-a sh -c 'exec \"$p\" connect'",
    "12696 12695 /Users/u/.local/bin/ssh-fastpath merlin-ssh-sg.tiktok-row.org 22222",
  ].join("\n");
  const ifOut = "utun6: flags=8051<UP>\n\tinet 10.254.179.209\n";
  const lsofChild = "ssh-fastp 12696 u 3u IPv4 0x1 0t0 TCP 10.254.179.209:51234->10.105.211.183:22222 (ESTABLISHED)\n";
  const nsChild = "tcp4 0 0 10.254.179.209.51234 10.105.211.183.22222 ESTABLISHED 100 200 131072 131072 ssh-fastpa:12696\n";

  let lsStarted = false;
  let probeSawLsRunning = false;
  let lsFinished = false;

  const res = await inspectMachineNetworks([{ id: "m1", name: "devbox-a", connected: true }], {
    platform: "darwin",
    runner: async (program, args) => {
      if (program === "hc" && args[0] === "machine") return JSON.stringify({ machines: [{ id: "m1", name: "devbox-a", target: "devbox-a", state: "connected" }] });
      if (program === "hc" && args[0] === "ls") {
        lsStarted = true;
        await new Promise((r) => setTimeout(r, 80));
        lsFinished = true;
        return JSON.stringify({ terminals: [{ address: "devbox-a/t1" }] });
      }
      if (program === "/bin/ps") return psFast;
      if (program === "/sbin/ifconfig") return ifOut;
      if (program === "/usr/sbin/lsof") return lsofChild;
      if (program === "/usr/sbin/netstat") return nsChild;
      if (program === "/sbin/route") return "  interface: utun6\n";
      throw new Error(`unexpected ${program}`);
    },
    probePaths: async () => {
      probeSawLsRunning = lsStarted && !lsFinished;
      await new Promise((r) => setTimeout(r, 80));
      return {
        best: { iface: "utun6", proto: "tcp4", localIp: "10.254.179.209", foreignIp: "10.105.211.183", rttMs: 120.0 },
        candidates: [{ iface: "utun6", proto: "tcp4", ok: true, rttMs: 120.0 }],
      };
    },
  });

  assert.equal(probeSawLsRunning, true, "expected hc ls to already be in flight when probePaths starts");
  assert.equal(res.machines["remote:m1"].status, "ok");
  assert.ok(res.machines["remote:m1"].latencyMs >= 70 && res.machines["remote:m1"].latencyMs < 140);
});

test("fleetSnapshots routes sync over dedicated SSH ControlMaster when target is safe and via=false", async (t) => {
  const dir = await temporary(t), store = path.join(dir, "insights.json");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const calls = [];
  const runner = async (program, args, options) => {
    calls.push({ program, args, options });
    if (program === "hc" && args[0] === "machine") {
      return JSON.stringify({
        machines: [{ id: "m-ssh", name: "devbox-ssh", target: "merlin-verl-dbox2-sglang517", via: false, state: "connected", temporary: false }],
      });
    }
    if (program === "hc" && args[0] === "exec") {
      throw new Error("should not use hc exec when direct ssh succeeds");
    }
    if (program === "ssh") {
      const cmd = args[args.length - 1];
      if (cmd.includes("command -v node")) return "/remote/node\n";
      if (cmd.includes(" -e ")) {
        assert.ok(JSON.parse(options.input).files["remote-export.mjs"]);
        return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" });
      }
      if (cmd.includes("remote-export.mjs")) {
        assert.ok(cmd.includes(`'TZ=${timezone}'`));
        assert.ok(cmd.includes("'HERDR_INSIGHTS_MACHINE_ID=m-ssh'"));
        assert.ok(cmd.includes("'HERDR_INSIGHTS_ACCEPT_GZIP=1'"));
        return JSON.stringify(exportSnapshot(snapshot, timezone));
      }
    }
    throw new Error(`unexpected ${program} ${args.join(" ")}`);
  };

  const res = await fleetSnapshots(store, { refresh: true, runner, now: Date.parse(at) });
  assert.equal(res.rows.length, 1);
  assert.equal(res.machines[0].status, "complete");
  assert.equal(calls.filter((c) => c.program === "hc" && c.args[0] === "exec").length, 0);
  const sshCalls = calls.filter((c) => c.program === "ssh");
  assert.equal(sshCalls.length, 3);
  const expectedCtl = sshControlPath("merlin-verl-dbox2-sglang517");
  for (const call of sshCalls) {
    assert.ok(call.args.includes("ControlMaster=no"));
    assert.ok(call.args.includes(`ControlPath=${expectedCtl}`));
    assert.ok(call.args.includes("merlin-verl-dbox2-sglang517"));
  }
});

test("syncMachine falls back to hc exec when direct SSH fails and skips unsafe or via targets", async () => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const bundle = { files: { "remote-export.mjs": "" }, revision: "rev123" };
  const calls = [];
  const runner = async (program, args) => {
    calls.push({ program, args });
    if (program === "ssh") throw new Error("Helper exited 255: Permission denied");
    if (program === "hc" && args[0] === "exec") {
      if (args.includes("command -v node")) return "/remote/node\n";
      if (args.includes("-e")) return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" });
      return JSON.stringify(exportSnapshot(snapshot, timezone));
    }
    throw new Error(`unexpected ${program}`);
  };

  const synced = await syncMachine(
    { id: "m1", name: "devbox", target: "devbox", via: false },
    null,
    bundle,
    timezone,
    runner,
  );
  assert.equal(synced.error, null);
  assert.equal(calls.filter((c) => c.program === "ssh").length, 1);
  assert.equal(calls.filter((c) => c.program === "hc" && c.args[0] === "exec").length, 3);

  assert.equal(canUseDirectSsh({ target: "merlin-verl-dbox2-sglang517", via: false }), true);
  assert.equal(canUseDirectSsh({ target: "merlin-verl-dbox2-sglang517", via: true }), false);
  assert.equal(canUseDirectSsh({ target: "-oProxyCommand=evil", via: false }), false);
  assert.equal(canUseDirectSsh({ target: "host with space", via: false }), false);
});

test("Cursor falls back to a matching CLI account, replacing overlapping days without credentials", async t => {
  const home = await temporary(t), dir = path.join(home, ".config/Cursor/User/globalStorage");
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
  const put = db.prepare("INSERT INTO ItemTable VALUES(?,?)");
  put.run("cursorAuth/accessToken", "desktop-secret");
  put.run("cursorAuth/cachedScopedProfile", JSON.stringify({authId:"auth0|same-user"}));
  db.close();
  const store = path.join(home, "insights.json");
  await atomicWriteJson(path.join(home, "fleet.json"), {version:1, machines:{box:{
    name:"box", connected:true, runtime:{node:"/bin/node",bundle:"/tmp/collector"}
  }}});
  await atomicWriteJson(path.join(home, "cursor-account.json"), {version:1, rows:[
    {day:"2026-12-16",model:"old",tokens:{total:5},observedAt:1,origin:"billing-cache"}
  ]});
  const { cliUsage } = await import("../../herdr-insights/mods/insights/core/cursor.mjs");
  const auth = path.join(home, ".config/cursor/auth.json");
  await mkdir(path.dirname(auth), {recursive:true});
  const login = sub => atomicWriteJson(auth,{accessToken:"x."+Buffer.from(JSON.stringify({sub})).toString("base64url")+".y"});
  await login("auth0|same-user");
  const result = await cursorSnapshot(store, home, {refresh:true,fetcher:async()=>{throw Error("timeout")},runner:async(program,args)=>{
    assert.equal(program,"hc");
    assert.doesNotMatch(args.join(" "),/desktop-secret|same-user/);
    const key = args.at(-1);
    const rows = await cliUsage(home,key,async()=>new Response('Date,Model,Total Tokens\n"2026-12-16T12:00:00Z","gpt-6.3-astra-high",42\n'));
    await login("auth0|other");
    await assert.rejects(cliUsage(home,key,async()=>assert.fail()),/mismatch/);
    return JSON.stringify(rows);
  }});
  assert.deepEqual(result.rows.map(r=>[r.machine,r.model,r.tokens.total]),[["cursor-account","gpt-6.3-astra-high",42]]);
  assert.deepEqual(result.warnings,[]);
});

test("Antigravity brain ignores nested scratch copies of transcripts", async t => {
  const home = await temporary(t);
  for (const dir of ["real","real/scratch/copy"]) {
    const logs = path.join(home,"brain",dir,".system_generated/logs");
    await mkdir(logs,{recursive:true});
    await writeFile(path.join(logs,"transcript.jsonl"),JSON.stringify({source:"MODEL",step_index:1,created_at:"2026-12-16T12:00:00Z",input_tokens:42,output_tokens:1})+"\n");
  }
  const { discoverFiles } = await import("../../herdr-insights/mods/insights/core/scan.mjs");
  const files = await discoverFiles({sources:[{id:"agy",enabled:true,adapter:"antigravity",roots:["~/brain"]}]},home,{}, {agy:{rootsAvailable:0}});
  assert.equal(files.length,1);
  assert.doesNotMatch(files[0].file,/scratch/);
});

test("Cursor protects confirmed history from malformed, empty, or regressed exports", async (t) => {
  assert.throws(() => parseUsageCsv("Date,Model,Total Tokens\n2026-12-16T10:00:00Z,model-a,broken\n"), /Malformed Cursor usage CSV/);
  assert.throws(() => parseUsageCsv("Date,Model,Total Tokens\n2026-12-16T10:00:00Z,model-a\n"), /Malformed Cursor usage CSV/);
  assert.throws(() => parseUsageCsv("Date,Model,Total Tokens\n2026-12-16T10:00:00Z,model-a,\n"), /Malformed Cursor usage CSV/);
  assert.throws(() => parseUsageCsv("Date,Model,Total Tokens\n# partial trailer\n"), /Incomplete Cursor CSV/);

  const fullHeader = [
    "Date", "Cloud Agent ID", "Automation ID", "Kind", "Model", "Max Mode",
    "Input (w/ Cache Write)", "Input (w/o Cache Write)", "Cache Read", "Output Tokens", "Total Tokens", "Requests",
  ].join(",");
  const parsedWithFreeBlank = parseUsageCsv([
    fullHeader,
    '"2026-12-22T15:09:48.333Z","","","On-Demand","gpt-6.3-astra-high","No","","","","","","Free"',
    '"2026-12-23T10:07:27.327Z","","","Included","gemini-helium","No","10","5","100","2","117","Free"',
    '"2026-12-23T11:00:00.000Z","","","On-Demand","gpt-6.3-astra-high","No","20","10","200","4","234","2.5"',
  ].join("\n"));
  assert.deepEqual(parsedWithFreeBlank.map((r) => [r.model, r.tokens.total]), [
    ["gemini-helium", 117],
    ["gpt-6.3-astra-high", 234],
  ]);
  assert.throws(
    () => parseUsageCsv(`${fullHeader}\n"2026-12-22T15:09:48.333Z","","","On-Demand","gpt-6.3-astra-high","No","","","","","","1.0"\n`),
    /Malformed Cursor usage CSV/,
  );
  assert.throws(
    () => parseUsageCsv(`${fullHeader}\n"2026-12-22T15:09:48.333Z","","","On-Demand","gpt-6.3-astra-high","No","","5","","","","Free"\n`),
    /Malformed Cursor usage CSV/,
  );
  assert.throws(
    () => parseUsageCsv(`${fullHeader}\n"bad-date","","","On-Demand","gpt-6.3-astra-high","No","","","","","","Free"\n`),
    /Malformed Cursor usage CSV/,
  );

  const home = await temporary(t);
  const dbDir = path.join(home, ".config/Cursor/User/globalStorage");
  await mkdir(dbDir, { recursive: true });
  const db = new DatabaseSync(path.join(dbDir, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
  const put = db.prepare("INSERT INTO ItemTable VALUES(?,?)");
  put.run("cursorAuth/accessToken", "opaque-token");
  put.run("cursorAuth/cachedScopedProfile", JSON.stringify({ authId: "auth0|user-protect" }));
  db.close();

  const today = localDay(Date.now());
  const yesterday = localDay(Date.now() - 86400000);
  const store = path.join(home, "data/insights.json");
  const cacheFile = path.join(home, "data/cursor-account.json");
  const seedCache = async () => atomicWriteJson(cacheFile, {
    version: 1,
    attemptedAt: null,
    syncedAt: "2026-12-16T00:00:00Z",
    error: null,
    rows: [{ day: yesterday, model: "model-a", tokens: { total: 100 }, observedAt: 1000, origin: "account-export" }],
  });

  const cases = [
    {
      name: "malformed row in CSV",
      csv: `Date,Model,Total Tokens\n"${yesterday}T10:00:00Z",model-a,200\n"${yesterday}T11:00:00Z",model-b,bad\n`,
      match: /Malformed Cursor usage CSV/,
    },
    {
      name: "regressed confirmed day",
      csv: `Date,Model,Total Tokens\n"${yesterday}T10:00:00Z",model-a,50\n`,
      match: /regressed confirmed usage/,
    },
    {
      name: "empty active export",
      csv: "Date,Model,Total Tokens\n",
      match: /returned no usage for active window/,
    },
    {
      name: "omitted confirmed day",
      csv: `Date,Model,Total Tokens\n"${today}T10:00:00Z",model-a,10\n`,
      match: /omitted confirmed day/,
    },
  ];

  for (const item of cases) {
    await seedCache();
    const res = await cursorSnapshot(store, home, {
      refresh: true,
      fetcher: async () => new Response(item.csv),
    });
    assert.equal(res.rows.length, 1, item.name);
    assert.equal(res.rows[0].day, yesterday, item.name);
    assert.equal(res.rows[0].tokens.total, 100, item.name);
    assert.equal(res.machines[0].status, "stale", item.name);
    assert.match(res.machines[0].error, item.match, item.name);
  }
});

test("Cursor remote fallback recovers across expired local login and multiple connected machines", async (t) => {
  const home = await temporary(t);
  const dbDir = path.join(home, ".config/Cursor/User/globalStorage");
  await mkdir(dbDir, { recursive: true });
  const expiredJwt = "h." + Buffer.from(JSON.stringify({ sub: "auth0|expired-user", exp: 1000 })).toString("base64url") + ".s";
  const db = new DatabaseSync(path.join(dbDir, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
  db.prepare("INSERT INTO ItemTable VALUES(?,?)").run("cursorAuth/accessToken", expiredJwt);
  db.close();

  const store = path.join(home, "data/insights.json");
  await atomicWriteJson(path.join(home, "data/fleet.json"), {
    version: 1,
    machines: {
      m1: { id: "m1", name: "box-1", connected: true, listed: true, syncedAt: "2026-12-16T02:00:00Z", runtime: { node: "/n1", bundle: "/b1" } },
      m2: { id: "m2", name: "box-2", connected: true, listed: true, syncedAt: "2026-12-16T01:00:00Z", runtime: { node: "/n2", bundle: "/b2" } },
    },
  });

  const tried = [];
  const today = localDay(Date.now());
  const res = await cursorSnapshot(store, home, {
    refresh: true,
    fetcher: async () => assert.fail("local expired JWT must not call local fetcher"),
    runner: async (_program, args) => {
      const target = args[args.indexOf("--on") + 1];
      tried.push(target);
      if (target === "box-1") throw new Error("Helper exited 1: missing auth");
      return JSON.stringify([{ day: today, model: "astra-high", tokens: { total: 88 } }]);
    },
  });
  assert.deepEqual(tried, ["box-1", "box-2"]);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].tokens.total, 88);
  assert.equal(res.machines[0].status, "account-wide");
  assert.equal(res.machines[0].error, null);
  assert.ok(res.machines[0].syncedAt);
  assert.equal(res.machines[0].dataAsOf, res.machines[0].syncedAt);
  assert.equal(res.machines[0].coverage, `${today} – ${today}`);
  const persisted = await readFile(path.join(home, "data/cursor-account.json"), "utf8");
  assert.equal(persisted.includes("expired-user"), false);
});

test("remote collector auto-recovers after devbox rebuild deletes deployed bundle", async (t) => {
  const dir = await temporary(t), store = path.join(dir, "insights.json");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let deploys = 0;
  let exportCalls = 0;
  let bundleMissing = false;
  let failRedeploy = false;
  const runner = async (_program, args) => {
    if (args[0] === "machine") return JSON.stringify({ machines: [{ id: "id-heal", name: "devbox", state: "connected" }] });
    if (args.includes("command -v node")) return "/remote/node\n";
    if (args.includes("-e")) {
      deploys += 1;
      if (failRedeploy) throw new Error("deploy failed");
      bundleMissing = false;
      return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" });
    }
    exportCalls += 1;
    if (bundleMissing) {
      throw new Error("Helper exited 1: Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/remote/bundle/remote-export.mjs'");
    }
    return JSON.stringify(exportSnapshot({ ...snapshot, generatedAt: new Date(Date.now()).toISOString() }, timezone));
  };

  const now = Date.now();
  const first = await fleetSnapshots(store, { refresh: true, runner, now });
  assert.equal(deploys, 1);
  assert.equal(first.machines[0].status, "complete");

  bundleMissing = true;
  const healed = await fleetSnapshots(store, { refresh: true, runner, now: now + 70000 });
  assert.equal(deploys, 2, "auto-redeploys in the same refresh when remote bundle disappears");
  assert.equal(exportCalls, 3);
  assert.equal(healed.machines[0].status, "complete");
  assert.equal(healed.machines[0].error, null);

  bundleMissing = true;
  failRedeploy = true;
  const failed = await fleetSnapshots(store, { refresh: true, runner, now: now + 140000 });
  assert.match(failed.machines[0].error, /Remote/);
  const fleet = JSON.parse(await readFile(path.join(dir, "fleet.json"), "utf8"));
  assert.equal(Object.values(fleet.machines)[0].runtime, null, "broken cached runtime is invalidated for next retry");
});

test("remote sync invalidates revised unknown-model buckets without losing archived history", async (t) => {
  const dir = await temporary(t), storePath = path.join(dir, "insights.json");
  const remoteHome = await temporary(t);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const machine = { id: "host-rev", name: "devbox", state: "connected", temporary: false };
  const identity = await runtimeIdentity();
  const remoteStore = await prepareRemoteStore({ home: remoteHome, timezone, machineId: machine.id, instance: identity });

  // Verify transaction rollback also restores store.invalidated cleanly.
  const txStore = emptyStore({ sources: [] });
  const txFile = newFileEntry(txStore, { sourceId: "pi", adapter: "pi", path: "/a.jsonl", size: 0, mtimeMs: 0 });
  addUsage(txStore, txFile, { day: "2026-12-16", session: "s", harness: "pi", provider: "p", model: "unknown", project: "" },
    { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, "k1");
  const beforeRollback = JSON.stringify(txStore);
  const tx = beginStoreTransaction(txStore, { fileId: txFile.id });
  resetFileEntry(txStore, txFile);
  assert.ok(Array.isArray(txStore.invalidated) && txStore.invalidated.length === 1);
  rollbackStoreTransaction(tx);
  assert.equal(JSON.stringify(txStore), beforeRollback);

  const seedRemote = async (entries, invalidated = []) => {
    const data = emptyStore({ sources: [] });
    const file = newFileEntry(data, { sourceId: "fixture", adapter: "codex", path: "/fixture.jsonl", size: 0, mtimeMs: 0 });
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i];
      addUsage(data, file, item, { ...item.tokens, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, `resp-${i}`);
    }
    if (invalidated.length) data.invalidated = invalidated;
    data.lastCompletedScanAt = at;
    data.lastScanAt = at;
    await atomicWriteJson(remoteStore, data);
  };

  const runner = async (_program, args) => {
    if (args[0] === "machine") return JSON.stringify({ machines: [machine] });
    if (args.includes("command -v node")) return "/remote/node\n";
    if (args.includes("-e")) return JSON.stringify({ node: "/remote/node", bundle: "/remote/bundle" });
    const cursorEnv = args.find((a) => typeof a === "string" && a.startsWith("HERDR_INSIGHTS_CURSOR="));
    const cursor = cursorEnv ? cursorEnv.slice("HERDR_INSIGHTS_CURSOR=".length) : null;
    const payload = await runRemoteExport({ home: remoteHome, now: () => Date.parse(at), cursor, machineId: machine.id });
    return encodeWirePayload(payload, { compress: args.includes("HERDR_INSIGHTS_ACCEPT_GZIP=1") });
  };

  // Sync 1: 100 tokens attributed to unknown model
  await seedRemote([{ day: "2026-12-16", session: "s1", harness: "codex", provider: "openai", model: "unknown", project: "/p", tokens: { input: 100, output: 0 } }]);
  const first = await fleetSnapshots(storePath, { refresh: true, runner, now: 1000 });
  assert.equal(first.rows.reduce((sum, r) => sum + r.tokens.total, 0), 100);

  // Sync 2 (delta): s1 revised from unknown -> gpt-6.3-astra-high; total stays 100
  await seedRemote([{ day: "2026-12-16", session: "s1", harness: "codex", provider: "openai", model: "gpt-6.3-astra-high", project: "/p", tokens: { input: 100, output: 0 } }]);
  const second = await fleetSnapshots(storePath, { refresh: true, runner, now: 70000 });
  assert.equal(second.rows.length, 1);
  assert.equal(second.rows[0].model, "gpt-6.3-astra-high");
  assert.equal(second.rows.reduce((sum, r) => sum + r.tokens.total, 0), 100);

  // Sync 3 (full mode without cursor): s1 revised again -> astra-medium; total stays 100
  await rm(path.join(path.dirname(remoteStore), "export-cursors.json"), { force: true });
  await seedRemote([{ day: "2026-12-16", session: "s1", harness: "codex", provider: "openai", model: "astra-medium", project: "/p", tokens: { input: 100, output: 0 } }]);
  const third = await fleetSnapshots(storePath, { refresh: true, runner, now: 140000 });
  assert.equal(third.rows.length, 1);
  assert.equal(third.rows[0].model, "astra-medium");
  assert.equal(third.rows.reduce((sum, r) => sum + r.tokens.total, 0), 100);

  // Sync 4 (wiped devbox): s1 disappeared from remote disk, new s2 added -> archived s1 preserved + s2 added = 150
  await rm(path.join(path.dirname(remoteStore), "export-cursors.json"), { force: true });
  await seedRemote([{ day: "2026-12-17", session: "s2", harness: "codex", provider: "openai", model: "astra-high", project: "/p", tokens: { input: 50, output: 0 } }]);
  const fourth = await fleetSnapshots(storePath, { refresh: true, runner, now: 210000 });
  assert.equal(fourth.rows.length, 2);
  assert.equal(fourth.rows.reduce((sum, r) => sum + r.tokens.total, 0), 150);
  assert.equal(fourth.machines[0].coverage, "2026-12-16 – 2026-12-17");

  // mergeFleet exposes uniform syncedAt, dataAsOf, coverage, and errors on This Mac
  const merged = mergeFleet({ ...snapshot, scan: { ...snapshot.scan, processed: 3, total: 3, errors: 1 }, stats: { files: 3, errors: 1 } }, fourth);
  assert.equal(merged.machines[0].id, "local");
  assert.equal(merged.machines[0].syncedAt, at);
  assert.equal(merged.machines[0].dataAsOf, at);
  assert.equal(merged.machines[0].coverage, "2026-11-05 – 2026-11-05");
  assert.equal(merged.machines[0].total, 3);
  assert.match(merged.machines[0].error, /1 scan error/);
});

test("Cursor skips safe-storage ciphertext locally, uses SSH ControlMaster with hc fallback, and respects intervals/grace", async (t) => {
  const home = await temporary(t);
  const dbDir = path.join(home, "Library/Application Support/Cursor/User/globalStorage");
  await mkdir(dbDir, { recursive: true });
  const db = new DatabaseSync(path.join(dbDir, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
  const put = db.prepare("INSERT INTO ItemTable VALUES(?,?)");
  put.run("cursorAuth/accessToken", "cursor-safe-storage:ciphertext");
  put.run("cursorAuth/cachedScopedProfile", JSON.stringify({ authId: "auth0|enc-user" }));
  db.close();

  const store = path.join(home, "data/insights.json");
  await atomicWriteJson(path.join(home, "data/fleet.json"), {
    version: 1,
    machines: {
      box: {
        id: "m-enc",
        name: "devbox-ssh",
        target: "devbox-ssh",
        via: false,
        connected: true,
        listed: true,
        syncedAt: "2026-12-20T00:00:00Z",
        runtime: { node: "/remote/node", bundle: "/remote/bundle" },
      },
    },
  });

  const t0 = Date.parse("2026-12-20T12:00:00Z");
  const today = localDay(t0);
  const calls = [];
  const okRes = await cursorSnapshot(store, home, {
    refresh: true,
    now: t0,
    ensureMaster: async () => true,
    fetcher: async () => assert.fail("encrypted local token must not call local fetcher"),
    runner: async (program, args) => {
      calls.push({ program, args });
      if (program === "ssh") {
        const cmd = args.at(-1);
        assert.match(cmd, /core\/cursor\.mjs' --usage '[a-f0-9]+'/);
        return JSON.stringify([{ day: today, model: "astra-high", tokens: { total: 123 } }]);
      }
      throw new Error(`unexpected ${program}`);
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].program, "ssh");
  assert.equal(okRes.machines[0].status, "account-wide");
  assert.equal(okRes.machines[0].error, null);
  assert.equal(okRes.rows[0].tokens.total, 123);

  // Within 15 min after success -> skip network/SSH entirely.
  const cachedRes = await cursorSnapshot(store, home, {
    refresh: true,
    now: t0 + CURSOR_REFRESH_INTERVAL_MS - 1000,
    ensureMaster: async () => true,
    runner: async () => assert.fail("must not refresh before 15m interval"),
  });
  assert.equal(cachedRes.rows[0].tokens.total, 123);

  // After 15 min: SSH fails -> falls back to hc exec; both fail transiently within 6h grace -> stays account-wide.
  const fallbackCalls = [];
  const graceRes = await cursorSnapshot(store, home, {
    refresh: true,
    now: t0 + CURSOR_REFRESH_INTERVAL_MS + 1000,
    ensureMaster: async () => true,
    fetcher: async () => assert.fail("encrypted local token must not call local fetcher"),
    runner: async (program, args) => {
      fallbackCalls.push(program);
      if (program === "ssh") throw new Error("Helper exited 255: mux dead");
      if (program === "hc") throw new Error("Remote request timed out");
      throw new Error(`unexpected ${program} ${args}`);
    },
  });
  assert.deepEqual(fallbackCalls, ["ssh", "hc"]);
  assert.equal(graceRes.machines[0].status, "account-wide");
  assert.equal(graceRes.machines[0].error, null);
  assert.deepEqual(graceRes.warnings, []);
  const graceCache = JSON.parse(await readFile(path.join(home, "data/cursor-account.json"), "utf8"));
  assert.equal(graceCache.lastError, "Remote Cursor fetch timed out");
  assert.equal(graceCache.syncedAt, new Date(t0).toISOString());

  // Failed attempt uses 5 min retry interval (not 60s).
  await cursorSnapshot(store, home, {
    refresh: true,
    now: t0 + CURSOR_REFRESH_INTERVAL_MS + CURSOR_RETRY_INTERVAL_MS - 1000,
    ensureMaster: async () => true,
    runner: async () => assert.fail("must not retry before 5m retry interval"),
  });

  // Past 6h grace window -> transient failure surfaces stale with clear reason.
  const staleRes = await cursorSnapshot(store, home, {
    refresh: true,
    now: t0 + CURSOR_STALE_GRACE_MS + 1000,
    ensureMaster: async () => true,
    runner: async () => { throw new Error("Remote request timed out"); },
  });
  assert.equal(staleRes.machines[0].status, "stale");
  assert.match(staleRes.machines[0].error, /Remote Cursor fetch timed out/);

  // Non-transient error (HTTP 401) surfaces immediately even within 6h grace.
  const authRes = await cursorSnapshot(store, home, {
    refresh: true,
    now: t0 + CURSOR_STALE_GRACE_MS + CURSOR_RETRY_INTERVAL_MS + 2000,
    ensureMaster: async () => true,
    runner: async () => { throw new Error("Helper exited 1: Cursor usage HTTP 401"); },
  });
  assert.equal(authRes.machines[0].status, "stale");
  assert.match(authRes.machines[0].error, /Cursor usage HTTP 401/);

  // Fresh syncedAt still must NOT hide HTTP 401.
  await atomicWriteJson(path.join(home, "data/cursor-account.json"), {
    ...graceCache,
    attemptedAt: null,
    error: null,
    lastError: null,
    syncedAt: new Date(t0).toISOString(),
  });
  const immediateAuthRes = await cursorSnapshot(store, home, {
    refresh: true,
    now: t0 + 1000,
    ensureMaster: async () => true,
    runner: async () => { throw new Error("Helper exited 1: Cursor usage HTTP 401"); },
  });
  assert.equal(immediateAuthRes.machines[0].status, "stale");
  assert.match(immediateAuthRes.machines[0].error, /Cursor usage HTTP 401/);
});

test("Cursor preserves both local timeout and remote error, and integrations.cursor=false disables Cursor", async (t) => {
  const home = await temporary(t);
  const dbDir = path.join(home, ".config/Cursor/User/globalStorage");
  await mkdir(dbDir, { recursive: true });
  const db = new DatabaseSync(path.join(dbDir, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT)");
  const put = db.prepare("INSERT INTO ItemTable VALUES(?,?)");
  put.run("cursorAuth/accessToken", "opaque-local");
  put.run("cursorAuth/cachedScopedProfile", JSON.stringify({ authId: "auth0|both-fail" }));
  db.close();

  const dataDir = path.join(home, "data");
  const store = path.join(dataDir, "insights.json");
  await atomicWriteJson(path.join(dataDir, "fleet.json"), {
    version: 1,
    machines: { box: { id: "m1", name: "box", connected: true, listed: true, runtime: { node: "/n", bundle: "/b" } } },
  });
  const res = await cursorSnapshot(store, home, {
    refresh: true,
    now: Date.parse("2026-12-20T12:00:00Z"),
    fetcher: async () => { const e = new Error("aborted"); e.name = "TimeoutError"; throw e; },
    runner: async () => { throw new Error("Helper exited 1: Cursor usage HTTP 502"); },
  });
  assert.equal(res.machines[0].status, "stale");
  assert.match(res.machines[0].error, /Cursor request timed out; remote: Cursor usage HTTP 502/);

  // integrations.json with cursor: false omits cursor-account cleanly.
  await atomicWriteJson(path.join(dataDir, "integrations.json"), { enabled: true, cursor: false });
  await atomicWriteJson(store, emptyStore({ sources: [] }));
  const prep = await runPresenter(["prepare", "--store", store, "--home", home]);
  assert.equal(prep.exitCode, 0);
  const payload = JSON.parse(prep.stdout);
  assert.equal(payload.snapshot.machines.some((m) => m.id === "cursor-account"), false);
  assert.equal(payload.snapshot.machines.some((m) => m.id === "remote:m1"), true);
});
