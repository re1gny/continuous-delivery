#!/usr/bin/env node
// Hooks of the continuous-delivery plugin: SessionStart, UserPromptSubmit, PostToolUse (AskUserQuestion, the `task`
// skill, Edit and Write), Stop, PreCompact, PostCompact.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_TASKS = 15;
const MAX_LINE = 120;
const MAX_PATHS = 5;
const WEEK_MS = 7 * 24 * 3600 * 1000;
const LOCK_MS = 10 * 60 * 1000;
// Claude Code puts a hook's output into context whole only up to 10 000 characters; past that, a 2 000-character preview
const OUTPUT_CAP = 9_500;
const STATE_LIMIT = 4_000;
const SKILL = "continuous-delivery:task";
const EDITS = ["Edit", "Write", "MultiEdit"];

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

const inDelivery = (p) => p === ".delivery" || p.startsWith(".delivery/");

/**
 * Tree hash of the working copy, built in an index of the plugin's own that all sessions of the working copy share.
 * `git status` names what changed since that index was last brought up to date, so only those paths are read: its
 * untracked cache skips unchanged directories, and fsmonitor, when the repository enables it, the unchanged files.
 * `.delivery` is never added; a committed copy stays as the repo index had it, and `changedPaths` leaves it out.
 * Objects go to the plugin's data, never into the repo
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
    git(wc, ["-c", "core.untrackedCache=true", "status", "--porcelain=v2", "-z", "--untracked-files=normal", "--no-renames", "--ignore-submodules=dirty"], env);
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
      const changed = statusPaths(out).filter((p) => !inDelivery(p));
      if (changed.length > 0) git(wc, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], env, changed.join("\0"));
      // The hash needs no blobs, and the weekly prune may have dropped some the index names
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

/** Paths outside `.delivery` that differ between two snapshots; null when the trees cannot be read */
function changedPaths(wc, dataDir, from, to) {
  const repoObjects = tryGit(wc, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const out = tryGit(wc, ["diff-tree", "-r", "-z", "--name-only", from, to], {
    GIT_OBJECT_DIRECTORY: path.join(dataDir, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: repoObjects ?? "",
  });
  return out === null ? null : out.split("\0").filter((p) => p && !inDelivery(p));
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

/** Whole lines from the top within `budget` characters, then a line saying how many more there are and where */
function clipLines(text, budget, file) {
  if (text.length <= budget) return text;
  const lines = text.split("\n");
  const note = (n) => `[… ${n} more lines: read in full ${file}]`;
  const room = budget - note(lines.length).length - 1;
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > room) break;
    kept.push(line);
    used += line.length + 1;
  }
  if (kept.length === 0 && room > 1) kept.push(`${lines[0].slice(0, room - 1)}…`);
  return [...kept, note(lines.length - kept.length)].join("\n");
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

/** active.md within `budget`: its header and each `## ` section keep their start, the longest sections are cut first */
function clipActive(text, budget, file) {
  if (text.length <= budget) return text;
  const parts = text.split(/^(?=## )/m).map((p) => p.trimEnd());
  const given = shares(parts.map((p) => p.length + 1), budget);
  return parts.map((p, i) => clipLines(p, given[i] - 1, file)).join("\n");
}

function prune(dataDir) {
  const cutoff = Date.now() - WEEK_MS;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs < cutoff) fs.rmSync(p, { force: true });
    }
  };
  walk(path.join(dataDir, "sessions"));
  walk(path.join(dataDir, "objects"));
  walk(path.join(dataDir, "worktrees"));
}

function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

/** The argument of the `task` skill: a task name, null for `none`, undefined when it names nothing */
function taskArg(text) {
  const value = (String(text ?? "").trim().split(/\s+/)[0] ?? "").replace(/^[`'"]+|[`'".,]+$/g, "");
  if (!value) return undefined;
  return value.toLowerCase() === "none" ? null : value;
}

/** Messages a person did not type that still reach UserPromptSubmit: agent reports, other sessions, scheduled prompts */
function notTyped(prompt, crons) {
  return /^\s*<(?:task-notification|agent-message)\b/.test(prompt) || /^\s*Another Claude session sent a message/.test(prompt) || crons.includes(prompt.trim());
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
// A subagent's calls and edits outside a task folder never bind the session: leave before any git call
if (event === "PostToolUse" && input.tool_name !== "AskUserQuestion") {
  const ours =
    input.tool_name === "Skill"
      ? input.tool_input?.skill === SKILL
      : EDITS.includes(input.tool_name) && /[\\/]\.delivery[\\/][^\\/]+[\\/]/.test(String(input.tool_input?.file_path ?? ""));
  if (input.agent_id || !ours) process.exit(0);
}
const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
const dataDir = process.env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), ".claude", "plugins", "data", "continuous-delivery");
const root = rootOf(projectDir);
const wc = workingCopyOf(input.cwd, projectDir);
const session = input.session_id || "unknown";
const stateFile = path.join(dataDir, "sessions", `${session}.json`);
const heldFile = path.join(dataDir, "sessions", `${session}.held`);
fs.mkdirSync(path.dirname(stateFile), { recursive: true });
const state = (() => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
})();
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
const context = (hookEventName, additionalContext) =>
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } })}\n`);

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

/** The task's state as the model is shown it: its folder, active.md and decisions.md within `budget` characters */
function stateBlock(name, budget) {
  const dir = taskDir(name);
  const active = readText(path.join(dir, "active.md")).trimEnd();
  const decisions = readText(path.join(dir, "decisions.md")).trimEnd() || "(none yet)";
  const top = `This session's task: ${name} (${dir}/)`;
  const [a, d] = shares([active.length, decisions.length], budget - top.length - 100);
  return [top, "=== active.md ===", clipActive(active, a, path.join(dir, "active.md")), "=== decisions.md ===", clipLines(decisions, d, path.join(dir, "decisions.md"))].join("\n");
}

/** Opens the task `name` for the session (null: none) and returns what the model is shown */
function openTask(name, open) {
  if (name === undefined) return `Name the task to open: ${SKILL} <name>, or none.`;
  if (name === null) {
    state.task = undefined;
    drop();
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
    state.task = undefined;
    state.reminded = false;
    drop();
  }
  const open = tasks(root);
  if (state.task && !open.some((t) => t.name === state.task)) state.task = undefined;
  const text = fs.readFileSync(new URL("./process.md", import.meta.url), "utf8").replaceAll("{ROOT}", root).trimEnd();
  const lines = [text, ""];
  if (state.task && (source === "compact" || source === "resume")) {
    lines.push(stateBlock(state.task, OUTPUT_CAP - text.length));
  } else {
    lines.push("Open tasks:");
    if (open.length === 0) lines.push("No open tasks.");
    for (const t of open.slice(0, MAX_TASKS)) lines.push(clip(`- ${t.name} (updated ${stamp(t.updated)}) — Done when: ${t.done || "(not set)"}`));
    if (open.length > MAX_TASKS) lines.push(`and ${open.length - MAX_TASKS} more`);
  }
  const out = lines.join("\n");
  process.stdout.write(`${out.length > OUTPUT_CAP ? `${out.slice(0, OUTPUT_CAP - 40)}\n[… cut at the hook output limit]` : out}\n`);
  if (!state.start) state.start = snapshot(open);
  save();
} else if (event === "UserPromptSubmit") {
  const open = tasks(root);
  if (state.task && !open.some((t) => t.name === state.task)) state.task = undefined;
  if (!state.start || state.start.fp == null || state.settled) {
    state.start = snapshot(open);
    state.settled = false;
  }
  const prompt = String(input.prompt ?? "");
  if (prompt.trim() && !notTyped(prompt, state.crons ?? [])) {
    const t = Date.now();
    hold({ t, kind: "prompt", body: prompt });
    // The user opens a task with the skill's command; the model is shown it before it replies
    const command = /^\s*\/(?:continuous-delivery:)?task(?:\s+([^]*))?$/.exec(prompt);
    if (command) context("UserPromptSubmit", openTask(taskArg(command[1]), open));
    else if (state.task) {
      context("UserPromptSubmit", `This session's task: ${state.task} (${taskDir(state.task)}/). Source of a decision this message states: \`prompt ${utc(t)}\`.`);
    } else if (open.length > 0) context("UserPromptSubmit", "No task is open in this session.");
  }
  save();
} else if (event === "PostToolUse") {
  const open = tasks(root);
  if (input.tool_name === "AskUserQuestion") {
    const result = input.tool_response ?? {};
    const questions = result.questions ?? input.tool_input?.questions ?? [];
    const body = questions
      .map((q) => {
        const note = result.annotations?.[q.question]?.notes;
        return [`Q: ${q.question}`, `A: ${result.answers?.[q.question] ?? "(no answer)"}`, ...(note ? [`Note: ${note}`] : [])].join("\n");
      })
      .join("\n\n");
    if (!body) process.exit(0);
    const t = Date.now();
    hold({ t, kind: "answer", body });
    if (state.task) context("PostToolUse", `Source of a decision these answers state: \`answer ${utc(t)}\`.`);
  } else if (input.tool_name === "Skill") {
    context("PostToolUse", openTask(taskArg(input.tool_input?.args), open));
    save();
  } else if (!state.task) {
    // A session with no task that writes a task's files works on that task
    const [name, ...rest] = path.relative(real(path.join(root, ".delivery")), real(String(input.tool_input.file_path))).split(path.sep);
    if (rest.length > 0 && open.some((t) => t.name === name)) {
      state.task = name;
      save();
      context("PostToolUse", `This session's task: ${name} (${taskDir(name)}/), whose files it writes.`);
    }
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
  if (changed) hold({ t: Date.now(), kind: "turn", body: listed(paths) });
  const notes = [];
  if (!input.stop_hook_active) {
    const gone = Object.keys(start?.sizes ?? {}).filter((n) => !names.includes(n));
    if (changed && !state.task && !state.reminded && gone.length === 0) {
      state.reminded = true;
      notes.push(
        `This turn changed ${listed(paths)} and no task is open in this session. Work that goes on in a later turn needs ` +
          `a task: open it with the skill ${SKILL}, or first create ${root}/.delivery/<name>/active.md in the form the ` +
          "rules give. Work finished in this turn needs none.",
      );
    }
    const task = open.find((t) => t.name === state.task);
    if (task) {
      ["active.md", "decisions.md"].forEach((file, i) => {
        if (task.sizes[i] > STATE_LIMIT && task.sizes[i] !== start?.sizes?.[task.name]?.[i]) {
          notes.push(
            `${taskDir(task.name)}/${file} has ${task.sizes[i]} characters, over ${STATE_LIMIT}: keep only what holds now ` +
              "and move the rest to a file in the task folder, linked from Files.",
          );
        }
      });
    }
  }
  // A turn's entries go to the task open when it ends; a turn that ends with none leaves no trace
  if (state.task) flush(state.task);
  else if (notes.length === 0) drop();
  state.crons = (input.session_crons ?? []).map((c) => String(c?.prompt ?? "").trim()).filter(Boolean);
  const backgroundAgent = (input.background_tasks ?? []).some((b) => !/shell|bash|command/i.test(String(b?.type ?? b?.kind ?? "")));
  if (input.stop_hook_active || moved || !backgroundAgent) {
    state.start = { fp: now, t: Date.now(), wc, sizes: Object.fromEntries(open.map((t) => [t.name, t.sizes])) };
    state.settled = true;
  }
  save();
  if (notes.length > 0) context("Stop", notes.join("\n\n"));
} else if (event === "PreCompact") {
  const record = state.task ? `${taskDir(state.task)}/active.md` : "a task's active.md";
  process.stdout.write(
    "Keep in the summary: 1) every decision and constraint the user stated in this session, word for word, with the " +
      "user's answers to questions; 2) what the user asked for that is not done yet, and the questions to the user still " +
      `waiting for an answer; 3) the work not yet recorded in ${record}: the steps done, the files changed, the checks ` +
      "run with their results, the current step and the next one.\n",
  );
} else if (event === "PostCompact") {
  const summary = String(input.compact_summary ?? "").trim();
  if (summary) {
    hold({ t: Date.now(), kind: "compact", body: summary });
    if (state.task) flush(state.task);
  }
}
