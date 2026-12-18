#!/usr/bin/env node
// Hooks of the continuous-delivery plugin: SessionStart, UserPromptSubmit, UserPromptExpansion (the `task` command),
// PostToolUse (AskUserQuestion, the `task` skill, Edit, Write and NotebookEdit), Stop, PreCompact, PostCompact.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_TASKS = 15;
const MAX_LINE = 120;
const MAX_PATHS = 5;
const WEEK_MS = 7 * 24 * 3600 * 1000;
// Claude Code keeps a session's transcript 30 days by default; an older session cannot be resumed
const SESSION_MS = 30 * 24 * 3600 * 1000;
const LOCK_MS = 10 * 60 * 1000;
// Claude Code puts a hook's output into context whole only up to 10 000 characters; past that, a 2 000-character preview
const OUTPUT_CAP = 9_500;
const STATE_LIMIT = 4_000;
const SKILL = "continuous-delivery:task";
const EDITS = ["Edit", "Write", "NotebookEdit"];
const STATE_FILES = ["active.md", "decisions.md"];

function git(dir, args, env = {}, input) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    // Untranslated messages: a locked index is told apart by its text
    env: { ...process.env, LC_ALL: "C", ...env },
  }).trim();
}

function tryGit(dir, args, env) {
  try {
    return git(dir, args, env);
  } catch {
    return null;
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The main worktree of the project; the project dir itself outside git. */
function rootOf(projectDir) {
  const list = tryGit(projectDir, ["worktree", "list", "--porcelain"]);
  return list ? list.split("\n")[0].replace(/^worktree /, "") : projectDir;
}

/** The working copy the session works in: cwd's worktree when it belongs to the project, else the project dir. */
function workingCopyOf(cwd, projectDir) {
  const common = (dir) => {
    const c = tryGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return c && fs.realpathSync(c);
  };
  const projectCommon = common(projectDir);
  if (cwd && projectCommon && common(cwd) === projectCommon) return tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  return tryGit(projectDir, ["rev-parse", "--show-toplevel"]) ?? projectDir;
}

/** The task files the model keeps up to date and the hooks' own: a turn's changes leave them out */
const isState = (p) => p === ".delivery/.gitignore" || /^\.delivery\/[^/]+\/(?:active|decisions|journal)\.md$/.test(p);

/**
 * Tree hash of the working copy, built in an index of the plugin's own that all sessions of the working copy share.
 * `git status` names what changed since that index was last brought up to date, so only those paths are read: its
 * untracked cache skips unchanged directories, and fsmonitor, when the repository enables it, the unchanged files.
 * The task state files are never added; a committed copy stays as the repo index had it, and `changedPaths` leaves
 * them out. Only hashes enter the index: no file's content is stored, in the plugin's data or in the repo
 */
function fingerprint(wc, dataDir) {
  const [repoObjects, repoIndex] = (tryGit(wc, ["rev-parse", "--path-format=absolute", "--git-path", "objects", "--git-path", "index"]) ?? "").split("\n");
  if (!repoIndex) return null;
  const index = path.join(dataDir, "worktrees", `${createHash("sha1").update(wc).digest("hex")}.idx`);
  const objects = path.join(dataDir, "objects");
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.mkdirSync(objects, { recursive: true });
  const env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: repoObjects, GIT_LITERAL_PATHSPECS: "1" };
  const status = () =>
    git(wc, ["-c", "core.untrackedCache=true", "status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=dirty"], env);
  for (let attempt = 0; ; attempt += 1) {
    try {
      // git leaves its lock behind only when it is killed itself
      const lock = fs.statSync(`${index}.lock`, { throwIfNoEntry: false });
      if (lock && Date.now() - lock.mtimeMs > LOCK_MS) fs.rmSync(`${index}.lock`, { force: true });
      if (!fs.existsSync(index)) seed(repoIndex, index);
      let out;
      try {
        out = status();
      } catch {
        // A damaged index: start again from the repo's
        seed(repoIndex, index);
        out = status();
      }
      const changed = statusPaths(out).filter((p) => !isState(p));
      if (changed.length > 0) git(wc, ["update-index", "--add", "--remove", "--replace", "--info-only", "-z", "--stdin"], env, `${changed.join("\0")}\0`);
      // The hash needs no blobs: the index names files whose content was never stored
      return git(wc, ["write-tree", "--missing-ok"], env);
    } catch (e) {
      // Another session's hook is updating the shared index: wait for it rather than give up
      if (attempt < 30 && /\.lock'?: File exists/.test(String(e?.stderr ?? ""))) {
        sleep(100);
        continue;
      }
      return null;
    }
  }
}

/** Copies the repo index with its mtime, which git's racy-entry check compares file mtimes against */
function seed(repoIndex, index) {
  if (!fs.existsSync(repoIndex)) return fs.rmSync(index, { force: true });
  const tmp = `${index}.${process.pid}.tmp`;
  const { atime, mtime } = fs.statSync(repoIndex);
  fs.copyFileSync(repoIndex, tmp, fs.constants.COPYFILE_FICLONE);
  fs.utimesSync(tmp, atime, mtime);
  fs.renameSync(tmp, index);
}

/** Paths `git status --porcelain=v2 -z --no-renames` reports as changed in the working copy against the index */
function statusPaths(out) {
  return out.split("\0").flatMap((record) => {
    const fields = record.split(" ");
    if (fields[0] === "?") return [record.slice(2)];
    if (fields[0] === "1" && fields[1][1] !== ".") return [fields.slice(8).join(" ")];
    if (fields[0] === "u") return [fields.slice(10).join(" ")];
    return [];
  });
}

/** Paths that differ between two snapshots, the task state files left out; null when the trees cannot be read */
function changedPaths(wc, dataDir, from, to) {
  const repoObjects = tryGit(wc, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const out = tryGit(wc, ["diff-tree", "-r", "-z", "--name-only", from, to], {
    GIT_OBJECT_DIRECTORY: path.join(dataDir, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: repoObjects ?? "",
  });
  return out === null ? null : out.split("\0").filter((p) => p && !isState(p));
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/**
 * Open tasks: the folders of `.delivery/` that have `active.md`, newest first. A task's time is the last write of its
 * active.md, decisions.md or journal.md; hooks append to the journal at the end of every turn that works on the task.
 */
function tasks(root) {
  const dir = path.join(root, ".delivery");
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  return names
    .filter((n) => {
      try {
        return fs.readdirSync(path.join(dir, n)).includes("active.md"); // exact case, also on case-insensitive disks
      } catch {
        return false;
      }
    })
    .map((name) => {
      const folder = path.join(dir, name);
      const active = readText(path.join(folder, "active.md"));
      const decisions = readText(path.join(folder, "decisions.md"));
      const done = active.split(/^## /m)[0].match(/^Done when:\s*(.*)$/m)?.[1]?.trim() ?? "";
      const mtime = (f) => fs.statSync(path.join(folder, f), { throwIfNoEntry: false })?.mtimeMs ?? 0;
      return { name, done, sizes: [active.length, decisions.length], updated: Math.max(mtime("active.md"), mtime("decisions.md"), mtime("journal.md")) };
    })
    .sort((a, b) => b.updated - a.updated || a.name.localeCompare(b.name));
}

function utc(ms) {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

function stamp(ms) {
  return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function clip(s) {
  return s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1)}…` : s;
}

/** Whole lines from the top within `budget` characters; a first line longer than that is cut */
function headLines(text, budget) {
  if (text.length <= budget) return text;
  const kept = [];
  let used = 0;
  for (const line of text.split("\n")) {
    if (used + line.length + 1 > budget) {
      if (kept.length === 0 && budget > 1) kept.push(`${line.slice(0, budget - 1)}…`);
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}

/** Splits `budget` so that each part gets its whole length or an equal share of what the shorter parts leave */
function shares(lengths, budget) {
  const give = lengths.map(() => 0);
  let open = lengths.map((_, i) => i);
  let left = budget;
  while (open.length > 0) {
    const each = Math.floor(left / open.length);
    const whole = open.filter((i) => lengths[i] <= each);
    if (whole.length === 0) {
      for (const i of open) give[i] = each;
      break;
    }
    for (const i of whole) {
      give[i] = lengths[i];
      left -= lengths[i];
    }
    open = open.filter((i) => !whole.includes(i));
  }
  return give;
}

/** `text` within `budget`: its header and each `## ` section keep their start, the longest cut first, then where the rest is */
function clipped(text, budget, file) {
  if (text.length <= budget) return text;
  const note = `[… cut to fit: read in full ${file}]`;
  const parts = text.split(/^(?=## )/m).map((p) => p.trimEnd());
  const given = shares(parts.map((p) => p.length + 1), budget - note.length - 1);
  return [...parts.map((p, i) => headLines(p, given[i] - 1)).filter(Boolean), note].join("\n");
}

function prune(dataDir) {
  const walk = (dir, age) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let removed = 0;
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) removed += walk(p, age);
      else if (fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs < Date.now() - age) {
        fs.rmSync(p, { force: true });
        removed += 1;
      }
    }
    return removed;
  };
  walk(path.join(dataDir, "sessions"), SESSION_MS);
  // An index caches the trees it wrote by hash: once objects go, every index starts again from the repo's
  if (walk(path.join(dataDir, "objects"), WEEK_MS) > 0) fs.rmSync(path.join(dataDir, "worktrees"), { recursive: true, force: true });
}

function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

/** The argument of the `task` skill: a task name, null for `none`, undefined when it names nothing */
function taskArg(text, open) {
  const bare = (s) => s.replace(/^[`'"]+|[`'".,]+$/g, "");
  const whole = bare(String(text ?? "").trim());
  if (open.some((t) => t.name === whole)) return whole;
  const first = bare(whole.split(/\s+/)[0] ?? "");
  if (!first) return undefined;
  return first.toLowerCase() === "none" ? null : first;
}

/** Messages a person did not type that still reach UserPromptSubmit: agent reports, other sessions, scheduled prompts */
function notTyped(prompt, crons) {
  // Claude Code gives a scheduled prompt's first 1000 characters
  const head = prompt.trim().slice(0, 1000);
  return /^\s*<(?:task-notification|agent-message)\b/.test(prompt) || /^\s*Another Claude session sent a message/.test(prompt) || crons.some((c) => c.slice(0, 1000) === head);
}

const real = (file) => {
  try {
    return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  } catch {
    return path.resolve(file);
  }
};

const event = process.argv[2];
const input = readInput();
const written = String(input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? "");
// A subagent's calls bind nothing and get no notes: leave before any git call
if (event === "PostToolUse" && input.tool_name !== "AskUserQuestion") {
  const ours = input.tool_name === "Skill" ? input.tool_input?.skill === SKILL : EDITS.includes(input.tool_name);
  if (input.agent_id || !ours) process.exit(0);
}
if (event === "UserPromptExpansion" && input.command_name !== SKILL) process.exit(0);
const dataDir = process.env.CLAUDE_PLUGIN_DATA;
if (!dataDir) process.exit(0);
const session = input.session_id || "unknown";
const stateFile = path.join(dataDir, "sessions", `${session}.json`);
const heldFile = path.join(dataDir, "sessions", `${session}.held`);
const keptFile = path.join(dataDir, "sessions", `${session}.kept`);
fs.mkdirSync(path.dirname(stateFile), { recursive: true });
const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
};
const state = readState();
// A write outside the task folders matters only to a session that has no task and has not been reminded
if (event === "PostToolUse" && EDITS.includes(input.tool_name) && !/[\\/]\.delivery[\\/][^\\/]+[\\/]/.test(written) && (state.task || state.left || state.reminded)) {
  process.exit(0);
}
const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
const root = rootOf(projectDir);
const wc = workingCopyOf(input.cwd, projectDir);
// Hooks of one session can run at once (SessionStart and PostCompact after a compaction): a reader sees a whole file
const save = () => {
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, stateFile);
};
const snapshot = (open = tasks(root)) => ({
  fp: fingerprint(wc, dataDir),
  t: Date.now(),
  wc,
  sizes: Object.fromEntries(open.map((t) => [t.name, t.sizes])),
});
const taskDir = (name) => path.join(root, ".delivery", name);
const opening = () => `open it with the skill ${SKILL}, or first create ${root}/.delivery/<name>/active.md in the form the rules give`;
const sizeNote = (name, file, size) =>
  `${taskDir(name)}/${file} has ${size} characters, over ${STATE_LIMIT}: keep only what holds now and move the rest to a ` +
  "file in the task folder, linked from Files.";

/** Applies `change` to the session's state as saved, one hook at a time: parallel tool calls run their hooks at once */
function locked(change) {
  const lock = `${stateFile}.lock`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      fs.writeFileSync(lock, "", { flag: "wx" });
      break;
    } catch {
      if (Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 5000) fs.rmSync(lock, { force: true });
      sleep(20);
    }
  }
  try {
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, readState());
    const out = change();
    save();
    return out;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** `file` relative to the working copy when it is a project file git sees: inside it, outside `.delivery`, not ignored */
function projectFile(file) {
  const rel = path.relative(fs.realpathSync(wc), real(file));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep)[0] === ".delivery") return null;
  try {
    git(wc, ["check-ignore", "-q", "--", rel]);
    return null;
  } catch (e) {
    return e.status === 1 ? rel : null;
  }
}
const capped = (text) => (text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP - 40)}\n[… cut at the hook output limit]` : text);
const context = (hookEventName, text) =>
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: capped(text) } })}\n`);

/** Journal entries wait in the session's data until the session names its task; appending keeps concurrent hooks apart */
const hold = (entry) => fs.appendFileSync(heldFile, `${JSON.stringify(entry)}\n`);
const held = () =>
  readText(heldFile)
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
const drop = () => fs.rmSync(heldFile, { force: true });

/** Appends the held entries to the task's journal.md, which `.delivery/.gitignore` keeps out of git */
function flush(name) {
  const entries = held();
  if (entries.length === 0 || !fs.existsSync(path.join(taskDir(name), "active.md"))) return;
  const ignore = path.join(root, ".delivery", ".gitignore");
  const rules = readText(ignore);
  if (!/^\/?journal\.md\s*$/m.test(rules)) fs.appendFileSync(ignore, `${rules && !rules.endsWith("\n") ? "\n" : ""}journal.md\n`);
  const text = entries.map((e) => `## ${utc(e.t)} ${e.kind} ${session.slice(0, 6)}\n${String(e.body).trimEnd()}\n\n`).join("");
  fs.appendFileSync(path.join(taskDir(name), "journal.md"), text);
  drop();
}

/**
 * The task's state as the model is shown it within `budget` characters: its folder, active.md and decisions.md, and
 * how many turns the journal records as changing files after active.md last changed, which active.md may lack
 */
function stateBlock(name, budget) {
  const dir = taskDir(name);
  const active = readText(path.join(dir, "active.md")).trimEnd();
  const decisions = readText(path.join(dir, "decisions.md")).trimEnd() || "(none yet)";
  const since = fs.statSync(path.join(dir, "active.md"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  // The journal keeps whole seconds; a turn's first second counts, since no turn updates active.md within its first second
  const later = [...readText(path.join(dir, "journal.md")).matchAll(/^## (\S+) turn /gm)].filter((m) => Date.parse(m[1]) >= Math.floor(since / 1000) * 1000).length;
  const top = [`This session's task: ${name} (${dir}/)`];
  if (later > 0) top.push(`journal.md records ${later} turn${later === 1 ? "" : "s"} that changed files after active.md last changed (${stamp(since)}).`);
  const [a, d] = shares([active.length, decisions.length], budget - top.join("\n").length - 100);
  return [...top, "=== active.md ===", clipped(active, a, path.join(dir, "active.md")), "=== decisions.md ===", clipped(decisions, d, path.join(dir, "decisions.md"))].join("\n");
}

/** Forgets the session's task once its folder has left `.delivery/`, and says so */
function lost(open) {
  if (!state.task || open.some((t) => t.name === state.task)) return "";
  const name = state.task;
  state.task = undefined;
  drop();
  return `${name}, this session's task, is no longer in ${root}/.delivery/: closed or renamed.`;
}

/** Opens the task `name` for the session (null: none) and returns what the model is shown */
function openTask(name, open) {
  if (name === undefined) return `Name the task to open: ${SKILL} <name>, or none.`;
  if (name === null) {
    // What the turn held so far belongs to the task it leaves
    state.left = state.task ?? state.left;
    state.task = undefined;
    return "This session has no task now.";
  }
  if (!open.some((t) => t.name === name)) {
    return `${root}/.delivery/ has no open task ${name}; open tasks: ${open.map((t) => t.name).join(", ") || "none"}. A task is a folder there with an active.md.`;
  }
  state.task = name;
  return stateBlock(name, OUTPUT_CAP);
}

const listed = (paths) =>
  paths === null
    ? "the project"
    : paths.slice(0, MAX_PATHS).join(", ") + (paths.length > MAX_PATHS ? ` and ${paths.length - MAX_PATHS} more` : "");

if (event === "SessionStart") {
  prune(dataDir);
  const source = input.source ?? "startup";
  if (source === "startup" || source === "clear") {
    for (const key of ["task", "left", "reminded", "due", "kept", "noted"]) state[key] = undefined;
    drop();
    fs.rmSync(keptFile, { force: true });
  }
  const open = tasks(root);
  const gone = lost(open);
  const text = fs.readFileSync(new URL("./process.md", import.meta.url), "utf8").replaceAll("{ROOT}", root).replaceAll("{LIMIT}", STATE_LIMIT).trimEnd();
  const lines = [text, ""];
  if (gone) lines.push(gone);
  if (state.task && (source === "compact" || source === "resume")) {
    lines.push(stateBlock(state.task, OUTPUT_CAP - text.length));
  } else {
    lines.push("Open tasks:");
    if (open.length === 0) lines.push("No open tasks.");
    for (const t of open.slice(0, MAX_TASKS)) lines.push(clip(`- ${t.name} (updated ${stamp(t.updated)}) — Done when: ${t.done || "(not set)"}`));
    if (open.length > MAX_TASKS) lines.push(`and ${open.length - MAX_TASKS} more`);
  }
  process.stdout.write(`${capped(lines.join("\n"))}\n`);
  if (!state.start) state.start = snapshot(open);
  save();
} else if (event === "UserPromptSubmit") {
  const open = tasks(root);
  const lines = [lost(open)].filter(Boolean);
  // Notes on what the last turn changed where no hook saw it, such as shell writes, at their state now
  const due = state.due ?? {};
  state.due = undefined;
  if (due.remind && !state.task) {
    lines.push(`The previous turn changed ${due.remind} and no task is open in this session. If any of that work is left for later, it needs a task: ${opening()}.`);
    if (state.kept) state.kept.delivered = true;
  }
  const bound = open.find((t) => t.name === state.task);
  for (const file of due.size ?? []) {
    const size = bound?.sizes[STATE_FILES.indexOf(file)];
    if (size > STATE_LIMIT) lines.push(sizeNote(bound.name, file, size));
  }
  if (!state.start || state.start.fp == null || state.settled) {
    state.start = snapshot(open);
    state.settled = false;
  }
  const prompt = String(input.prompt ?? "");
  if (prompt.trim() && !notTyped(prompt, state.crons ?? [])) {
    const t = Date.now();
    hold({ t, kind: "prompt", body: prompt });
    if (state.task || open.length > 0) lines.push(`This message's source: \`prompt ${utc(t)}\`.`);
  }
  if (lines.length > 0) context("UserPromptSubmit", lines.join("\n"));
  save();
} else if (event === "UserPromptExpansion") {
  // The user's own `/continuous-delivery:task <name>`, which reaches no Skill call; it runs after UserPromptSubmit
  const open = tasks(root);
  context("UserPromptExpansion", openTask(taskArg(input.command_args, open), open));
  save();
} else if (event === "PostToolUse") {
  const open = tasks(root);
  if (input.tool_name === "AskUserQuestion") {
    const result = input.tool_response ?? {};
    const questions = [result.questions, input.tool_input?.questions].find(Array.isArray) ?? [];
    const body = questions
      .map((q) => {
        const note = result.annotations?.[q.question]?.notes;
        return [`Q: ${q.question}`, `A: ${result.answers?.[q.question] ?? "(no answer)"}`, ...(note ? [`Note: ${note}`] : [])].join("\n");
      })
      .join("\n\n");
    if (!body) process.exit(0);
    const t = Date.now();
    hold({ t, kind: "answer", body });
    if (state.task || open.length > 0) context("PostToolUse", `These answers' source: \`answer ${utc(t)}\`.`);
  } else if (input.tool_name === "Skill") {
    context("PostToolUse", locked(() => openTask(taskArg(input.tool_input?.args, open), open)));
  } else {
    const notes = locked(() => {
      const out = [];
      const [name, ...rest] = path.relative(real(path.join(root, ".delivery")), real(written)).split(path.sep);
      const task = rest.length > 0 && open.some((t) => t.name === name) ? name : undefined;
      if (task && !state.task) {
        // A session with no task that writes a task's files works on that task
        state.task = task;
        out.push(`This session's task: ${task} (${taskDir(task)}/), whose files it writes.`);
      }
      if (task && task === state.task && rest.length === 1 && STATE_FILES.includes(rest[0]) && !(state.noted ?? []).includes(rest[0])) {
        const size = readText(written).length;
        if (size > STATE_LIMIT) {
          state.noted = [...(state.noted ?? []), rest[0]];
          out.push(sizeNote(task, rest[0], size));
        }
      }
      const changed = task || state.task || state.left || state.reminded ? null : projectFile(written);
      if (changed) {
        state.reminded = true;
        out.push(
          `${changed} was changed and no task is open in this session. If any of the work asked for is left for a later ` +
            `turn, it needs a task: ${opening()}. Work all done in this turn needs none.`,
        );
      }
      return out;
    });
    if (notes.length > 0) context("PostToolUse", notes.join("\n\n"));
  }
} else if (event === "Stop") {
  const open = tasks(root);
  const names = open.map((t) => t.name);
  const start = state.start;
  if (state.task && !names.includes(state.task)) {
    // The task was closed: what waited for its journal goes with it
    state.task = undefined;
    drop();
  }
  const now = fingerprint(wc, dataDir);
  // A session that moved to another working copy compares nothing this turn and starts again there
  const moved = Boolean(start?.wc) && start.wc !== wc;
  let paths = [];
  if (start && start.fp != null && now != null && now !== start.fp && !moved) paths = changedPaths(wc, dataDir, start.fp, now);
  const changed = paths === null || paths.length > 0;
  // Stamped with the turn's start, so that a turn is known to have begun after active.md last changed
  if (changed) hold({ t: start?.t ?? Date.now(), kind: "turn", body: listed(paths) });
  // What the hooks did not note during the turn is noted with the next message: the Stop hook says nothing, since its
  // words would make the model reply again
  const gone = Object.keys(start?.sizes ?? {}).filter((n) => !names.includes(n));
  const remind = changed && !state.task && !state.left && !state.reminded && gone.length === 0 ? listed(paths) : undefined;
  if (remind) state.reminded = true;
  const bound = open.find((t) => t.name === state.task);
  const grown = bound
    ? STATE_FILES.filter((file, i) => bound.sizes[i] > STATE_LIMIT && bound.sizes[i] !== start?.sizes?.[bound.name]?.[i] && !(state.noted ?? []).includes(file))
    : [];
  const size = [...new Set([...(state.due?.size ?? []), ...grown])];
  state.due = state.due?.remind || remind || size.length > 0 ? { remind: state.due?.remind ?? remind, size } : undefined;
  // A turn's entries go to the task open when it ends, or to the one it left with `none`. A turn reminded at its end
  // keeps them for a task created after the reminder; any other turn with neither leaves no trace
  const target = state.task ?? state.left;
  if (state.kept) {
    if (target && names.includes(target) && !state.kept.tasks.includes(target)) fs.writeFileSync(heldFile, readText(keptFile) + readText(heldFile));
    if (target || state.kept.delivered) {
      fs.rmSync(keptFile, { force: true });
      state.kept = undefined;
    }
  }
  if (target && names.includes(target)) flush(target);
  else if (state.kept) {
    // The reminded turn, continued by another Stop hook before the reminder was given
    fs.appendFileSync(keptFile, readText(heldFile));
    drop();
  } else if (remind && fs.existsSync(heldFile)) {
    fs.renameSync(heldFile, keptFile);
    state.kept = { tasks: names };
  } else drop();
  state.left = undefined;
  state.noted = undefined;
  state.crons = (input.session_crons ?? []).map((c) => String(c?.prompt ?? "").trim()).filter(Boolean);
  state.start = { fp: now, t: Date.now(), wc, sizes: Object.fromEntries(open.map((t) => [t.name, t.sizes])) };
  // What an agent still running changes before the next message belongs to the next turn; other changes between turns do not
  state.settled = !(input.background_tasks ?? []).some((b) => /agent|workflow|teammate/i.test(String(b?.type ?? b?.kind ?? "")));
  save();
} else if (event === "PreCompact") {
  const file = (name) => (state.task ? `${taskDir(state.task)}/${name}` : `a task's ${name}`);
  process.stdout.write(
    `Keep in the summary: 1) the decisions and constraints the user stated in this session that ${file("decisions.md")} ` +
      "does not hold yet, word for word with their sources, and the user's answers to questions; 2) what the user asked " +
      "for that is not done yet, and the questions to the user still waiting for an answer; 3) the work not yet recorded " +
      `in ${file("active.md")}: the steps done, the files changed, the checks run with their results, the current step ` +
      "and the next one.\n",
  );
} else if (event === "PostCompact") {
  const summary = String(input.compact_summary ?? "").trim();
  if (summary) {
    hold({ t: Date.now(), kind: "compact", body: summary });
    if (state.task) flush(state.task);
  }
}
