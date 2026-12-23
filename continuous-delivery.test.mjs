import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/** A path as the hooks show it: the one git gives, with `/` on every system */
const shown = (file) => fs.realpathSync.native(file).replaceAll(path.sep, "/");
const SCRIPT = fileURLToPath(new URL("./continuous-delivery.mjs", import.meta.url));

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "continuous-delivery-test-"));
  const repo = path.join(base, "repo");
  const data = path.join(base, "data");
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { stdio: "ignore" });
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
  /** What the hooks tell the model with the user's next message, besides the message's source */
  const next = (session = "s1", cwd = repo) =>
    remind(run("UserPromptSubmit", { prompt: "next message" }, cwd, session))
      .split("\n")
      .filter((l) => !/^This message's source: /.test(l))
      .join("\n");
  /** A turn, then the user's next message answered without changes: what that message brings about the turn */
  const turn = (fn, extra = {}, cwd = repo, session = "s1", prompt = "go on") => {
    run("UserPromptSubmit", { prompt }, cwd, session);
    fn();
    assert.equal(run("Stop", extra, cwd, session), "", "the Stop hook never makes the model reply again");
    const told = next(session, cwd);
    assert.equal(run("Stop", extra, cwd, session), "");
    return told;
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
  /** The task the session is bound to, as the hooks saved it */
  const bound = (session = "s1") => JSON.parse(fs.readFileSync(path.join(data, "sessions", `${session}.json`), "utf8")).task;
  /** The user typing the skill's command: UserPromptSubmit, then UserPromptExpansion */
  const typed = (args, session = "s1") => {
    run("UserPromptSubmit", { prompt: `/continuous-delivery:task ${args}` }, repo, session);
    return remind(run("UserPromptExpansion", { command_name: "continuous-delivery:task", command_args: args, command_source: "plugin", prompt: `/continuous-delivery:task ${args}` }, repo, session));
  };
  /** The bodies of the journal's turn entries */
  const turns = (name) => [...journal(name).matchAll(/^## \S+ turn s1\n([^]*?)\n\n/gm)].map((m) => m[1]);
  return { base, repo, data, g, run, runAsync, remind, dir, task, journal, next, turn, open, bind, write, bound, typed, turns, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("SessionStart prints the process with the root filled in and each open task with its Done when", () => {
  const t = setup();
  try {
    t.task("alpha", "pnpm test exits 0");
    const out = t.run("SessionStart");
    assert.match(out, new RegExp(`Open tasks live in \`${escape(shown(t.repo))}/.delivery/\``));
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
    assert.match(first, /^The previous turn changed code\.txt and no task is open in this session\. If any of that work is left for later, it needs a task: open it with the skill continuous-delivery:task, or first create .*\/\.delivery\/<name>\/active\.md in the form the rules give\.$/s);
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
    assert.match(shown, /^This session's task: alpha \(.*\/\.delivery\/alpha\/\)\nSources of the user's words in this turn: `prompt \S+`, `prompt \S+`\.\n=== active\.md ===\n# alpha\nDone when: tests pass\n/);
    assert.match(shown, /=== decisions\.md ===\n- Use the ready component/);
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    assert.equal(t.remind(t.run("Stop")), "");
    assert.match(
      t.journal("alpha"),
      /^## \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ prompt s1\nfix the tabs\nwith the ready component\n\n## \S+ prompt s1\nand check the review page\n\n## \S+ turn s1\ncode\.txt\n\n$/,
    );
    assert.equal(fs.readFileSync(path.join(t.dir("alpha"), ".gitignore"), "utf8"), "journal.md\n.gitignore\n");
    assert.doesNotMatch(execFileSync("git", ["-C", t.repo, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }), /journal\.md/);
    assert.match(t.remind(t.run("UserPromptSubmit", { prompt: "next" })), /^This message's source: `prompt \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ`\.$/);
  } finally {
    t.cleanup();
  }
});

test("the user's typed command opens a task before the reply; none, an unknown name, a subagent's call and other commands bind nothing", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("beta");
    t.run("SessionStart");
    assert.match(t.typed("beta"), /^This session's task: beta \(.*\nSources of the user's words in this turn: .*\n=== active\.md ===\n# beta\n/);
    t.run("Stop");
    assert.match(t.journal("beta"), /prompt s1\n\/continuous-delivery:task beta\n/);
    assert.match(t.open("gamma"), /\.delivery\/ has no open task gamma; open tasks: (alpha, beta|beta, alpha)\./);
    assert.equal(t.bound(), "beta");
    assert.equal(t.open("alpha", "s1", { agent_id: "a1", agent_type: "general-purpose" }), "");
    assert.equal(t.bound(), "beta");
    assert.equal(t.open("none"), "This session has no task now.");
    assert.equal(t.bound(), undefined);
    assert.equal(t.run("PostToolUse", { tool_name: "Skill", tool_input: { skill: "other:task", args: "alpha" } }), "");
    assert.equal(t.run("UserPromptExpansion", { command_name: "other:task", command_args: "alpha", prompt: "/other:task alpha" }), "");
    assert.equal(t.bound(), undefined);
    assert.equal(t.typed(""), "Name the task to open: continuous-delivery:task <name>, or none.");
  } finally {
    t.cleanup();
  }
});

test("a task whose name has a space opens by its whole name", () => {
  const t = setup();
  try {
    t.task("new feature");
    t.task("new");
    t.run("SessionStart");
    assert.match(t.open("new feature"), /^This session's task: new feature /);
    assert.match(t.open('"new feature"'), /^This session's task: new feature /);
    assert.match(t.open("new, as planned"), /^This session's task: new /);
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
    assert.match(t.write(path.join(t.repo, "code.txt"), "v2\n"), /^code\.txt was changed and no task is open in this session\. /);
    assert.equal(t.write(path.join(t.dir("beta"), "notes.md"), "x\n", "s1", { agent_id: "a1" }), "");
    assert.equal(t.write(path.join(t.repo, ".delivery", "loose.md"), "x\n"), "");
    assert.match(t.write(path.join(t.dir("alpha"), "active.md"), "# alpha\nDone when: x\n## Now\n## Next\n## Files\n"), /^This session's task: alpha \(.*\/\.delivery\/alpha\/\), whose files it writes\.$/);
    assert.equal(t.write(path.join(t.dir("beta"), "active.md"), "# beta\nDone when: y\n## Now\n## Next\n## Files\n"), "");
    t.run("Stop");
    assert.match(t.journal("alpha"), /prompt s1\nnote it\n/);
    assert.equal(fs.existsSync(path.join(t.dir("beta"), "journal.md")), false);
    t.open("none");
    const edit = t.run("PostToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(t.dir("beta"), "active.md"), old_string: "y", new_string: "z" }, tool_response: {} });
    assert.match(t.remind(edit), /^This session's task: beta \(.*\), whose files it writes\.$/);
  } finally {
    t.cleanup();
  }
});

test("writes to two tasks made at once bind the session to one of them, and only that one says so", async () => {
  for (let i = 0; i < 5; i += 1) {
    const t = setup();
    try {
      t.task("alpha");
      t.task("beta");
      t.run("SessionStart");
      const outs = await Promise.all(
        ["alpha", "beta"].map((name) =>
          t.runAsync("PostToolUse", { tool_name: "Write", tool_input: { file_path: path.join(t.dir(name), "notes.md"), content: "x" }, tool_response: {} }),
        ),
      );
      const said = outs.map(t.remind).filter(Boolean);
      assert.equal(said.length, 1, JSON.stringify(outs));
      assert.match(said[0], new RegExp(`^This session's task: ${t.bound()} `));
    } finally {
      t.cleanup();
    }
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

test("a task's own .gitignore gains the journal and itself once", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.dir("alpha"), ".gitignore"), "*.tmp");
    t.run("SessionStart");
    t.bind("alpha");
    t.bind("alpha");
    assert.equal(fs.readFileSync(path.join(t.dir("alpha"), ".gitignore"), "utf8"), "*.tmp\njournal.md\n.gitignore\n");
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
    assert.match(out, new RegExp(`\\[… cut to fit: read in full ${escape(shown(t.repo))}/\\.delivery/legacy/active\\.md\\]\n=== decisions\\.md ===`));
    t.bind("current");
    const short = t.run("SessionStart", { source: "compact" });
    assert.ok(short.length < 10000, String(short.length));
    assert.match(short, /## Now\n- now 0 x+\n- now 1 /);
    assert.match(short, /- next 9 x+\n## Files\n- file 0 x+\n- file 1 x+\n- file 2 x+\n\[… cut to fit: read in full .*\/active\.md\]\n=== decisions\.md ===/);
  } finally {
    t.cleanup();
  }
});

test("an active.md of many sections, opened, keeps every heading and stays within the output limit", () => {
  const t = setup();
  try {
    const sections = Array.from({ length: 120 }, (_, i) => `## Part ${i}\n${"w".repeat(200)}\n`).join("");
    t.task("big");
    fs.writeFileSync(path.join(t.dir("big"), "active.md"), `# big\nDone when: check\n${sections}`);
    fs.writeFileSync(path.join(t.dir("big"), "decisions.md"), `${"- d — prompt x\n".repeat(900)}`);
    t.run("SessionStart");
    for (const out of [t.open("big"), t.typed("big"), t.run("SessionStart", { source: "compact" })]) {
      assert.ok(out.length < 10000, String(out.length));
      assert.equal((out.match(/^## Part \d+/gm) ?? []).length, 120);
      assert.equal((out.match(/cut to fit/g) ?? []).length, 2);
    }
    for (let i = 0; i < 600; i += 1) fs.mkdirSync(path.join(t.repo, ".delivery", `task-with-a-long-name-${i}`)), t.task(`task-with-a-long-name-${i}`);
    const unknown = t.open("gamma");
    assert.ok(unknown.length < 10000, String(unknown.length));
    assert.match(unknown, /\n\[… cut at the hook output limit\]$/);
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

test("a typed message gets its source when the project has tasks; without tasks it gets no line", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    assert.equal(t.run("UserPromptSubmit", { prompt: "hello" }), "");
    t.task("alpha");
    assert.match(t.remind(t.run("UserPromptSubmit", { prompt: "hello" })), /^This message's source: `prompt \S+`\.$/);
  } finally {
    t.cleanup();
  }
});

test("AskUserQuestion answers are recorded with their notes, and their source is given", () => {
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
    assert.match(t.remind(out), /^These answers' source: `answer \d{4}-[^`]+`\.$/);
    assert.equal(t.run("PostToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: "x" }, tool_response: { questions: "x" } }), "");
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
    assert.match(pre, /^Keep in the summary: 1\) the decisions and constraints the user stated in this session that .*\/\.delivery\/alpha\/decisions\.md does not hold yet, word for word with their sources, and the user's answers to questions; 2\) what the user asked for that is not done yet, and the questions to the user still waiting for an answer; 3\) the work not yet recorded in .*\/\.delivery\/alpha\/active\.md: the steps done, the files changed, the checks run with their results, the current step and the next one\.$/);
    assert.match(t.run("PreCompact", {}, t.repo, "s2"), /that a task's decisions\.md does not hold yet.*3\) the work not yet recorded in a task's active\.md: /);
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

test("a turn another Stop hook continues records its own changes; its reminder and entries wait for the next message", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "start the changelog" });
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    assert.equal(t.run("Stop"), "");
    fs.writeFileSync(path.join(t.repo, "more.txt"), "x\n");
    assert.equal(t.run("Stop", { stop_hook_active: true }), "");
    assert.match(t.next(), /^The previous turn changed code\.txt and no task is open/);
    t.task("changelog");
    t.open("changelog");
    t.run("Stop");
    assert.match(t.journal("changelog"), /prompt s1\nstart the changelog\n\n## \S+ turn s1\ncode\.txt\n\n## \S+ turn s1\nmore\.txt\n\n## \S+ prompt s1\nnext message\n\n$/);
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
    assert.ok(out.includes(`${shown(t.repo)}/.delivery/`) || out.includes(`${t.repo}/.delivery/`));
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
    fs.writeFileSync(path.join(wt, "code.txt"), "moved\n");
    assert.equal(t.run("Stop", {}, wt), "");
    assert.equal(t.next("s1", wt), "");
    assert.match(t.turn(() => fs.writeFileSync(path.join(wt, "code.txt"), "side\n"), {}, wt), /The previous turn changed code\.txt/);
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
    t.run("Stop");
    assert.match(t.next(), /^The previous turn changed the project and/);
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
    assert.equal(run("UserPromptSubmit"), "");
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

test("with .delivery committed, a turn that changes and commits only a task's active.md and decisions.md is not work", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.run("SessionStart");
    const out = t.turn(() => {
      t.task("alpha", "changed");
      fs.writeFileSync(path.join(t.dir("alpha"), "decisions.md"), "- d — prompt x\n");
      t.g("add", "-A");
      t.g("commit", "-q", "-m", "state");
    });
    assert.equal(out, "");
  } finally {
    t.cleanup();
  }
});

test("other files of a task folder are work, committed or not; the state files beside them are not named", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.dir("alpha"), "harness.py"), "v1\n");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.run("SessionStart");
    const out = t.turn(() => {
      fs.writeFileSync(path.join(t.dir("alpha"), "harness.py"), "v2\n");
      fs.writeFileSync(path.join(t.dir("alpha"), "plan.md"), "x\n");
      t.task("alpha", "changed");
    });
    assert.match(out, /^The previous turn changed \.delivery\/alpha\/harness\.py, \.delivery\/alpha\/plan\.md and no task is open/);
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
    assert.match(out, /The previous turn changed code\.txt and no task is open in this session/);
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
    assert.match(out, /The previous turn changed code\.txt/);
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
    assert.match(out, /The previous turn changed new\.txt/);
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
    assert.match(out, /The previous turn changed code\.txt/);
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
      assert.deepEqual(outs, ["", ""]);
      for (const s of ["a", "b"]) assert.match(t.next(s), /The previous turn changed code\.txt, other\.txt/);
    } finally {
      t.cleanup();
    }
  }
});

test("while an agent runs in the background, what it changes between turns goes to the next turn, and no turn repeats an earlier one", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    const agent = { background_tasks: [{ id: "b1", type: "subagent", status: "running" }] };
    t.turn(() => fs.writeFileSync(path.join(t.repo, "a.txt"), "x\n"), agent);
    fs.writeFileSync(path.join(t.repo, "b.txt"), "by the agent\n");
    t.turn(() => {}, agent);
    t.turn(() => {}, { background_tasks: [{ id: "m1", type: "monitor", status: "running" }] });
    fs.writeFileSync(path.join(t.repo, "c.txt"), "by the user's editor\n");
    t.turn(() => {});
    t.turn(() => {});
    assert.deepEqual(t.turns("alpha"), ["a.txt", "b.txt"]);
  } finally {
    t.cleanup();
  }
});

test("leaving the task with none keeps the turn: its messages, answers and changes go to the task it left", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    const out = t.turn(
      () => {
        t.run("PostToolUse", { tool_name: "AskUserQuestion", tool_response: { questions: [{ question: "Keep it?" }], answers: { "Keep it?": "Yes" } } });
        fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
        t.open("none");
      },
      {},
      t.repo,
      "s1",
      "decide and leave",
    );
    assert.equal(out, "");
    assert.match(t.journal("alpha"), /prompt s1\ndecide and leave\n\n## \S+ answer s1\nQ: Keep it\?\nA: Yes\n\n## \S+ turn s1\ncode\.txt\n\n$/);
    assert.match(t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v3\n")), /^The previous turn changed code\.txt and no task is open/);
    assert.doesNotMatch(t.journal("alpha"), /v3|go on/);
  } finally {
    t.cleanup();
  }
});

test("a task another session closed is named once to the session that had it open", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("beta");
    t.run("SessionStart");
    t.bind("alpha");
    fs.rmSync(t.dir("alpha"), { recursive: true });
    const said = t.remind(t.run("UserPromptSubmit", { prompt: "go on" }));
    assert.match(said, new RegExp(`^alpha, this session's task, is no longer in ${escape(shown(t.repo))}/\\.delivery/: closed or renamed\\.\nThis message's source: `));
    assert.match(t.remind(t.run("UserPromptSubmit", { prompt: "go on" })), /^This message's source: /);
  } finally {
    t.cleanup();
  }
});

test("the task's files are shown with the count of journaled turns that changed files after active.md last changed", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v3\n"));
    assert.match(t.open("alpha"), /^This session's task: alpha \(.*\)\njournal\.md records 2 turns that changed files after active\.md last changed \(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\): see what they changed and update active\.md if it is behind\.\n=== active\.md ===/);
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    t.turn(() => {
      fs.writeFileSync(path.join(t.repo, "code.txt"), "v4\n");
      // active.md is brought up to date a second into the turn, and the turn ends a second after that
      pause();
      t.task("alpha", "recorded");
      pause();
    });
    assert.match(t.run("SessionStart", { source: "compact" }), /This session's task: alpha \(.*\)\n=== active\.md ===/);
  } finally {
    t.cleanup();
  }
});

test("a turn names its first five changed files and how many more", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    const out = t.turn(() => ["f1", "f2", "f3", "f4", "f5", "f6", "f7"].forEach((f) => fs.writeFileSync(path.join(t.repo, `${f}.txt`), "x")));
    assert.match(out, /^The previous turn changed f1\.txt, f2\.txt, f3\.txt, f4\.txt, f5\.txt and 2 more and no task/);
  } finally {
    t.cleanup();
  }
});

test("pruning objects a week old starts the indexes again, so the next turn still names its files", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    const age = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? age(path.join(dir, e.name)) : fs.utimesSync(path.join(dir, e.name), old, old)));
    age(path.join(t.data, "objects"));
    t.run("SessionStart", { source: "resume" });
    assert.equal(fs.existsSync(path.join(t.data, "worktrees")), false);
    assert.ok(fs.existsSync(path.join(t.data, "sessions", "s1.json")));
    assert.match(t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v3\n"), {}, t.repo, "s2"), /^The previous turn changed code\.txt and/);
  } finally {
    t.cleanup();
  }
});

test("a large new file is hashed, not stored in the plugin's data", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    const size = () => {
      let n = 0;
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : (n += fs.statSync(path.join(dir, e.name)).size)));
      walk(path.join(t.data, "objects"));
      return n;
    };
    const before = size();
    assert.match(t.turn(() => fs.writeFileSync(path.join(t.repo, "big.bin"), randomBytes(8 * 1024 * 1024))), /big\.bin/);
    assert.ok(size() - before < 100 * 1024, String(size() - before));
  } finally {
    t.cleanup();
  }
});


test("the first write of a session with no task is reminded at once and once; the turn's end and the next message add nothing", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "add a line" });
    const said = t.write(path.join(t.repo, "code.txt"), "v2\n");
    assert.match(said, new RegExp(`^code\\.txt was changed and no task is open in this session\\. If any of the work asked for is left for a later turn, it needs a task: open it with the skill continuous-delivery:task, or first create ${escape(shown(t.repo))}/\\.delivery/<name>/active\\.md in the form the rules give\\. Work all done in this turn needs none\\.$`));
    assert.equal(t.write(path.join(t.repo, "other.txt"), "x\n"), "");
    assert.equal(t.run("Stop"), "");
    assert.equal(t.next(), "");
  } finally {
    t.cleanup();
  }
});

test("writes that git ignores, outside the project, under .delivery, or after leaving a task with none get no reminder", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.repo, ".gitignore"), "*.log\n");
    t.run("SessionStart");
    assert.equal(t.write(path.join(t.repo, "run.log"), "x\n"), "");
    assert.equal(t.write(path.join(t.base, "elsewhere.txt"), "x\n"), "");
    assert.equal(t.write(path.join(t.repo, ".delivery", "new", "notes.md"), "x\n"), "");
    t.open("alpha");
    t.open("none");
    assert.equal(t.write(path.join(t.repo, "code.txt"), "v2\n"), "");
    t.run("Stop");
    assert.match(t.write(path.join(t.repo, "code.txt"), "v3\n"), /^code\.txt was changed and no task is open/);
  } finally {
    t.cleanup();
  }
});

test("writes made at once by a session with no task give one reminder", async () => {
  for (let i = 0; i < 5; i += 1) {
    const t = setup();
    try {
      t.run("SessionStart");
      const outs = await Promise.all(
        ["a", "b", "c"].map((f) => {
          fs.writeFileSync(path.join(t.repo, `${f}.txt`), "x\n");
          return t.runAsync("PostToolUse", { tool_name: "Write", tool_input: { file_path: path.join(t.repo, `${f}.txt`), content: "x\n" }, tool_response: {} });
        }),
      );
      assert.equal(outs.map(t.remind).filter(Boolean).length, 1, JSON.stringify(outs));
    } finally {
      t.cleanup();
    }
  }
});

test("a shell change reminded with the next message goes to a task created then, never to a task that existed before", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "bump the version, that is all" });
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    t.run("Stop");
    assert.match(t.next(), /^The previous turn changed code\.txt and no task is open/);
    t.open("alpha");
    t.run("Stop");
    assert.doesNotMatch(t.journal("alpha"), /bump the version/);
  } finally {
    t.cleanup();
  }
});

test("NotebookEdit of a task's file binds a session with no task", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    const out = t.run("PostToolUse", { tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(t.dir("alpha"), "probe.ipynb"), new_source: "x" }, tool_response: {} });
    assert.match(t.remind(out), /^This session's task: alpha /);
  } finally {
    t.cleanup();
  }
});

test("a state file written over the limit is noted at once and once per turn; a shell write is noted with the next message at its size then", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.run("UserPromptSubmit", { prompt: "log it" });
    const body = (n) => `# alpha\nDone when: x\n## Now\n${"z".repeat(n)}\n## Next\n## Files\n`;
    assert.match(t.write(path.join(t.dir("alpha"), "active.md"), body(5000)), /^.*\/\.delivery\/alpha\/active\.md has 50\d\d characters, over 4000: keep only what holds now/);
    assert.equal(t.write(path.join(t.dir("alpha"), "active.md"), body(4900)), "");
    assert.equal(t.run("Stop"), "");
    assert.equal(t.next(), "");
    t.run("Stop");
    assert.match(t.turn(() => fs.writeFileSync(path.join(t.dir("alpha"), "active.md"), body(5100))), /active\.md has 51\d\d characters/);
    t.run("UserPromptSubmit", { prompt: "log more" });
    fs.writeFileSync(path.join(t.dir("alpha"), "active.md"), body(5300));
    t.run("Stop");
    fs.writeFileSync(path.join(t.dir("alpha"), "active.md"), body(10));
    assert.equal(t.next(), "");
  } finally {
    t.cleanup();
  }
});

test("task-rules' said.mjs prints the task's messages, the errors a compaction summary records and those that recur across sessions, and folds each run of tool calls into one steps line, in order", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "continuous-delivery-said-"));
  try {
    const dir = path.join(home, ".claude", "projects", "p");
    const task = path.join(home, "r", ".delivery", "alpha");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "projects", ".DS_Store"), "");
    const line = (time, type, content, extra = {}) =>
      JSON.stringify({ type, timestamp: `2026-01-01T00:00:${String(time).padStart(2, "0")}Z`, sessionId: "abcdef12", cwd: task, message: { content }, ...extra });
    const use = (id, name, input = {}) => ({ type: "tool_use", id, name, input });
    const review = (id) => use(id, "Agent", { description: "Independent review" });
    const failed = (id, text) => [{ type: "tool_result", tool_use_id: id, is_error: true, content: text }];
    fs.writeFileSync(path.join(dir, "s.jsonl"), [
      line(1, "user", "review the plan", { uuid: "u1" }),
      line(2, "assistant", [review("a")]),
      line(3, "user", [{ type: "tool_result", content: "done" }]),
      line(4, "assistant", [use("b", "Edit")]),
      line(5, "assistant", [use("c", "Edit")]),
      line(5, "user", failed("c", "Exit code 2\nFileNotFoundError: [Errno 2] No such file: '/tmp/a/1.png'")),
      line(6, "assistant", [use("h", "Bash")]),
      line(6, "user", failed("h", "Exit code 1\n7")),
      line(6, "assistant", [review("d")]),
      line(7, "assistant", [{ type: "text", text: "Two  findings" }]),
      line(8, "user", "fix them", { isMeta: true }),
      line(8, "user", [{ type: "text", text: "[Request interrupted by user for tool use]" }]),
      "null",
      JSON.stringify({ type: "attachment", timestamp: "2026-01-01T00:00:10Z", sessionId: "abcdef12", cwd: task, attachment: { type: "queued_command", prompt: "and the icons" } }),
      line(11, "user", [{ type: "tool_result", content: "answered" }], { toolUseResult: { answers: { "Which icons?": "From master" } } }),
      line(12, "user", "1. Request:\n   review\n\n4. Errors and fixes:\n   - The build failed: 5. was missing\n   - Fixed\n\n5. Problem Solving:\n   none", { isCompactSummary: true }),
      line(12, "user", `4. **Errors and Fixes**:\n   - Problem Solving took two tries\n${"\n".repeat(50_000)}\n## 5. Checks run\n   none`, { isCompactSummary: true }),
      line(12, "user", "a summary", { isCompactSummary: true }),
      line(12, "user", "<!-- reply 1 --> shorter"),
      line(12, "user", "<system-reminder>not the user's</system-reminder>"),
      line(13, "assistant", [{ type: "tool_use", id: "n" }, use("i", "Skill", { skill: "crit", args: "plan.md" }), use("j", "Workflow", { name: "audit" })]),
      line(14, "user", failed("i", "The user doesn't want to proceed with this tool use")),
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "t.jsonl"), line(1, "user", "review the plan", { uuid: "u1", sessionId: "copy00" }));
    fs.writeFileSync(path.join(dir, "fork.jsonl"), [
      line(2, "assistant", [review("a")]),
      line(5, "assistant", [use("e", "Edit")], { sessionId: "zzzzzz99" }),
      line(6, "user", failed("e", "Exit code 1\nFileNotFoundError: [Errno 2] No such file: '/tmp/b/22.png'"), { sessionId: "zzzzzz99" }),
      line(8, "user", "<bash-input>git push origin main</bash-input><bash-stdout>done</bash-stdout>", { sessionId: "zzzzzz99" }),
      line(9, "user", "<command-message>crit</command-message>\n<command-name>/crit</command-name>\n<command-args>plan.md</command-args>", { sessionId: "zzzzzz99" }),
      line(9, "user", "<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>high</command-args>", { sessionId: "zzzzzz99" }),
      line(9, "assistant", [use("g", "Bash")], { sessionId: "zzzzzz99" }),
      line(9, "user", failed("g", "Exit code 1\n42"), { sessionId: "zzzzzz99" }),
      line(14, "assistant", [use("k", "Skill", { skill: "crit" })], { sessionId: "zzzzzz99" }),
      line(15, "user", failed("k", "The user doesn't want to proceed with this tool use"), { sessionId: "zzzzzz99" }),
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "other.jsonl"), line(1, "user", "unrelated").replace("alpha", "beta"));
    const said = fileURLToPath(new URL("./skills/task-rules/said.mjs", import.meta.url));
    const out = execFileSync("node", [said, task], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "" }, encoding: "utf8" });
    assert.equal(out, [
      "2026-01-01T00:00:01Z abcdef user: review the plan",
      "2026-01-01T00:00:02Z abcdef steps: Agent: Independent review, Edit×2, Bash, Agent: Independent review",
      `2026-01-01T00:00:05Z abcdef errors: 2× in abcdef zzzzzz: Edit: FileNotFoundError: [Errno 2] No such file: '/tmp/a/1.png' (${path.join(dir, "s.jsonl")})`,
      "2026-01-01T00:00:05Z zzzzzz steps: Edit",
      "2026-01-01T00:00:07Z abcdef assistant: Two findings",
      "2026-01-01T00:00:08Z abcdef user: (interrupted)",
      "2026-01-01T00:00:08Z zzzzzz user: ! git push origin main",
      "2026-01-01T00:00:09Z zzzzzz steps: Bash, Skill: crit",
      "2026-01-01T00:00:09Z zzzzzz user: /crit plan.md",
      "2026-01-01T00:00:09Z zzzzzz user: /effort high",
      "2026-01-01T00:00:10Z abcdef user: and the icons",
      "2026-01-01T00:00:11Z abcdef user: From master (answer to: Which icons?)",
      "2026-01-01T00:00:12Z abcdef summary: (no errors section)",
      "2026-01-01T00:00:12Z abcdef summary: Errors and Fixes**: - Problem Solving took two tries",
      "2026-01-01T00:00:12Z abcdef summary: Errors and fixes: - The build failed: 5. was missing - Fixed",
      "2026-01-01T00:00:12Z abcdef user: <!-- reply 1 --> shorter",
      "2026-01-01T00:00:13Z abcdef steps: Skill: crit plan.md, Workflow: audit",
      "read: 8 messages of the user, 2 sessions",
      "",
    ].join("\n"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/** A `git` put first in PATH: `script` runs before the real one, which it can replace by exiting */
function wrappedGit(base, script) {
  const bin = path.join(base, "bin");
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n${script}\nexec "${git}" "$@"\n`, { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}
const posix = { skip: process.platform === "win32" };

test("on a branch without the task the journal stays out of git and the session pauses the task until it is back", () => {
  const t = setup();
  try {
    const status = () => execFileSync("git", ["-C", t.repo, "status", "--porcelain", "-uall"], { encoding: "utf8" });
    t.g("branch", "other");
    t.task("alpha");
    t.run("SessionStart");
    const told = t.turn(
      () => {
        t.open("alpha");
        t.g("add", "-A");
        t.g("commit", "-q", "-m", "task");
        t.g("checkout", "-q", "other");
      },
      {},
      t.repo,
      "s1",
      "switch the branch",
    );
    assert.match(told, /^alpha, this session's task, has no active\.md here now/);
    assert.match(t.journal("alpha"), /switch the branch/);
    assert.equal(status(), "");
    assert.equal(t.next(), "");
    assert.match(t.write(path.join(t.repo, "code.txt"), "v2\n"), /^code\.txt was changed and no task is open/);
    t.run("Stop");
    assert.doesNotMatch(t.journal("alpha"), /next message/);
    t.g("checkout", "-q", "--", "code.txt");
    t.g("checkout", "-q", "-");
    assert.match(t.next(), /^This session's task is alpha again\.$/);
    t.turn(() => {}, {}, t.repo, "s1", "back again");
    assert.match(t.journal("alpha"), /back again/);
  } finally {
    t.cleanup();
  }
});

test("a task whose files git removed is named once and gets no more entries", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.g("rm", "-rq", ".delivery/alpha");
    assert.match(t.next(), /^alpha, this session's task, has no active\.md here now.* `ls` /);
    t.turn(() => {}, {}, t.repo, "s1", "unrelated work");
    assert.doesNotMatch(t.journal("alpha"), /unrelated work/);
  } finally {
    t.cleanup();
  }
});

test("a session follows its task's folder when it is renamed, within a turn or between turns", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => fs.renameSync(t.dir("alpha"), t.dir("beta")), {}, t.repo, "s1", "rename it");
    assert.equal(t.bound(), "beta");
    assert.match(t.journal("beta"), /rename it/);
    fs.renameSync(t.dir("beta"), t.dir("gamma"));
    assert.match(t.next(), /^beta, this session's task, is now gamma\.$/);
    assert.equal(t.bound(), "gamma");
    fs.renameSync(t.dir("gamma"), t.dir("Gamma"));
    assert.match(t.next(), /^gamma, this session's task, is now Gamma\.$/);
  } finally {
    t.cleanup();
  }
});

test("in a submodule the tasks live in its working copy", () => {
  const t = setup();
  try {
    const top = path.join(t.base, "super");
    const g = (...a) => execFileSync("git", ["-C", top, "-c", "protocol.file.allow=always", ...a], { stdio: "ignore" });
    fs.mkdirSync(top);
    g("init", "-q");
    g("submodule", "add", "-q", t.repo, "lib");
    const lib = path.join(top, "lib");
    const out = execFileSync("node", [SCRIPT, "SessionStart"], {
      input: JSON.stringify({ session_id: "s1", cwd: lib }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: lib, CLAUDE_PLUGIN_DATA: t.data },
      encoding: "utf8",
    });
    assert.match(out, new RegExp(`^Open tasks live in \`${escape(shown(lib))}/\\.delivery/\``));
  } finally {
    t.cleanup();
  }
});

test("a project folder that only holds a bare repository and its worktrees can be edited in", () => {
  const t = setup();
  try {
    const project = path.join(t.base, "project");
    execFileSync("git", ["clone", "-q", "--bare", t.repo, path.join(project, ".bare")], { stdio: "ignore" });
    fs.writeFileSync(path.join(project, ".git"), "gitdir: ./.bare\n");
    const run = (event, extra = {}) =>
      execFileSync("node", [SCRIPT, event], {
        input: JSON.stringify({ session_id: "s1", cwd: project, ...extra }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_DATA: t.data },
      });
    run("SessionStart");
    run("PostToolUse", { tool_name: "Write", tool_input: { file_path: path.join(project, "notes.txt") } });
  } finally {
    t.cleanup();
  }
});

test("many changed files are hashed in several calls, and a file over 1 GB is left out", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    const trace = path.join(t.base, "trace");
    t.turn(() => {
      for (let i = 0; i <= 1000; i += 1) fs.writeFileSync(path.join(t.repo, `f${i}`), "");
      const image = path.join(t.repo, "0.img");
      // On Windows the file would take its whole size on the disk
      if (process.platform !== "win32") {
        fs.writeFileSync(image, "");
        fs.truncateSync(image, 50 * 1024 ** 3);
      }
      execFileSync("node", [SCRIPT, "Stop"], { input: JSON.stringify({ session_id: "s1", cwd: t.repo }), env: { ...process.env, CLAUDE_PROJECT_DIR: t.repo, CLAUDE_PLUGIN_DATA: t.data, GIT_TRACE: trace } });
    });
    assert.equal(fs.readFileSync(trace, "utf8").match(/built-in: git update-index --add/g).length, 2);
    assert.equal(t.turns("alpha").at(-1), "f0, f1, f10, f100, f1000 and 996 more");
  } finally {
    t.cleanup();
  }
});

test("a git that does not answer costs a hook seconds and the turn's list of files, not the user's message", posix, () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    const env = { ...process.env, CLAUDE_PROJECT_DIR: t.repo, CLAUDE_PLUGIN_DATA: t.data, PATH: wrappedGit(t.base, 'case "$*" in *" status "*) exec sleep 30;; esac') };
    const run = (event, extra = {}) => {
      const from = Date.now();
      execFileSync("node", [SCRIPT, event], { input: JSON.stringify({ session_id: "s1", cwd: t.repo, ...extra }), env });
      assert.ok(Date.now() - from < 8000, `${event} took ${Date.now() - from} ms`);
    };
    run("UserPromptSubmit", { prompt: "keep this" });
    run("Stop");
    assert.match(t.journal("alpha"), /keep this/);
  } finally {
    t.cleanup();
  }
});

test("a git older than the plugin needs does not make a hook fail", posix, () => {
  const t = setup();
  try {
    const PATH = wrappedGit(t.base, 'case "$*" in *--path-format=absolute*) echo "--path-format=absolute"; echo .git; exit 0;; esac');
    const env = { ...process.env, CLAUDE_PROJECT_DIR: t.repo, CLAUDE_PLUGIN_DATA: t.data, PATH };
    assert.match(execFileSync("node", [SCRIPT, "SessionStart"], { input: JSON.stringify({ session_id: "s1", cwd: t.repo }), env, encoding: "utf8" }), /^Open tasks live in /);
  } finally {
    t.cleanup();
  }
});

test("a folder replaced by a symlink and a file that cannot be read leave the other changes seen", posix, () => {
  const t = setup();
  try {
    fs.mkdirSync(path.join(t.repo, "a"));
    fs.writeFileSync(path.join(t.repo, "a", "x"), "x\n");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "a");
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => {
      fs.renameSync(path.join(t.repo, "a"), path.join(t.repo, "b"));
      fs.symlinkSync("b", path.join(t.repo, "a"));
    });
    fs.writeFileSync(path.join(t.repo, "locked"), "x\n", { mode: 0o000 });
    t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    const [first, second] = t.turns("alpha").slice(-2);
    assert.equal(first, "a, a/x, b/x");
    assert.match(second, /code\.txt/);
  } finally {
    t.cleanup();
  }
});

test("in a partial clone the hooks fetch nothing", () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.repo, "crlf.txt"), "one\n");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "crlf");
    t.g("config", "uploadpack.allowFilter", "true");
    const clone = path.join(t.base, "clone");
    execFileSync("git", ["-c", "core.autocrlf=true", "clone", "-q", "--filter=blob:none", `file://${t.repo}`, clone], { stdio: "ignore" });
    execFileSync("git", ["-C", clone, "config", "core.autocrlf", "true"]);
    const trace = path.join(t.base, "trace");
    const run = (event, extra = {}) =>
      execFileSync("node", [SCRIPT, event], {
        input: JSON.stringify({ session_id: "s1", cwd: clone, ...extra }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: clone, CLAUDE_PLUGIN_DATA: t.data, GIT_TRACE: trace },
      });
    run("SessionStart");
    for (const text of ["two\r\n", "three\r\n"]) {
      run("UserPromptSubmit", { prompt: "go on" });
      fs.writeFileSync(path.join(clone, "crlf.txt"), text);
      run("Stop");
    }
    assert.doesNotMatch(fs.readFileSync(trace, "utf8"), /fetch/);
  } finally {
    t.cleanup();
  }
});

test("data of sessions untouched for 30 days is deleted when a session starts", () => {
  const t = setup();
  try {
    t.run("SessionStart", {}, t.repo, "old");
    t.run("SessionStart", {}, t.repo, "recent");
    const file = (session) => path.join(t.data, "sessions", `${session}.json`);
    const ago = (days) => new Date(Date.now() - days * 24 * 3600 * 1000);
    fs.utimesSync(file("old"), ago(31), ago(31));
    fs.utimesSync(file("recent"), ago(29), ago(29));
    t.run("SessionStart");
    assert.deepEqual([fs.existsSync(file("old")), fs.existsSync(file("recent"))], [false, true]);
  } finally {
    t.cleanup();
  }
});

test("the commands the rules give find links to a task, with a space in the paths and no memory or rules yet", posix, () => {
  const t = setup();
  try {
    const project = path.join(t.base, "my project");
    const config = path.join(t.base, "my config");
    fs.mkdirSync(path.join(project, ".delivery", "beta"), { recursive: true });
    fs.mkdirSync(path.join(config, "projects", "p"), { recursive: true });
    fs.writeFileSync(path.join(project, ".delivery", "beta", "run.sh"), "sh ../alpha/count.sh\n");
    fs.writeFileSync(path.join(config, "projects", "p", "memory.md"), "see .delivery/alpha/notes.md\n");
    fs.writeFileSync(path.join(config, "projects", "p", "s.jsonl"), "said alpha/notes.md\n");
    fs.writeFileSync(path.join(config, "CLAUDE.md"), "see .delivery/alpha/plan.md\n");
    const rules = execFileSync("node", [SCRIPT, "SessionStart"], {
      input: JSON.stringify({ session_id: "s1", cwd: project }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_DATA: t.data, CLAUDE_CONFIG_DIR: config },
      encoding: "utf8",
    });
    const command = [...rules.matchAll(/`(grep -rnF [^`]+)`/g)].map((m) => m[1].replace(/\n\s*/g, " ").replaceAll("<name>", "alpha")).join("; ");
    assert.doesNotMatch(command, /[$~{]/);
    const find = (shell) => {
      try {
        return execFileSync(shell, ["-c", `${command}; true`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      } catch (e) {
        if (e.code === "ENOENT") return null;
        throw e;
      }
    };
    for (const out of [find("bash"), find("zsh")].filter((o) => o !== null)) {
      assert.match(out, /beta\/run\.sh:1:/);
      assert.match(out, /memory\.md:1:/);
      assert.doesNotMatch(out, /jsonl/);
      assert.match(out, /CLAUDE\.md:1:/);
    }
  } finally {
    t.cleanup();
  }
});

test("said.mjs takes the sessions the journal names and the project's earlier ones; by name, only the project's and its worktrees'", () => {
  const t = setup();
  try {
    const config = path.join(t.base, "config");
    const dir = path.join(config, "projects", "p");
    const repo = fs.realpathSync.native(t.repo);
    const tree = `${repo}-tree`;
    t.g("worktree", "add", "-q", "-b", "feat/cap", tree);
    t.task("cap");
    fs.mkdirSync(dir, { recursive: true });
    const session = (id, fields) =>
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:01Z", sessionId: id, message: { content: id }, ...fields }));
    session("aaaaaa-journal", { cwd: repo });
    session("bbbbbb-folder", { cwd: path.join(repo, ".delivery", "cap") });
    session("cccccc-worktree", { cwd: tree, gitBranch: "feat/cap" });
    session("dddddd-longer", { cwd: path.join(repo, "secret-capital") });
    session("eeeeee-suffix", { cwd: repo, gitBranch: "cap-old" });
    session("ffffff-project", { cwd: "/other/cap" });
    session("gggggg-sibling", { cwd: `${repo}-old/cap` });
    const script = fileURLToPath(new URL("./skills/task-rules/said.mjs", import.meta.url));
    const saidIn = (root, ...args) =>
      execFileSync("node", [script, path.join(root, ".delivery", "cap"), ...args], { env: { ...process.env, CLAUDE_CONFIG_DIR: config }, encoding: "utf8" })
        .trim()
        .split("\n")
        .map((l) => l.split("user: ")[1] ?? l);
    const said = (...args) => saidIn(repo, ...args);
    assert.deepEqual(said(), ["bbbbbb-folder", "cccccc-worktree", "read: 2 messages of the user, 2 sessions"]);
    fs.writeFileSync(path.join(t.dir("cap"), "journal.md"), "## 2026-01-01T00:00:01Z prompt aaaaaa\nsee ## 2026 prompt ffffff\n\n");
    assert.deepEqual(said(), ["aaaaaa-journal", "read: 1 messages of the user, 1 sessions"]);
    fs.appendFileSync(path.join(t.dir("cap"), "journal.md"), "## 2026-01-01T00:00:01Z prompt f\nx\n\n");
    assert.deepEqual(said(), ["aaaaaa-journal", "read: 1 messages of the user, 1 sessions"]);
    assert.deepEqual(said("cap"), ["bbbbbb-folder", "cccccc-worktree", "read: 2 messages of the user, 2 sessions"]);
    assert.deepEqual(said("cap-old"), ["eeeeee-suffix", "read: 1 messages of the user, 1 sessions"]);
    fs.writeFileSync(path.join(t.dir("cap"), "journal.md"), "## 2026-01-01T00:00:03Z turn 999999\nx\n\n## 2026-01-01T00:00:02Z prompt aaaaaa\nx\n\n");
    session("iiiiii-later", { cwd: path.join(repo, ".delivery", "cap"), timestamp: "2026-01-01T00:00:02Z" });
    for (const args of [[], ["--all"], [""]])
      assert.deepEqual(said(...args), ["aaaaaa-journal", "bbbbbb-folder", "cccccc-worktree", "read: 3 messages of the user, 3 sessions; no transcript of 999999"]);

    const moved = (content, fields) => JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:01Z", sessionId: "jjjjjj", message: { content }, ...fields });
    fs.writeFileSync(path.join(dir, "jjjjjj.jsonl"), [
      moved("another project", { cwd: "/other", gitBranch: "main" }),
      moved("a removed worktree", { cwd: `${repo}.old`, gitBranch: "moved" }),
      moved("the project", { cwd: repo, gitBranch: "main" }),
    ].join("\n"));
    assert.deepEqual(said("moved"), ["a removed worktree", "the project", "read: 2 messages of the user, 1 sessions"]);
    fs.mkdirSync(path.join(repo, "inner", ".delivery", "cap"), { recursive: true });
    assert.deepEqual(saidIn(path.join(repo, "inner")), ["read: 0 messages of the user, 0 sessions"]);

    const long = (content, i) => JSON.stringify({ type: i ? "assistant" : "user", timestamp: `2026-01-01T00:01:${10 + i}Z`, sessionId: "hhhhhh", cwd: path.join(repo, "big"), message: { content } });
    const use = (name) => [{ type: "tool_use", id: name, name, input: {} }];
    fs.writeFileSync(path.join(dir, "hhhhhh.jsonl"), ["go", use("Edit"), "x".repeat(1500), use("Agent"), ...Array(20).fill("y".repeat(1500))].map(long).join("\n"));
    assert.deepEqual(said("big"), ["go", "2026-01-01T00:01:13Z hhhhhh steps: Agent", "read: 1 messages of the user, 1 sessions; replies left out, --all prints them"]);
    const all = said("big", "--all");
    assert.equal(all.length, 25);
    assert.equal(all.at(-1), "read: 1 messages of the user, 1 sessions");
  } finally {
    t.cleanup();
  }
});

test("a task folder that links elsewhere is no task, and a link put there later is neither read nor written", posix, () => {
  const t = setup();
  try {
    const outside = path.join(t.base, "outside");
    fs.writeFileSync(outside, "secret\n");
    for (const file of ["active.md", "decisions.md", "journal.md", ".gitignore"]) {
      t.task("alpha");
      fs.rmSync(path.join(t.dir("alpha"), file), { force: true });
      fs.symlinkSync(outside, path.join(t.dir("alpha"), file));
      assert.match(t.run("SessionStart"), /No open tasks\./, file);
      assert.match(t.open("alpha"), /has no open task alpha/, file);
      fs.rmSync(t.dir("alpha"), { recursive: true });
    }
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.run("UserPromptSubmit", { prompt: "go" });
    fs.rmSync(path.join(t.dir("alpha"), "journal.md"));
    fs.symlinkSync(outside, path.join(t.dir("alpha"), "journal.md"));
    t.run("Stop");
    assert.equal(fs.readFileSync(outside, "utf8"), "secret\n");
  } finally {
    t.cleanup();
  }
});

test("a folder whose name a shell would expand or that spans lines is no task, and a changed file's name stays on one line", posix, () => {
  const t = setup();
  try {
    for (const name of ["$(touch x)", "a\nb", "`x`", 'a"b']) t.task(name);
    assert.match(t.run("SessionStart"), /No open tasks\./);
    t.task("alpha");
    t.bind("alpha");
    t.turn(() => fs.writeFileSync(path.join(t.repo, "x\n## forged"), ""));
    assert.equal(t.turns("alpha").at(-1), "x ## forged");
  } finally {
    t.cleanup();
  }
});

test("a journal git would commit gets no entries, and the next message says so once", () => {
  const t = setup();
  try {
    t.task("alpha");
    fs.writeFileSync(path.join(t.dir("alpha"), "journal.md"), "old\n");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.task("beta");
    fs.writeFileSync(path.join(t.dir("beta"), ".gitignore"), "journal.md\n.gitignore\n!journal.md\n");
    t.run("SessionStart");
    assert.match(t.bind("alpha"), /^Git would commit .*\/alpha\/journal\.md/);
    assert.equal(t.next(), "");
    assert.equal(t.journal("alpha"), "old\n");
    assert.match(t.bind("beta", "s2"), /^Git would commit .*\/beta\/journal\.md/);
    assert.equal(fs.existsSync(path.join(t.dir("beta"), "journal.md")), false);
  } finally {
    t.cleanup();
  }
});

test("what the user typed is readable by the user alone", posix, () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    const mode = (file) => fs.statSync(file).mode & 0o777;
    assert.equal(mode(path.join(t.dir("alpha"), "journal.md")), 0o600);
    assert.equal(mode(path.join(t.data, "sessions")), 0o700);
  } finally {
    t.cleanup();
  }
});

test("the first task of a project is opened with the sources of the turn's messages and answers", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "two parts, at most two findings each" });
    t.task("alpha");
    assert.match(t.open("alpha"), /\nSources of the user's words in this turn: `prompt \S+Z`\.\n=== active\.md ===/);
  } finally {
    t.cleanup();
  }
});

test("a git that fails to name the main worktree does not close the session's task", posix, () => {
  const t = setup();
  try {
    const wt = path.join(t.base, "wt");
    t.g("worktree", "add", "-q", wt, "-b", "side");
    t.task("alpha");
    const run = (event, extra = {}, env = {}) =>
      execFileSync("node", [SCRIPT, event], { input: JSON.stringify({ session_id: "s1", cwd: wt, ...extra }), env: { ...process.env, CLAUDE_PROJECT_DIR: wt, CLAUDE_PLUGIN_DATA: t.data, ...env } });
    run("SessionStart");
    run("PostToolUse", { tool_name: "Skill", tool_input: { skill: "continuous-delivery:task", args: "alpha" } });
    const failing = { PATH: wrappedGit(t.base, 'case "$*" in *"worktree list"*) exit 1;; esac') };
    run("UserPromptSubmit", { prompt: "keep this" }, failing);
    run("Stop", {}, failing);
    assert.equal(t.bound(), "alpha");
    assert.match(t.journal("alpha"), /keep this/);
  } finally {
    t.cleanup();
  }
});

test("a turn that closes its task and writes another one's files goes to the other", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.task("beta");
    t.run("SessionStart");
    t.bind("alpha");
    t.run("UserPromptSubmit", { prompt: "close alpha, go on with beta" });
    fs.rmSync(t.dir("alpha"), { recursive: true });
    assert.match(t.write(path.join(t.dir("beta"), "active.md"), "# beta\n"), /^This session's task: beta /);
    t.run("Stop");
    assert.match(t.journal("beta"), /close alpha, go on with beta/);
  } finally {
    t.cleanup();
  }
});

test("a merge conflict in a committed task file does not stop the changes being seen", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.g("checkout", "-q", "-b", "side");
    t.task("alpha", "side");
    t.g("commit", "-qam", "side");
    t.g("checkout", "-q", "-");
    t.task("alpha", "main");
    t.g("commit", "-qam", "main");
    assert.throws(() => t.g("merge", "side"));
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n"));
    assert.equal(t.turns("alpha").at(-1), "code.txt");
  } finally {
    t.cleanup();
  }
});

test("what changed before the first message is not the first turn's", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    fs.writeFileSync(path.join(t.repo, "code.txt"), "by the user\n");
    assert.equal(t.turn(() => {}), "");
  } finally {
    t.cleanup();
  }
});

test("a file git ignores since a later turn is no longer listed", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => fs.writeFileSync(path.join(t.repo, "built.js"), "1\n"));
    t.turn(() => fs.writeFileSync(path.join(t.repo, ".gitignore"), "built.js\n"));
    t.turn(() => {
      fs.writeFileSync(path.join(t.repo, "built.js"), "2\n");
      fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    });
    assert.deepEqual(t.turns("alpha"), ["built.js", ".gitignore", "code.txt"]);
  } finally {
    t.cleanup();
  }
});

test("a file git cannot hash hides no other change", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.g("config", "filter.absent.clean", "no-such-program");
    t.g("config", "filter.absent.required", "true");
    fs.writeFileSync(path.join(t.repo, ".gitattributes"), "*.bin filter=absent\n");
    t.run("SessionStart");
    t.bind("alpha");
    t.turn(() => {
      for (const file of ["a.txt", "b.bin", "c.txt"]) fs.writeFileSync(path.join(t.repo, file), "x\n");
    });
    assert.equal(t.turns("alpha").at(-1), "a.txt, c.txt");
  } finally {
    t.cleanup();
  }
});

test("a turn continued by another Stop hook goes to the task it then opens", () => {
  const t = setup();
  try {
    t.task("alpha");
    t.run("SessionStart");
    t.run("UserPromptSubmit", { prompt: "bump the version" });
    fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n");
    t.run("Stop");
    t.open("alpha");
    t.run("Stop");
    assert.match(t.journal("alpha"), /bump the version/);
  } finally {
    t.cleanup();
  }
});

test("a turn made while the task was paused does not go to it when it is back", () => {
  const t = setup();
  try {
    t.g("branch", "other");
    t.task("alpha");
    t.run("SessionStart");
    t.bind("alpha");
    t.g("add", "-A");
    t.g("commit", "-q", "-m", "task");
    t.g("checkout", "-q", "other");
    t.next();
    t.run("Stop");
    t.run("UserPromptSubmit", { prompt: "unrelated work" });
    fs.writeFileSync(path.join(t.repo, "new.txt"), "x\n");
    t.run("Stop");
    t.g("checkout", "-q", "-");
    assert.match(t.next(), /^This session's task is alpha again\.$/);
    t.run("Stop");
    assert.doesNotMatch(t.journal("alpha"), /unrelated work/);
  } finally {
    t.cleanup();
  }
});

test("a colon in the project's path does not hide the changes", posix, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "continuous-delivery-colon-"));
  try {
    const repo = path.join(base, "a:b");
    fs.mkdirSync(path.join(repo, ".delivery", "alpha"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".delivery", "alpha", "active.md"), "# alpha\n");
    const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { stdio: "ignore" });
    g("init", "-q");
    g("add", "-A");
    g("commit", "-q", "-m", "init");
    const run = (event, extra = {}) =>
      execFileSync("node", [SCRIPT, event], { input: JSON.stringify({ session_id: "s1", cwd: repo, ...extra }), env: { ...process.env, CLAUDE_PROJECT_DIR: repo, CLAUDE_PLUGIN_DATA: path.join(base, "data") } });
    run("SessionStart");
    run("UserPromptSubmit", { prompt: "go" });
    run("PostToolUse", { tool_name: "Skill", tool_input: { skill: "continuous-delivery:task", args: "alpha" } });
    fs.writeFileSync(path.join(repo, "code.txt"), "x\n");
    run("Stop");
    assert.match(fs.readFileSync(path.join(repo, ".delivery", "alpha", "journal.md"), "utf8"), /turn s1\ncode\.txt\n/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a lock git left behind on the plugin's index is removed", () => {
  const t = setup();
  try {
    t.run("SessionStart");
    const dir = path.join(t.data, "worktrees");
    const lock = path.join(dir, `${fs.readdirSync(dir).find((f) => f.endsWith(".idx"))}.lock`);
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(lock, old, old);
    assert.match(t.turn(() => fs.writeFileSync(path.join(t.repo, "code.txt"), "v2\n")), /^The previous turn changed code\.txt/);
  } finally {
    t.cleanup();
  }
});

test("hooks.json calls the script for every event and tool it handles", () => {
  const { hooks } = JSON.parse(fs.readFileSync(new URL("./hooks/hooks.json", import.meta.url), "utf8"));
  const source = fs.readFileSync(SCRIPT, "utf8");
  assert.deepEqual(Object.keys(hooks).sort(), [...new Set([...source.matchAll(/event === "(\w+)"/g)].map((m) => m[1]))].sort());
  for (const [event, [{ hooks: [hook] }]] of Object.entries(hooks)) assert.equal(hook.command, `node "\${CLAUDE_PLUGIN_ROOT}/continuous-delivery.mjs" ${event}`);
  assert.equal(hooks.PostToolUse[0].matcher, "AskUserQuestion|Skill|Edit|Write|NotebookEdit");
});
