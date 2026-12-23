// Prints what was said in a task's sessions, the tool calls between messages, the errors their compaction summaries
// record and the tool errors that recur across sessions: `node said.mjs <task folder> [name]`. The task's sessions are
// those its journal names and, up to its first heading, those of the project and its worktrees whose folder, branch or
// files carry the task's name. Without a journal, or when a name is given, they are all the sessions that carry the name.
// Long output leaves out the replies and the steps without a subagent, skill or workflow, unless `--all` is given.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const all = process.argv.includes("--all");
const [folder, name] = process.argv.slice(2).filter((a) => a !== "--all");
if (!folder) {
  console.error("usage: node said.mjs <task folder> [name] [--all]");
  process.exit(2);
}

const journal = path.join(folder, "journal.md");
const headings = !name && fs.existsSync(journal) ? [...fs.readFileSync(journal, "utf8").matchAll(/^## (\S+Z) (?:prompt|answer|turn|compact) ([0-9a-f]{6})$/gm)] : [];
const ids = [...new Set(headings.map((m) => m[2]))];
const start = headings.map((m) => m[1]).sort()[0];

const root = path.resolve(folder, "..", "..");
const worktrees = () => {
  try {
    const list = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const dirs = [...list.matchAll(/^worktree (.+)$/gm)].map((m) => path.resolve(m[1]));
    // For a project inside a larger repository, git lists that repository's folder, which holds other projects too.
    return dirs.includes(fs.realpathSync.native(root)) ? dirs : [];
  } catch {
    return [];
  }
};
const inProject = [root, ...worktrees()].flatMap((dir) => ['"', "/", "\\\\"].map((end) => `"cwd":${JSON.stringify(dir).slice(0, -1)}${end}`));
const escaped = (name || path.basename(folder)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const touches = new RegExp(`"(file_path|cwd|gitBranch)":"[^"]*(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, "u");
const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
const files = fs.existsSync(projects)
  ? fs.readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((d) =>
      fs.readdirSync(path.join(projects, d.name)).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(projects, d.name, f)),
    )
  : [];

const cut = (text, n) => (text.length > n ? `${text.slice(0, n)}…` : text);

const label = (use) => {
  const input = use.input ?? {};
  let what;
  if (use.name === "Agent" || use.name === "Task") what = input.description;
  else if (use.name === "Skill") what = [input.skill, input.args].filter(Boolean).join(" ");
  else if (use.name === "Workflow")
    what = input.name ?? (input.scriptPath && path.basename(input.scriptPath)) ?? /name:\s*["']([^"']+)/.exec(input.script ?? "")?.[1];
  return what ? `${use.name}: ${cut(String(what).replace(/\s+/g, " "), 100)}` : use.name;
};

const entries = [];
const seen = new Set();
const toolOf = new Map();
const failed = new Map();
for (const file of files) {
  const named = ids.some((id) => path.basename(file).startsWith(id));
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    console.error(`skipped ${file}: ${e.message}`);
    continue;
  }
  if (!named && !(touches.test(raw) && inProject.some((cwd) => raw.includes(cwd)))) continue;
  for (const line of raw.split("\n")) {
    // Entries from elsewhere that carry the name are kept: git no longer lists a removed worktree.
    if (!line || (!named && !touches.test(line) && !inProject.some((cwd) => line.includes(cwd)))) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!named && start && !(e?.timestamp < start)) continue;
    // A forked session's transcript repeats the entries of the session it came from.
    if (e?.uuid && seen.has(e.uuid)) continue;
    seen.add(e?.uuid);
    let who, said;
    if (e?.isCompactSummary)
      [who, said] = ["summary", /Errors and fixes[\s\S]*?(?=\n[#* \t]*5\.|$)/i.exec(e.message?.content)?.[0].trimEnd() ?? "(no errors section)"];
    else if (e?.attachment?.type === "queued_command") [who, said] = ["user", e.attachment.prompt];
    else if ((e?.type === "user" || e?.type === "assistant") && !e.isMeta)
      [who, said] = [e.type, e.toolUseResult?.answers ?? e.message?.content];
    else continue;
    let text, calls = [];
    if (Array.isArray(said)) {
      text = said.filter((b) => b?.text != null).map((b) => b.text).join(" ");
      calls = said.filter((b) => b?.type === "tool_use" && b.name).map((b) => ({ id: b.id, name: label(b) }));
      for (const b of said) {
        if (b?.type === "tool_use" && b.id) toolOf.set(b.id, b.name);
        if (b?.type !== "tool_result" || !b.is_error || !b.tool_use_id) continue;
        const message = Array.isArray(b.content) ? b.content.map((c) => c?.text ?? "").join("\n") : String(b.content ?? "");
        // The user turning down a call is their decision, not a tool error; their next message shows it.
        if (!message.includes("doesn't want to proceed"))
          failed.set(b.tool_use_id, { file, time: e.timestamp, session: String(e.sessionId ?? ""), text: message });
      }
    } else if (said && typeof said === "object") {
      text = Object.entries(said)
        .map(([q, a]) => `${typeof a === "string" ? a : JSON.stringify(a)} (answer to: ${q.slice(0, 150)})`)
        .join("; ");
    } else {
      text = String(said ?? "");
      const typed = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
      const name = text.startsWith("<command-") && /<command-name>(\/[^<]*)<\/command-name>/.exec(text);
      if (typed) text = `! ${typed[1]}`;
      else if (name) text = `${name[1]} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? ""}`.trim();
    }
    if (text.startsWith("[Request interrupted by user")) text = "(interrupted)";
    entries.push({ time: e.timestamp, session: String(e.sessionId ?? ""), who, text: text.replace(/\s+/g, " "), calls });
  }
}
entries.sort((a, b) => String(a.time).localeCompare(String(b.time)));

const out = new Set();
const runs = new Map();
const seenCalls = new Set();
const flush = (session) => {
  const run = runs.get(session);
  if (!run) return;
  runs.delete(session);
  const steps = run.steps.map(([name, n]) => (n > 1 ? `${name}×${n}` : name)).join(", ");
  out.add(`${run.time} ${session.slice(0, 6)} steps: ${cut(steps, 1500)}`);
};

for (const { time, session, who, text, calls } of entries) {
  if (!/^ ?(<(?!!--|pasted_content)|\[Image|$)/.test(text)) {
    flush(session);
    out.add(`${time} ${session.slice(0, 6)} ${who}: ${cut(text, who === "summary" ? 3000 : 1500)}`);
  }
  for (const { id, name } of calls) {
    if (id && seenCalls.has(id)) continue;
    if (id) seenCalls.add(id);
    const run = runs.get(session) ?? { time, steps: [] };
    const last = run.steps.at(-1);
    if (last?.[0] === name) last[1]++;
    else run.steps.push([name, 1]);
    runs.set(session, run);
  }
}
for (const session of [...runs.keys()]) flush(session);

// Paths and numbers differ between occurrences of the same error, so they are masked in its key; quoted values
// stay, since they tell one error from another (a missing key, a missing file).
const errorLine = (text) => {
  const lines = text.replace(/<\/?tool_use_error>/g, "").split("\n").map((l) => l.trim()).filter((l) => l && !/^Exit code \d+$/.test(l));
  return lines.findLast((l) => /(Error|Exception)\b|^(Error|fatal|error):/.test(l)) ?? lines[0] ?? "";
};
const groups = new Map();
for (const [id, { file, time, session, text }] of failed) {
  const line = errorLine(text);
  if (!/\p{L}/u.test(line)) continue;
  const key = `${toolOf.get(id) ?? "?"}: ${line.replace(/\/[^\s"'`:,)]+/g, "<path>").replace(/\d+/g, "N")}`;
  const group = groups.get(key) ?? { file, time, session, tool: toolOf.get(id) ?? "?", line, count: 0, sessions: new Set() };
  group.count++;
  group.sessions.add(session.slice(0, 6));
  if (time < group.time) Object.assign(group, { file, time, session, line });
  groups.set(key, group);
}
for (const g of groups.values())
  if (g.sessions.size > 1)
    out.add(`${g.time} ${g.session.slice(0, 6)} errors: ${g.count}× in ${[...g.sessions].sort().join(" ")}: ${g.tool}: ${cut(g.line.replace(/\s+/g, " "), 200)} (${g.file})`);

let lines = [...out].sort();
const users = lines.filter((l) => /^\S+ \S* user: /.test(l)).length;
const lost = ids.filter((id) => !files.some((f) => path.basename(f).startsWith(id)));
let read = `read: ${users} messages of the user, ${new Set(lines.map((l) => l.split(" ")[1])).size} sessions${lost.length > 0 ? `; no transcript of ${lost.join(" ")}` : ""}`;
// Claude Code shows a command's output whole only up to 30 000 characters.
if (!all && lines.join("\n").length > 29_000) {
  lines = lines.filter((l) => !/^\S+ \S* (assistant: |steps: (?!.*\b(Agent|Task|Skill|Workflow)\b))/.test(l));
  read += "; replies left out, --all prints them";
}
lines.push(read);
process.stdout.write(`${lines.join("\n")}\n`);
