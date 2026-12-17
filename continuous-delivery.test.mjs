import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const SCRIPT = fileURLToPath(new URL("./continuous-delivery.mjs", import.meta.url));

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "continuous-delivery-test-"));
  const repo = path.join(base, "repo");
  const data = path.join(base, "data");
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
  g("init", "-q");
  fs.writeFileSync(path.join(repo, "code.txt"), "v1\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  const env = { ...process.env, CLAUDE_PROJECT_DIR: repo, CLAUDE_PLUGIN_DATA: data };
  const run = (event, extra = {}, cwd = repo, session = "s1") =>
    execFileSync("node", [SCRIPT, event], { input: JSON.stringify({ session_id: session, cwd, ...extra }), env, encoding: "utf8" }).trim();
  const runAsync = async (event, extra = {}, cwd = repo, session = "s1") => {
    const child = promisify(execFile)("node", [SCRIPT, event], { env, encoding: "utf8" });
    child.child.stdin.end(JSON.stringify({ session_id: session, cwd, ...extra }));
    return (await child).stdout.trim();
  };
  const remind = (out) => (out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? "" : "");
  const dir = (name) => path.join(repo, ".delivery", name);
  /** The agent writing a task's active.md */
  const task = (name, done = "tests pass", body = "") => {
    fs.mkdirSync(dir(name), { recursive: true });
    fs.writeFileSync(path.join(dir(name), "active.md"), `# ${name}\nDone when: ${done}\n## Now\n${body}## Next\n## Files\n`);
  };
  const journal = (name) => fs.readFileSync(path.join(dir(name), "journal.md"), "utf8");
  const turn = (fn, extra = {}, cwd = repo, session = "s1", prompt = "go on") => {
    run("UserPromptSubmit", { prompt }, cwd, session);
    fn();
    return remind(run("Stop", extra, cwd, session));
  };
  /** The model opening a task with the plugin's skill */
  const open = (name, session = "s1", extra = {}) =>
    remind(run("PostToolUse", { tool_name: "Skill", tool_input: { skill: "continuous-delivery:task", args: name }, tool_response: { success: true }, ...extra }, repo, session));
  /** A turn in which the model opens the task */
  const bind = (name, session = "s1") => turn(() => open(name, session), {}, repo, session, `work on ${name}`);
  /** The model writing a file with its own Write tool */
  const write = (file, text, session = "s1", extra = {}) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return remind(run("PostToolUse", { tool_name: "Write", tool_input: { file_path: file, content: text }, tool_response: {}, ...extra }, repo, session));
  };
  return { base, repo, data, g, run, runAsync, remind, dir, task, journal, turn, open, bind, write, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("SessionStart prints the process with the root filled in and each open task with its Done when", () => {
  const t = setup();
  try {
    t.task("alpha", "pnpm test exits 0");
    const out = t.run("SessionStart");
    assert.match(out, new RegExp(`Open tasks live in \`${escape(fs.realpathSync(t.repo))}/.delivery/\``));
    assert.match(out, /- alpha \(updated [^)]+ UTC\) — Done when: pnpm test exits 0/);
    assert.doesNotMatch(out, /\{ROOT\}/);
  } finally {
    t.cleanup();
  }
});

test("SessionStart says so when there are no open tasks", () => {
  const t = setup();
  try {
    assert.match(t.run("SessionStart"), /No open tasks\./);
  } finally {
    t.cleanup();
  }
});

test("a change in a session without a task is reminded once, with the active.md form", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    const first = t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    assert.match(first, /^This turn changed code\.txt and no task is open in this session\. .*open it with the skill continuous-delivery:task, or first create .*\/\.delivery\/<name>\/active\.md in the form the rules give\. Work finished in this turn needs none\.$/s);
    assert.equal(t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v3\n")), "");
  } finally {
    t.cleanup();
  }
});

test("opening a task with the skill binds the session and shows its files; the turn's entries go to its journal, kept out of git", () => {
  const t = setup();
  try {
    t.task("alpha", "tests pass");
    fs.writeFileSync(path.join(t.dir("alpha"), "decisions.md"), "- Use the ready component — 2026-12-17, prompt x\n");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "fix the tabs\nwith the ready component" });
    t.run("UserPromptSubmit", { prompt: "and check the review page" });
    const shown = t.open("alpha");
    assert.match(shown, /^This session's task: alpha \(.*\/\.delivery\/alpha\/\)\n=== active\.md ===\n# alpha\nDone when: tests pass\n/);
    assert.match(shown, /=== decisions\.md ===\n- Use the ready component/);
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    assert.equal(t.remind(t.run("Stop")), "");
    assert.match(
      t.journal("alpha"),
      /^## \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ prompt s1\nfix the tabs\nwith the ready component\n\n## \S+ prompt s1\nand check the review page\n\n## \S+ turn s1\ncode\.txt\n\n$/,
    );
    assert.equal(fs.readFileSync(path.join(t.repo, ".delivery", ".gitignore"), "utf8"), "journal.md\n");
    assert.doesNotMatch(execFileSync("git", ["-C", t.repo, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }), /journal\.md/);
    const line = t.remind(t.run("UserPromptSubmit", { prompt: "next" }));
    assert.match(line, new RegExp(`^This session's task: alpha \\(${escape(fs.realpathSync(t.repo))}/\\.delivery/alpha/\\)\\. Source of a decision this message states: \`prompt \\d{4}-[^\`]+\`\\.$`));
  } finally {
    t.cleanup();
  }
});

test("the user's typed command opens a task before the reply; none, an unknown name and a subagent's call bind nothing", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("beta");
    t.run("SessionStart");
    assert.match(t.remind(t.run("UserPromptSubmit", { prompt: "/continuous-delivery:task beta" })), /^This session's task: beta \(.*\n=== active\.md ===\n# beta\n/);
    t.run("Stop");
    assert.match(t.journal("beta"), /prompt s1\n\/continuous-delivery:task beta\n/);
    assert.match(t.open("gamma"), /\.delivery\/ has no open task gamma; open tasks: (alpha, beta|beta, alpha)\./);
    assert.match(t.remind(t.run("UserPromptSubmit", { prompt: "go on" })), /^This session's task: beta /);
    assert.equal(t.open("alpha", "s1", { agent_id: "a1", agent_type: "general-purpose" }), "");
    assert.match(t.remind(t.run("UserPromptSubmit", { prompt: "go on" })), /^This session's task: beta /);
    assert.equal(t.open("none"), "This session has no task now.");
    assert.equal(t.remind(t.run("UserPromptSubmit", { prompt: "go on" })), "No task is open in this session.");
    assert.equal(t.run("PostToolUse", { tool_name: "Skill", tool_input: { skill: "other:task", args: "alpha" } }), "");
    assert.equal(t.remind(t.run("UserPromptSubmit", { prompt: "go on" })), "No task is open in this session.");
  } finally {
    t.cleanup();
  }
});

test("a session with no task that writes a task's files itself works on that task; a subagent's or other writes do not bind", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("beta");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "note it" });
    assert.equal(t.write(path.join(t.repo, "code.txt"), "v2\n"), "");
    assert.equal(t.write(path.join(t.dir("beta"), "notes.md"), "x\n", "s1", { agent_id: "a1" }), "");
    assert.equal(t.write(path.join(t.repo, ".delivery", "loose.md"), "x\n"), "");
    assert.match(t.write(path.join(t.dir("alpha"), "active.md"), "# alpha\nDone when: x\n## Now\n## Next\n## Files\n"), /^This session's task: alpha \(.*\/\.delivery\/alpha\/\), whose files it writes\.$/);
    assert.equal(t.write(path.join(t.dir("beta"), "active.md"), "# beta\nDone when: y\n## Now\n## Next\n## Files\n"), "");
    t.run("Stop");
    assert.match(t.journal("alpha"), /prompt s1\nnote it\n/);
    assert.equal(fs.existsSync(path.join(t.dir("beta"), "journal.md")), false);
  } finally {
    t.cleanup();
  }
});

test("a turn that ends with no task open leaves nothing for a later task's journal", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    assert.equal(t.turn(() => {}, {}, t.repo, "s1", "just a question"), "");
    t.bind("alpha");
    assert.doesNotMatch(t.journal("alpha"), /just a question/);
    assert.match(t.journal("alpha"), /work on alpha/);
  } finally {
    t.cleanup();
  }
});

test("an existing .delivery/.gitignore gains the journal line once", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.repo, ".delivery", ".gitignore"), "*.tmp");
    t.run("SessionStart");
    t.bind("alpha");
    t.bind("alpha");
    assert.equal(fs.readFileSync(path.join(t.repo, ".delivery", ".gitignore"), "utf8"), "*.tmp\njournal.md\n");
  } finally {
    t.cleanup();
  }
});

test("opening another task moves the session; the turn that opens it goes to the new one", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("beta");
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => { t.open("beta"); fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"); }, {}, t.repo, "s1", "now beta");
    assert.doesNotMatch(t.journal("alpha"), /now beta/);
    assert.match(t.journal("beta"), /prompt s1\nnow beta\n\n## \S+ turn s1\ncode\.txt\n/);
  } finally {
    t.cleanup();
  }
});

test("after compaction or resume SessionStart prints the session's task with active.md and decisions.md; otherwise the list", () => {
  const t = setup();
  try {
    t.task("alpha", "tests pass");
    fs.writeFileSync(path.join(t.dir("alpha"), "decisions.md"), "- Use the ready component — 2026-12-17, prompt 2026-12-17T08:41:10Z\n");
    t.run("SessionStart", { source: "startup" });
    t.bind("alpha");
    const compact = t.run("SessionStart", { source: "compact" });
    assert.match(compact, /This session's task: alpha \(.*\/\.delivery\/alpha\/\)\n=== active\.md ===\n# alpha\nDone when: tests pass\n## Now/);
    assert.match(compact, /=== decisions\.md ===\n- Use the ready component/);
    assert.doesNotMatch(compact, /Open tasks:/);
    assert.match(t.run("SessionStart", { source: "resume" }), /=== active\.md ===/);
    assert.match(t.run("SessionStart", { source: "fork" }, t.repo, "s2"), /Open tasks:\n- alpha/);
    assert.match(t.run("SessionStart", { source: "clear" }), /Open tasks:/);
    assert.match(t.run("SessionStart", { source: "compact" }), /Open tasks:/);
  } finally {
    t.cleanup();
  }
});

test("a long active.md is cut to fit the output limit: the header and the start of each section stay, with the file's path", () => {
  const t = setup();
  try {
    const lines = (label, n) => Array.from({ length: n }, (_, i) => `- ${label} ${i} ${"x".repeat(80)}`).join("\n");
    t.task("legacy");
    fs.writeFileSync(
      path.join(t.dir("legacy"), "active.md"),
      `# legacy\nDone when: check\nUpdated: 2026-01-01T00:00:00Z\n## Now\n${lines("now", 1000)}\n## Next\n${lines("next", 1000)}\n## Files\n${lines("file", 200)}\n`,
    );
    t.task("current");
    fs.writeFileSync(path.join(t.dir("current"), "active.md"), `# current\nDone when: check\n## Now\n${lines("now", 1000)}\n## Next\n${lines("next", 10)}\n## Files\n${lines("file", 3)}\n`);
    t.run("SessionStart");
    t.bind("legacy");
    const out = t.run("SessionStart", { source: "compact" });
    assert.ok(out.length < 10000, String(out.length));
    assert.match(out, /# legacy\nDone when: check\nUpdated: 2026-01-01T00:00:00Z\n## Now\n- now 0 /);
    assert.match(out, /## Next\n- next 0 /);
    assert.match(out, /## Files\n- file 0 /);
    assert.match(out, new RegExp(`\\[… \\d+ more lines: read in full ${escape(fs.realpathSync(t.repo))}/\\.delivery/legacy/active\\.md\\]`));
    t.bind("current");
    const short = t.run("SessionStart", { source: "compact" });
    assert.ok(short.length < 10000, String(short.length));
    assert.match(short, /- next 9 x+\n## Files\n- file 0 x+\n- file 1 x+\n- file 2 x+\n=== decisions\.md ===/);
    assert.match(short, /## Now\n- now 0 .*\n\[… \d+ more lines: read in full/s);
  } finally {
    t.cleanup();
  }
});

test("messages nobody typed get no journal entry and no line: agent reports, other sessions, scheduled prompts", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.turn(() => t.open("alpha"), { session_crons: [{ id: "c1", cron: "*/5 * * * *", prompt: "check the deploy" }] }, t.repo, "s1", "start");
    assert.equal(t.run("UserPromptSubmit", { prompt: "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>" }), "");
    assert.equal(t.run("UserPromptSubmit", { prompt: '<agent-message from="a9">\n[Subagent hand-back] The text below is the final report' }), "");
    assert.equal(t.run("UserPromptSubmit", { prompt: "Another Claude session sent a message:\n<agent-message from=\"x\">hi</agent-message>" }), "");
    assert.equal(t.run("UserPromptSubmit", { prompt: "check the deploy" }), "");
    assert.notEqual(t.run("UserPromptSubmit", { prompt: "a real one" }), "");
    t.run("Stop");
    const journal = t.journal("alpha");
    assert.match(journal, /\nstart\n/);
    assert.match(journal, /\na real one\n/);
    assert.doesNotMatch(journal, /task-notification|Subagent hand-back|Another Claude session|check the deploy/);
  } finally {
    t.cleanup();
  }
});

test("a session with no task is told so when there are open tasks; without tasks it gets no line", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    assert.equal(t.run("UserPromptSubmit", { prompt: "hello" }), "");
    t.task("alpha");
    assert.match(t.remind(t.run("UserPromptSubmit", { prompt: "hello" })), /^No task is open in this session\.$/);
  } finally {
    t.cleanup();
  }
});

test("AskUserQuestion answers are recorded with their notes, and a bound session is pointed at decisions.md", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.run("UserPromptSubmit", { prompt: "pick the icons" });
    const q = "Where do the icons come from?";
    const out = t.run("PostToolUse", {
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: q, header: "Icons", options: [{ label: "From master" }, { label: "Redraw" }], multiSelect: false }] },
      tool_response: {
        questions: [{ question: q, header: "Icons", options: [{ label: "From master" }, { label: "Redraw" }], multiSelect: false }],
        answers: { [q]: "From master" },
        annotations: { [q]: { notes: "only broadcast-*" } },
      },
    });
    assert.match(t.remind(out), /^Source of a decision these answers state: `answer \d{4}-[^`]+`\.$/);
    assert.equal(t.run("PostToolUse", { tool_name: "Read", tool_input: { file_path: "x" }, tool_response: {} }), "");
    t.run("Stop");
    assert.match(t.journal("alpha"), /## \S+ answer s1\nQ: Where do the icons come from\?\nA: From master\nNote: only broadcast-\*\n\n/);
  } finally {
    t.cleanup();
  }
});

test("PreCompact names what the summary keeps; PostCompact records the summary", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    const pre = t.run("PreCompact", { trigger: "auto" });
    assert.match(pre, /^Keep in the summary: 1\) every decision and constraint the user stated in this session, word for word, with the user's answers to questions; 2\) what the user asked for that is not done yet, and the questions to the user still waiting for an answer; 3\) the work not yet recorded in .*\/\.delivery\/alpha\/active\.md: the steps done, the files changed, the checks run with their results, the current step and the next one\.$/);
    assert.match(t.run("PreCompact", {}, t.repo, "s2"), /3\) the work not yet recorded in a task's active\.md: /);
    assert.equal(t.run("PostCompact", { trigger: "manual", compact_summary: "<summary>\nWork on alpha\n</summary>" }), "");
    assert.match(t.journal("alpha"), /## \S+ compact s1\n<summary>\nWork on alpha\n<\/summary>\n\n$/);
  } finally {
    t.cleanup();
  }
});

test("a turn that changes the open task's active.md or decisions.md and leaves it over 4000 characters is warned", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("long", "check", `${"y".repeat(6000)}\n`);
    t.run("SessionStart");
    t.bind("alpha");
    const grew = t.turn(() => t.task("alpha", "check", `${"z".repeat(5000)}\n`));
    assert.match(grew, /^.*\/\.delivery\/alpha\/active\.md has 50\d\d characters, over 4000: keep only what holds now/);
    assert.match(t.turn(() => t.task("alpha", "check", `${"z".repeat(5200)}\n`)), /active\.md has 52\d\d characters/);
    t.bind("long");
    assert.equal(t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n")), "");
    assert.match(t.turn(() => fs.writeFileSync(path.join(t.dir("long"), "decisions.md"), `${"d".repeat(4100)}\n`)), /long\/decisions\.md has 4101 characters/);
  } finally {
    t.cleanup();
  }
});

test("hooks never write active.md or decisions.md", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.dir("alpha"), "decisions.md"), "- one — 2026-12-17, prompt x\n");
    const read = () => ["active.md", "decisions.md"].map((f) => fs.readFileSync(path.join(t.dir("alpha"), f), "utf8")).join("|");
    const before = read();
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    t.run("PostToolUse", { tool_name: "AskUserQuestion", tool_response: { questions: [{ question: "q" }], answers: { q: "a" } } });
    t.open("alpha");
    t.open("none");
    t.write(path.join(t.dir("alpha"), "notes.md"), "x\n");
    t.run("PreCompact");
    t.run("PostCompact", { compact_summary: "s" });
    t.run("SessionStart", { source: "compact" });
    assert.equal(read(), before);
  } finally {
    t.cleanup();
  }
});

test("closing the session's task drops what waited for its journal and recreates nothing", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("beta");
    t.run("SessionStart");
    t.bind("alpha");
    const out = t.turn(
      () => {
        fs.writeFileSync(path.join(t.repo, "kept.md"), "moved out\n");
        fs.rmSync(t.dir("alpha"), { recursive: true });
      },
      { last_assistant_message: "Closed." },
      t.repo,
      "s1",
      "close it",
    );
    assert.equal(out, "");
    assert.equal(fs.existsSync(t.dir("alpha")), false);
    t.bind("beta");
    assert.doesNotMatch(t.journal("beta"), /close it/);
  } finally {
    t.cleanup();
  }
});

test("a turn continued by a stop hook prints nothing and records its own changes; the next turn starts fresh", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "change it" });
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    assert.notEqual(t.remind(t.run("Stop")), "");
    fs.writeFileSync(path.join(t.repo, "more.txt"), "x\n");
    t.open("alpha");
    assert.equal(t.run("Stop", { stop_hook_active: true }), "");
    assert.match(t.journal("alpha"), /prompt s1\nchange it\n\n## \S+ turn s1\ncode\.txt\n\n## \S+ turn s1\nmore\.txt\n\n$/);
    assert.equal(t.turn(() => {}), "");
  } finally {
    t.cleanup();
  }
});

test("a turn that only commits is not work", () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    t.run("SessionStart");
    assert.equal(t.turn(() => { t.g("add", "-A"); t.g("commit", "-q", "-m", "c"); }), "");
  } finally {
    t.cleanup();
  }
});

test("a turn that changes nothing, or only touches a file, is not work", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    assert.equal(t.turn(() => {}), "");
    assert.equal(t.turn(() => { const f = path.join(t.repo, "code.txt"); const n = new Date(); fs.utimesSync(f, n, n); }), "");
  } finally {
    t.cleanup();
  }
});

test("a new untracked file deep in a new directory is work", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    const out = t.turn(() => { fs.mkdirSync(path.join(t.repo, "a", "b"), { recursive: true }); fs.writeFileSync(path.join(t.repo, "a", "b", "c.txt"), "x"); });
    assert.match(out, /a\/b\/c\.txt/);
  } finally {
    t.cleanup();
  }
});

test("closing a task with no session task bound is no reason to remind", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    const out = t.turn(() => {
      fs.writeFileSync(path.join(t.repo, "kept.md"), "moved out\n");
      fs.rmSync(t.dir("alpha"), { recursive: true });
    });
    assert.equal(out, "");
  } finally {
    t.cleanup();
  }
});

test("the reminder in a linked worktree names the main copy's .delivery", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    const wt = path.join(t.base, "wt");
    t.g("worktree", "add", "-q", wt, "-b", "side");
    t.run("SessionStart", {}, wt);
    const out = t.turn(() => fs.writeFileSync(path.join(wt, "code.txt"), "side\n"), {}, wt);
    assert.match(out, /code\.txt/);
    assert.ok(out.includes(`${fs.realpathSync(t.repo)}/.delivery/`) || out.includes(`${t.repo}/.delivery/`));
  } finally {
    t.cleanup();
  }
});

test("a turn that moves into another working copy is not judged; the next one is judged there", () => {
  const t = setup();
  try {
    const wt = path.join(t.base, "wt");
    t.g("worktree", "add", "-q", wt, "-b", "side");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "go" });
    assert.equal(t.run("Stop", {}, wt), "");
    assert.match(t.turn(() => fs.writeFileSync(path.join(wt, "code.txt"), "side\n"), {}, wt), /This turn changed code\.txt/);
  } finally {
    t.cleanup();
  }
});

test("a start snapshot whose tree is gone still gives a verdict, without naming files", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "go" });
    const file = path.join(t.data, "sessions", "s1.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    state.start.fp = "0123456789abcdef0123456789abcdef01234567";
    fs.writeFileSync(file, JSON.stringify(state));
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    assert.match(t.remind(t.run("Stop")), /^This turn changed the project and/);
  } finally {
    t.cleanup();
  }
});

test("outside git there is no verdict", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "continuous-delivery-nogit-"));
  try {
    const run = (event) =>
      execFileSync("node", [SCRIPT, event], {
        input: JSON.stringify({ session_id: "n", cwd: base }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: base, CLAUDE_PLUGIN_DATA: path.join(base, ".data") },
        encoding: "utf8",
      }).trim();
    run("SessionStart");
    run("UserPromptSubmit");
    fs.writeFileSync(path.join(base, "f.txt"), "x");
    assert.equal(run("Stop"), "");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the repository's own object store gains nothing", () => {
  const t = setup();
  try {
    const count = () => execFileSync("git", ["-C", t.repo, "count-objects", "-v"], { encoding: "utf8" }).match(/^count: (\d+)/m)[1];
    const before = count();
    t.run("SessionStart");
    t.turn(() => fs.writeFileSync(path.join(t.repo, "new.txt"), "fresh content\n"));
    assert.equal(count(), before);
  } finally {
    t.cleanup();
  }
});

test("an edit of the same size in the same second as the last commit is still work", () => {
  for (let i = 0; i < 5; i += 1) {
    const t = setup();
    try {
      t.run("SessionStart");
      const out = t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v9\n"));
      assert.match(out, /code\.txt/);
    } finally {
      t.cleanup();
    }
  }
});

test("open tasks are listed newest first by the last write of active.md, decisions.md or journal.md", () => {
  const t = setup();
  try {
    t.task("older");
    t.task("newer");
    t.task("journaled");
    fs.writeFileSync(path.join(t.dir("journaled"), "journal.md"), "## 2026-02-01T00:00:00Z prompt s1\nx\n\n");
    const at = (name, file, iso) => fs.utimesSync(path.join(t.dir(name), file), new Date(iso), new Date(iso));
    at("older", "active.md", "2026-01-01T00:00:00Z");
    at("newer", "active.md", "2026-01-15T00:00:00Z");
    at("journaled", "active.md", "2025-12-01T00:00:00Z");
    at("journaled", "journal.md", "2026-02-01T00:00:00Z");
    const out = t.run("SessionStart");
    const pos = (n) => out.indexOf(`- ${n} (updated`);
    assert.ok(pos("journaled") < pos("newer") && pos("newer") < pos("older"), out);
    assert.match(out, /- journaled \(updated 2026-02-01 00:00:00 UTC\)/);
  } finally {
    t.cleanup();
  }
});

test("a folder whose file is ACTIVE.md, not active.md, is not a task", () => {
  const t = setup();
  try {
    fs.mkdirSync(path.join(t.repo, ".delivery", "old"), { recursive: true });
    fs.writeFileSync(path.join(t.repo, ".delivery", "old", "ACTIVE.md"), "# registry\n");
    assert.match(t.run("SessionStart"), /No open tasks\./);
  } finally {
    t.cleanup();
  }
});

test("with .delivery committed, a turn that changes and commits only a file in it is not work", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.dir("alpha"), "notes.md"), "v1\n");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.run("SessionStart");
    const out = t.turn(() => {
      fs.writeFileSync(path.join(t.dir("alpha"), "notes.md"), "v2\n");
      t.g("commit", "-q", "-am", "notes");
    });
    assert.equal(out, "");
  } finally {
    t.cleanup();
  }
});

test("with .delivery committed, a turn that changes code and a file in it names only the code", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.dir("alpha"), "notes.md"), "v1\n");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.run("SessionStart");
    const out = t.turn(() => {
      fs.writeFileSync(path.join(t.dir("alpha"), "notes.md"), "v2\n");
      fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    });
    assert.match(out, /This turn changed code\.txt and no task is open in this session/);
  } finally {
    t.cleanup();
  }
});

test("with .delivery ignored through .git/info/exclude, a change is still seen", () => {
  const t = setup();
  try {
    fs.appendFileSync(path.join(t.repo, ".git", "info", "exclude"), ".delivery\n");
    t.task("alpha");
    t.run("SessionStart");
    const out = t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    assert.match(out, /This turn changed code\.txt and no task is open in this session/);
  } finally {
    t.cleanup();
  }
});

test("a session whose first snapshot failed still checks its later turns", () => {
  const t = setup();
  const dotGit = path.join(t.repo, ".git");
  try {
    fs.renameSync(dotGit, `${dotGit}-away`);
    t.run("SessionStart");
    fs.renameSync(`${dotGit}-away`, dotGit);
    const out = t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    assert.match(out, /This turn changed code\.txt/);
  } finally {
    t.cleanup();
  }
});

test("a new session's snapshot does not read files unchanged since the repo index", () => {
  const t = setup();
  const code = path.join(t.repo, "code.txt");
  try {
    const hourAgo = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(code, hourAgo, hourAgo);
    t.g("update-index", "--refresh");
    fs.chmodSync(code, 0o000);
    t.run("SessionStart");
    const out = t.turn(() => fs.writeFileSync(path.join(t.repo, "new.txt"), "x\n"));
    assert.match(out, /This turn changed new\.txt/);
  } finally {
    fs.chmodSync(code, 0o644);
    t.cleanup();
  }
});

test("a damaged index of the plugin's is rebuilt, and the change is still seen", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    const indexes = path.join(t.data, "worktrees");
    const out = t.turn(() => {
      for (const name of fs.readdirSync(indexes)) fs.writeFileSync(path.join(indexes, name), "not an index");
      fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    });
    assert.match(out, /This turn changed code\.txt/);
  } finally {
    t.cleanup();
  }
});

test("two sessions in one working copy that stop at once both see the change", async () => {
  for (let i = 0; i < 5; i += 1) {
    const t = setup();
    try {
      for (const s of ["a", "b"]) {
        t.run("SessionStart", {}, t.repo, s);
        t.run("UserPromptSubmit", { prompt: "go" }, t.repo, s);
      }
      fs.writeFileSync(path.join(t.repo, "code.txt"), `v${i + 2}\n`);
      fs.writeFileSync(path.join(t.repo, "other.txt"), "x\n");
      const outs = await Promise.all(["a", "b"].map((s) => t.runAsync("Stop", {}, t.repo, s)));
      for (const out of outs) assert.match(t.remind(out), /This turn changed code\.txt, other\.txt/);
    } finally {
      t.cleanup();
    }
  }
});
