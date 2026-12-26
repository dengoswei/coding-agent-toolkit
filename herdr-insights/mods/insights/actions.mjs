import path from "node:path";
import { readFile } from "node:fs/promises";
import { appendEvent, clearScreams } from "./core/events.mjs";
import { execute } from "./core/fleet.mjs";
import { terminalFooterModel, terminalIdentity, resolveSession } from "./core/session.mjs";
import { fileURLToPath } from "node:url";

function sameModelName(a, b) {
  const normalize = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9.]+/g, "");
  const left = normalize(a);
  return Boolean(left) && left === normalize(b);
}

export async function captureScream(directory, request, { runner = execute, resolver = resolveSession } = {}) {
  if (typeof request.terminal !== "string" || !request.terminal) throw new Error("Focus an agent terminal before recording a Scream");
  const terminal = JSON.parse(await runner("hc", ["get", request.terminal], { timeout: 3000 }));
  if (!terminal.status?.app) throw new Error("Focus an agent terminal before recording a Scream");
  const identity = terminalIdentity(terminal);
  let info = identity;
  let displayedModel = null;
  try {
    // Snapshot the visible model before any slower process/session lookup.
    displayedModel = terminalFooterModel(await runner("hc", ["read", request.terminal], { timeout: 3000 }));
  } catch { /* An unreadable screen must not discard explicit metadata. */ }
  let machineId = "local";
  if (request.machine) {
    const list = JSON.parse(await runner("hc", ["machine", "ls"], { timeout: 3000 }));
    const machine = list.machines?.find((item) => !item.temporary && (item.name === request.machine || item.id === request.machine
      || request.terminal.startsWith(`${item.name}/`)));
    machineId = `remote-unresolved:${request.machine}`;
    if (machine) {
      machineId = `remote:${machine.id}`;
      try {
        const fleet = JSON.parse(await readFile(path.join(directory, "fleet.json"), "utf8"));
        const runtime = Object.values(fleet.machines).find((item) => item.id === machine.id)?.runtime;
        if (runtime) info = JSON.parse(await runner("hc", ["exec", "--on", machine.name, "--timeout", "5", "--", runtime.node,
          path.join(runtime.bundle, "core/session.mjs"), JSON.stringify(terminal)], { timeout: 7000 }));
      } catch { /* The terminal still identifies the captured event when offline. */ }
    }
  } else info = await resolver(terminal);
  if (identity.modelEvidence === "explicit-label") info = { ...info, model: identity.model, modelEvidence: identity.modelEvidence };
  else if (displayedModel && !(info.modelEvidence === "session-record" && info.model && info.model !== "unknown" && sameModelName(info.model, displayedModel))) {
    info = { ...info, model: displayedModel, modelEvidence: "terminal-footer" };
  } else if ((!info.model || info.model === "unknown") && identity.model !== "unknown") {
    info = { ...info, model: identity.model, modelEvidence: identity.modelEvidence };
  }
  const current = JSON.parse(await runner("hc", ["get", request.terminal], { timeout: 3000 }));
  if (current.foreground?.pid !== terminal.foreground?.pid) info = { tool: "unknown", sessionId: "", model: "unknown", attribution: "process-changed" };
  const event = await appendEvent(directory, { type: "scream", at: request.at, machine: machineId, terminal: request.terminal, ...info });
  return event;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, directory, raw] = process.argv.slice(2);
  if (!directory || !["scream", "undo", "clear"].includes(command)) throw new Error("Invalid Insights action");
  const request = JSON.parse(raw ?? "{}");
  let event;
  if (command === "scream") event = await captureScream(directory, request);
  else if (command === "clear") event = await clearScreams(directory);
  else {
    if (typeof request.id !== "string") throw new Error("Missing event ID");
    event = await appendEvent(directory, { type: "scream_undo", target: request.id });
  }
  console.log(JSON.stringify(event));
}
