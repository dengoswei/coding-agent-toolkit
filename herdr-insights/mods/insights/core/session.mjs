// Resolve only process-linked evidence. Directory recency is never identity.
import { readFile, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Recognize status-bar structure, not a provider/model/tool name whitelist. */
export function terminalFooterModel(screen) {
  if (typeof screen !== "string") return null;
  const plain = screen.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const footer = plain.split(/\r?\n/).slice(-8);
  for (let index = footer.length - 1; index >= 0; index--) {
    const line = footer[index];
    if (/^\s*[›❯>$#|│●`]/.test(line)) continue;
    const parts = line.split(/[·│]|\s{2,}/).map((part) => part.trim()).filter(Boolean);
    if (line.includes("·") && /\b(?:context|window|weekly|remaining|Main)\b/i.test(line)) {
      for (const part of parts) {
        const match = /^([a-z0-9][\w.\-:/+]{1,127})\s+(?:minimal|low|medium|high|xhigh|max|ultra)$/i.exec(part);
        if (match) return match[1].toLowerCase();
      }
    }
    // A thinking column is evidence only inside a multi-column footer with
    // a working directory and the accompanying context meter below it.
    if (parts.length >= 3 && parts.some((part) => /^(?:\/|~\/|[A-Z]:\\)/i.test(part))
      && footer.slice(index + 1).some((part) => /^\s*context:\s*\d+(?:\.\d+)?%/i.test(part))) {
      for (const part of parts) {
        const match = /^([a-z0-9][a-z0-9 ._:/+-]{0,127}?)\s+thinking:\s*(?:off|on|disabled|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(part);
        if (match) return match[1]; // Keep display labels; do not invent API IDs.
      }
    }
  }
  return null;
}

/** Common metadata contract; usable locally even when a remote helper is absent. */
export function terminalIdentity(terminal) {
  const foreground = terminal.foreground ?? {};
  const args = Array.isArray(foreground.argv) ? foreground.argv : [];
  const toolName = terminal.status?.app ?? foreground.name ?? "unknown";
  const tool = toolName === "claude-code" ? "claude" : toolName;
  const labels = terminal.labels ?? {};
  const sessionId = labels["insights.session"] ?? labels["agent.session"] ?? "";
  const validModel = (value) => typeof value === "string" && value.trim() && value.length <= 128 && !/[\u0000-\u001f]/.test(value) ? value.trim() : null;
  let model = validModel(labels["insights.model"]) ?? validModel(labels["agent.model"]);
  let modelEvidence = model ? "explicit-label" : "unknown";
  for (let i = 0; !model && i < args.length; i++) {
    const value = ["--model", "-m"].includes(args[i]) ? args[i + 1] : args[i]?.startsWith("--model=") ? args[i].slice(8) : null;
    model = validModel(value);
    if (model) modelEvidence = "launch-argument";
  }
  return { tool, sessionId, model: model ?? "unknown", attribution: sessionId ? "explicit-label" : "unknown", modelEvidence };
}

export async function resolveSession(terminal, home = os.homedir()) {
  const foreground = terminal.foreground ?? {};
  const args = Array.isArray(foreground.argv) ? foreground.argv : [];
  let { tool, sessionId, model, attribution, modelEvidence } = terminalIdentity(terminal);
  if (tool === "claude" && Number.isInteger(foreground.pid)) {
    try {
      const metadata = JSON.parse(await readFile(path.join(home, ".claude/sessions", `${foreground.pid}.json`), "utf8"));
      const proc = await readFile(`/proc/${foreground.pid}/stat`, "utf8");
      const start = proc.slice(proc.lastIndexOf(")") + 2).split(" ")[19];
      if (metadata.pid === foreground.pid && metadata.cwd === foreground.cwd && String(metadata.procStart) === start
        && typeof metadata.sessionId === "string") { sessionId = metadata.sessionId; attribution = "process-metadata"; }
    } catch { /* No exact current-session metadata. */ }
  }
  if (!sessionId) {
    for (let i = 0; i < args.length - 1; i++) {
      if (["resume", "--resume", "--session-id"].includes(args[i]) && /^[a-f0-9-]{32,36}$/i.test(args[i + 1])) {
        sessionId = args[i + 1]; attribution = "launch-argument"; break;
      }
    }
  }
  if (tool === "codex" && sessionId && modelEvidence !== "explicit-label") {
    let db;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(path.join(home, ".codex/state_5.sqlite"), { readOnly: true });
      const row = db.prepare("SELECT model FROM threads WHERE id = ?").get(sessionId);
      if (typeof row?.model === "string") { model = row.model; modelEvidence = "session-record"; }
    } catch { /* Model stays unknown; do not guess from another session. */ }
    finally { db?.close(); }
  }
  if (tool === "claude" && sessionId && foreground.cwd && modelEvidence !== "explicit-label") {
    let file;
    try {
      file = await open(path.join(home, ".claude/projects", foreground.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`), "r");
      const info = await file.stat(), buffer = Buffer.alloc(Math.min(info.size, 256 * 1024));
      await file.read(buffer, 0, buffer.length, info.size - buffer.length);
      for (const line of buffer.toString("utf8").split("\n")) {
        try { const row = JSON.parse(line); if (row.type === "assistant" && typeof row.message?.model === "string") { model = row.message.model; modelEvidence = "session-record"; } } catch { /* First line may be partial. */ }
      }
    } catch { /* Exact transcript unavailable. */ }
    finally { await file?.close(); }
  }
  return { tool, sessionId: sessionId ?? "", model: model ?? "unknown", attribution, modelEvidence };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await resolveSession(JSON.parse(process.argv[2]))));
