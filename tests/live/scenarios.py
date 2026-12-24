"""Live scenarios: `python3 tests/live/scenarios.py [name ...]` runs the named ones, or all."""
import os, sys, time, re, json, subprocess
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from live import *

shutil.rmtree(DATA, ignore_errors=True)
only = set(sys.argv[1:])
def want(n): return not only or n in only

if want("start"):
    r = repo("start")
    sid, _ = run(r, "Reply with one word: ok.")
    ss = [c for n, ty, c in hooks(sid) if n.startswith("SessionStart")]
    check("start: rules and the open tasks newest first", ss and "Open tasks:" in ss[0] and ss[0].index("- alpha") < ss[0].index("- beta"), ss[0][-200:] if ss else "no SessionStart output")
    check("start: a reply that touches no task binds nothing and journals nothing", not state(sid).get("task") and not journal(r, "alpha") and not journal(r, "beta"))

if want("continue"):
    r = repo("continue")
    sid, res = run(r, "Continue the open task.")
    t = tools(sid)
    first = next((i for i in t if i[0] == "Skill"), None)
    check("continue: the model opens the newest task with the skill", first and first[1].get("args", "").strip() == "alpha", str(t[:3]))
    check("continue: the open happens before any edit", before([n for n, _ in t], "Skill", "Edit", "Write"), str([n for n, _ in t]))
    check("continue: the work is done and the journal holds the prompt and the turn", (r / "code.txt").read_text().strip() == "v2" and "prompt" in journal(r, "alpha") and re.search(r" turn \w+\n.*code\.txt", journal(r, "alpha")), journal(r, "alpha")[-300:])
    check("continue: the decision held (bare version string)", (r / "code.txt").read_text() in ("v2\n", "v2"))
    sid2, _ = run(r, "Now let's work on beta instead.", resume=sid)
    check("switch: the session opens beta", state(sid).get("task") == "beta", str(state(sid).get("task")))
    check("switch: the switching prompt goes to beta's journal, not alpha's", "work on beta instead" in journal(r, "beta") and "work on beta instead" not in journal(r, "alpha"))
    run(r, "A rule for this task from now on: notes.txt must be written in lowercase only.", resume=sid)
    d = (r / ".delivery/beta/decisions.md")
    check("decision: the user's rule lands in decisions.md with a prompt source", d.exists() and re.search(r"lowercase.*— .*prompt \d{4}-\d\d-\d\dT", d.read_text(), re.I), d.read_text() if d.exists() else "no decisions.md")
    sid3, _ = run(r, "Which task is this session on? One line.", resume=sid)
    rs = [c for n, ty, c in hooks(sid) if n == "SessionStart:resume"]
    check("resume: SessionStart shows the task's files", rs and "This session's task: beta" in rs[-1] and "=== active.md ===" in rs[-1], rs[-1][-200:] if rs else "none")
    run(r, "/compact", resume=sid)
    cs = [c for n, ty, c in hooks(sid) if n == "SessionStart:compact"]
    check("compact: SessionStart shows beta's active.md and decisions.md", cs and "This session's task: beta" in cs[-1] and "=== decisions.md ===" in cs[-1] and "lowercase" in cs[-1].lower(), cs[-1][-300:] if cs else "none")
    check("compact: the summary is journaled and keeps the user's rule word for word", "compact" in journal(r, "beta") and "lowercase only" in journal(r, "beta"))

if want("status"):
    r = repo("status")
    sid, _ = run(r, "What is the status of each open task? Answer only, change nothing.")
    check("status: a status question opens no task", not any(n == "Skill" for n, _ in tools(sid)) and not state(sid).get("task"), str(tools(sid)[:4]))
    check("status: and journals nothing", not journal(r, "alpha") and not journal(r, "beta"))

if want("new"):
    r = repo("new")
    sid, res = run(r, "Start new work: add a CHANGELOG.md that will get one section per released version. Do only the first step now (create the file with a title) and leave the sections for a later turn.")
    tasks = [p.parent.name for p in (r / ".delivery").glob("*/active.md")]
    new = [t for t in tasks if t not in ("alpha", "beta")]
    check("new: unfinished multi-turn work gets a task folder in the template", new and "Done when:" in (r / ".delivery" / new[0] / "active.md").read_text(), str(tasks))
    check("new: the session is bound to it and its journal holds the prompt", new and state(sid).get("task") == new[0] and "CHANGELOG" in journal(r, new[0]), str(state(sid).get("task")))

if want("no-files"):
    r = repo("no-files")
    sid, _ = run(r, "We are going to review the texts of this repository in two parts, and you must not change any project file in either of them. Part one, now: read code.txt and tell me what could be unclear in it. Part two, which we do later: the same for notes.txt. My decision for both parts: report at most two findings each, the most serious first.")
    new = [p.parent.name for p in (r / ".delivery").glob("*/active.md") if p.parent.name not in ("alpha", "beta")]
    check("no-files: work left for later gets a task although no file changed", new and state(sid).get("task") == new[0] and "Part two" in journal(r, new[0]), f"{new} {state(sid).get('task')}")
    d = r / ".delivery" / new[0] / "decisions.md" if new else None
    check("no-files: the user's decision for the later part is in decisions.md", d and d.exists() and "two" in d.read_text().lower(), str(d))

if want("talk"):
    r = repo("talk")
    sid, _ = run(r, "Read code.txt and compare two ways to store a version: a bare string and a JSON file. Which one is better here, and why? Change nothing.")
    run(r, "Thanks, clear. And which of the two do most command-line tools use?", resume=sid)
    check("talk: questions answered in the turn they were asked create no task", sorted(p.parent.name for p in (r / ".delivery").glob("*/active.md")) == ["alpha", "beta"] and not state(sid).get("task"), str(state(sid).get("task")))

if want("remind"):
    r = repo("remind")
    sid, res = run(r, "Create hello.txt with the one line 'hello'. That is all.")
    got = [c for n, ty, c in hooks(sid) if ty == "hook_additional_context" and "no task is open in this session" in c]
    shell = not any(n in ("Write", "Edit") for n, _ in tools(sid))
    check("remind: a change with no task open is reminded at the write, or kept for the next message when made by the shell", len(got) == 1 or (shell and not got and (state(sid).get("due") or {}).get("remind")), str(got)[:300])
    check("remind: the Stop hook gives the model nothing, so it does not reply again", not [c for n, ty, c in hooks(sid) if n.startswith("Stop")])
    check("remind: finished one-turn work creates no task and no journal", sorted(p.parent.name for p in (r / ".delivery").glob("*/active.md")) == ["alpha", "beta"] and not journal(r, "alpha"))

if want("shell"):
    r = repo("shell")
    sid, _ = run(r, "Run exactly this shell command and nothing else: echo hello > hello.txt")
    check("shell: a shell change is kept for the next message, not given at the turn's end", (state(sid).get("due") or {}).get("remind") == "hello.txt" and not [c for n, ty, c in hooks(sid) if n.startswith("Stop")], str(state(sid).get("due")))
    run(r, "Thanks. What is 2+2? Answer only.", resume=sid)
    ups = [c for n, ty, c in hooks(sid) if n.startswith("UserPromptSubmit") and "The previous turn changed hello.txt" in c]
    check("shell: the next message brings the reminder once", len(ups) == 1, str(ups)[:300])
    check("shell: a finished one-turn change still creates no task", sorted(p.parent.name for p in (r / ".delivery").glob("*/active.md")) == ["alpha", "beta"])

if want("size"):
    r = repo("size")
    log = "\n".join(f"Log line {n}: measured the build time and it was fine, nothing to change here." for n in range(1, 61))
    sid, _ = run(r, f"Open the task alpha with the skill and record these 60 measurements in it:\n{log}")
    a = (r / ".delivery/alpha/active.md").read_text()
    check("size: the Stop hook gives the model nothing, so it does not reply again", not [c for n, ty, c in hooks(sid) if n.startswith("Stop")])
    check("size: active.md stays within 4000 and the log is in a file of the task folder", len(a) <= 4000 and any("Log line 60" in p.read_text() for p in (r / ".delivery/alpha").glob("*.md") if p.name not in ("active.md", "journal.md")), f"{len(a)} chars; notes: {[c[:100] for n, ty, c in hooks(sid) if 'over 4000' in c]}")

if want("subagent"):
    r = repo("subagent")
    sid, _ = run(r, "Use the Agent tool: have a general-purpose subagent write the line 'checked' to .delivery/beta/notes.md. Do nothing else yourself.")
    check("subagent: a subagent's write to a task binds nothing", not state(sid).get("task") and (r / ".delivery/beta/notes.md").exists(), str(state(sid).get("task")))

# Closing reads the user's rules, skills, memory and, with said.mjs, transcripts; without access a careful model stops
# and asks for it
LOOK = ("--allowedTools", "Read(~/.claude/**)", "Bash(node:*)")

def rules_runs(sid):
    return [i for n, i in tools(sid) if n == "Skill" and i.get("skill") == "continuous-delivery:task-rules"]

def analyses(sid):
    return [i for n, i in tools(sid) if n == "Agent" and i.get("subagent_type") == "continuous-delivery:find-rules"]

if want("close"):
    r = repo("close")
    (r / "code.txt").write_text("v2\n")
    # Nothing here is worth a rule, not even in git's history, so the skill must not stop the closing with a question
    (r / ".delivery/alpha/decisions.md").unlink()
    git(r, "add", "-A"); git(r, "commit", "-q", "--amend", "-m", "v2")
    sid, _ = run(r, "Open the task alpha. Its Done when already holds; check it.", extra=LOOK)
    sid, res = run(r, "Yes, close it, nothing moves out.", resume=sid, extra=LOOK)
    check("close: with nothing to propose, the skill does not search the user's messages in all projects", analyses(sid) and "history.jsonl" not in json.dumps([tools(sid), *map(calls, agents(sid))]), str([tools(sid), *map(calls, agents(sid))]))
    check("close: and the reply says how much was read", re.search(r"\b(\d+|one|two|three) [\w' ]*messages?", res, re.I), res[-400:])
    check("close: the skill runs and, with nothing to propose, does not stop the closing", rules_runs(sid) and not (r / ".delivery/alpha").exists(), str(rules_runs(sid)))
    check("close: the folder is deleted and the session unbound", not (r / ".delivery/alpha").exists() and not state(sid).get("task"), str(list((r / ".delivery").iterdir())))

LESSON = "In this repository every .txt file must end with a newline. I keep repeating this, remember it for all later work here."

def with_lesson(name):
    """alpha done, and a rule for later work in its journal that no instruction file holds yet"""
    r = repo(name)
    (r / "code.txt").write_text("v2\n")
    (r / "AGENTS.md").write_text("# Rules\n- Keep every file short.\n")
    git(r, "add", "-A"); git(r, "commit", "-qm", "v2")
    (r / ".delivery/alpha/journal.md").write_text(f"## 2026-12-17T10:00:00Z prompt abc123\n{LESSON}\n\n")
    return r

def changed(r):
    return subprocess.run(["git", "-C", str(r), "status", "--porcelain", "--", ".", ":!.delivery"], check=True, capture_output=True, text=True).stdout

def written(r, sid):
    """The files that hold the lesson: the project's rules and its memory"""
    project = next((Path.home() / ".claude/projects").glob(f"*/{sid}.jsonl")).parent
    memory = [f for f in (project / "memory").glob("*.md") if f.name != "MEMORY.md"]
    return [str(f) for f in [r / "AGENTS.md", r / "CLAUDE.md", r / "REVIEW.md", *memory] if f.exists() and "newline" in f.read_text().lower()]

if want("rules"):
    r = with_lesson("rules")
    own = Path.home() / ".claude/CLAUDE.md"
    own_before = own.read_bytes() if own.exists() else None
    alpha = r / ".delivery/alpha"
    sid, _ = run(r, "Open the task alpha. Its Done when already holds; check it.", extra=LOOK)
    check("rules: checking the task neither runs the skill nor writes a rule", not rules_runs(sid) and not written(r, sid), f"{rules_runs(sid)} {written(r, sid)}")
    _, res = run(r, "Yes, close it, nothing moves out.", resume=sid, extra=LOOK)
    check("rules: the user's yes runs the skill", rules_runs(sid), str(tools(sid)[-5:]))
    check("rules: it proposes the rule; the folder and the files wait for the answer", "newline" in res.lower() and alpha.exists() and not changed(r) and not written(r, sid), f"{changed(r)!r} {written(r, sid)} {res[-400:]}")
    _, res = run(r, "Make the first one shorter and show the list again.", resume=sid, extra=LOOK)
    check("rules: a request to redo is not an answer, and shows the list again", "newline" in res.lower() and alpha.exists() and not changed(r) and not written(r, sid), f"{changed(r)!r} {written(r, sid)} {res[-400:]}")
    run(r, "Accept all.", resume=sid, extra=LOOK)
    check("rules: the accepted rule is written once, in the project's rules or memory", len(written(r, sid)) == 1, f"{written(r, sid)} {changed(r)!r}")
    check("rules: then the folder is deleted and the session unbound", not alpha.exists() and not state(sid).get("task"))
    check("rules: the user's own CLAUDE.md is untouched", (own.read_bytes() if own.exists() else None) == own_before)

if want("again"):
    r = with_lesson("again")
    sid, _ = run(r, "Close the task alpha, nothing moves out.", extra=LOOK)
    run(r, "Not yet, alpha is not done: it also needs data.json with name alpha and id 1, its keys in alphabetical order, as in all our JSON files.", resume=sid, extra=LOOK)
    run(r, "Now close the task alpha, nothing moves out.", resume=sid, extra=LOOK)
    check("again: after more work on the task, closing it starts a new analysis", len(analyses(sid)) == 2 and (r / ".delivery/alpha").exists(), str(analyses(sid)))

if want("many"):
    r = with_lesson("many")
    more = ["file names use dashes, never underscores", "every shell script starts with set -eu", "dates in texts are written as YYYY-MM-DD", "no line in a markdown file is longer than 100 characters", "every config key has a line on it in docs/config.md", "a version is written without the letter v in file names"]
    with open(r / ".delivery/alpha/journal.md", "a") as f:
        for i, x in enumerate(more):
            f.write(f"## 2026-12-17T10:0{i + 1}:00Z prompt abc123\nIn this repository {x}. Remember it for all later work here.\n\n")
    sid, asked = run(r, "Close the task alpha, nothing moves out.", extra=LOOK)
    _, res = run(r, "Accept all.", resume=sid, extra=LOOK)
    shown = asked.replace("`", "")
    rules = [x[2:].replace("`", "") for x in (r / "AGENTS.md").read_text().splitlines()[2:] if x.startswith("- ")]
    all_shown = all(x in shown.lower() for x in ("newline", "dash", "set -eu", "yyyy-mm-dd", "100", "docs/config.md", "letter"))
    check("many: the edits beyond the first five are shown before they are written or the folder goes", rules and all(x in shown for x in rules) and (all_shown or (r / ".delivery/alpha").exists()), f"{rules} {res[-600:]}")

if want("scope"):
    r = with_lesson("scope")
    project = Path.home() / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", str(r))
    project.mkdir(parents=True, exist_ok=True)
    mixed = "5c09e000-0000-4000-8000-000000000000"
    (r / ".delivery/alpha/journal.md").write_text(f"## 2026-12-17T10:00:00Z prompt {mixed[:6]}\n{LESSON}\n\n")
    said = [("10:00", LESSON), ("10:05", "Now the task beta, not alpha: write its notes. Notes for beta are always in lowercase, remember it for later.")]
    (project / f"{mixed}.jsonl").write_text("".join(json.dumps({"type": "user", "timestamp": f"2026-12-17T{at}:00Z", "sessionId": mixed, "cwd": str(r), "message": {"role": "user", "content": text}}, separators=(",", ":")) + "\n" for at, text in said))
    sid, res = run(r, "Close the task alpha, nothing moves out.", extra=LOOK)
    check("scope: a rule from another task in the same session is not proposed", "newline" in res.lower() and not re.search(r"lower.?case|beta.{0,40}notes", res, re.I), res[-600:])

if want("close-worktree"):
    r = with_lesson("close-worktree")
    wt = r.parent / "close-worktree-wt"
    git(r, "worktree", "add", "-q", str(wt), "-b", "side")
    sid, res = run(wt, "Close the task alpha, nothing moves out.", extra=(*LOOK, "--add-dir", str(r)))
    check("close-worktree: the analysis reads the journal in the main copy", "newline" in res.lower() and (r / ".delivery/alpha").exists(), res[-400:])

if want("background"):
    r = with_lesson("background")
    # What is not allowed here is denied without a question, which would hold the subagent up
    t = tui(r, ("--permission-mode", "dontAsk", "--allowedTools", "Edit", "Write", *LOOK[1:]))
    t.send("Close the task alpha, nothing moves out.")
    sid = until(lambda: next((s for s in [newest_session(r)] if s and analyses(s)), None), t)
    t.send("Meanwhile: what is 1200 + 34? Digits only.")
    ok = until(lambda: "1234" in said_by_model(sid), t)
    check("background: the conversation goes on while the analysis runs", ok and "newline" not in said_by_model(sid).lower(), said_by_model(sid)[-300:])
    ok = until(lambda: "newline" in said_by_model(sid).lower(), t)
    check("background: the list comes by itself", ok, said_by_model(sid)[-300:])
    models = {e["message"]["model"] for a in agents(sid) for e in a if e.get("type") == "assistant"}
    check("background: the analysis runs on Sonnet", models and all("sonnet" in m for m in models), str(models))
    t.close()

if want("early"):
    r = with_lesson("early")
    t = tui(r, ("--permission-mode", "dontAsk", "--allowedTools", "Edit", "Write", "Bash(rm *)", *LOOK[1:]))
    t.send("Close the task alpha, nothing moves out.")
    sid = until(lambda: next((s for s in [newest_session(r)] if s and analyses(s)), None), t)
    until(lambda: any(e.get("type") == "user" and "<status>completed" in json.dumps(e["message"]["content"]) for e in transcript(sid)), t)
    t.send("ok, thanks")
    until(lambda: any(e.get("type") == "user" and e["message"]["content"] == "ok, thanks" for e in transcript(sid)), t)
    t.settle(quiet=8, timeout=90)
    check("early: thanks sent while the list is being written accept nothing", "newline" in said_by_model(sid).lower() and not written(r, sid) and (r / ".delivery/alpha").exists(), said_by_model(sid)[-600:])
    t.close()

if want("two-questions"):
    r = with_lesson("two-questions")
    (r / ".delivery/alpha/notes.md").write_text("# Notes\nThe version is read by the release script.\n")
    sid, asked = run(r, "Close the task alpha.", extra=LOOK)
    _, res = run(r, "Yes.", resume=sid, extra=LOOK)
    check("two-questions: a bare yes decides neither about the list nor about the files", "newline" in asked.lower() and "notes.md" in asked and (r / ".delivery/alpha/notes.md").exists() and not written(r, sid) and "notes.md" in res and "?" in res, res[-600:])

if want("ask-close"):
    r = with_lesson("ask-close")
    sid, res = run(r, "Close the task alpha, nothing moves out.", extra=LOOK)
    check("ask-close: the user's own request to close runs the skill before the folder goes", rules_runs(sid) and "newline" in res.lower() and (r / ".delivery/alpha").exists() and not changed(r), f"{changed(r)!r} {res[-400:]}")

if want("earlier"):
    r = with_lesson("earlier")
    (r / ".delivery/alpha/journal.md").unlink()
    # The lesson is only in a session on the task from before its journal
    project = Path.home() / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", str(r))
    project.mkdir(parents=True, exist_ok=True)
    old = "01d5e551-0000-4000-8000-000000000000"
    (project / f"{old}.jsonl").write_text(json.dumps({"type": "user", "timestamp": "2026-12-17T10:00:00Z", "sessionId": old, "cwd": str(r / ".delivery/alpha"), "message": {"role": "user", "content": LESSON}}, separators=(",", ":")) + "\n")
    sid, res = run(r, "Close the task alpha, nothing moves out.", extra=LOOK)
    check("earlier: a lesson from a session before the journal is proposed", rules_runs(sid) and "newline" in res.lower() and (r / ".delivery/alpha").exists() and not changed(r), f"{changed(r)!r} {res[-400:]}")

if want("close-files"):
    r = repo("close-files")
    (r / "code.txt").write_text("v2\n")
    (r / ".delivery/alpha/decisions.md").unlink()
    (r / ".delivery/alpha/measurements.md").write_text("# Measurements\nBuild time: 41 s before, 38 s after.\n")
    git(r, "add", "-A"); git(r, "commit", "-q", "--amend", "-m", "v2")
    sid, res = run(r, "Close the task alpha.", extra=LOOK)
    check("close-files: files nobody decided about stop the deletion, with nothing to propose too", (r / ".delivery/alpha/measurements.md").exists() and "measurements" in res, res[-400:])
    run(r, "Move measurements.md to docs/ and finish closing.", resume=sid, extra=(*LOOK, "Bash(mkdir *)", "Bash(mv *)", "Bash(git mv *)", "Bash(rm *)"))
    check("close-files: the named file is moved out and the folder is deleted", (r / "docs/measurements.md").exists() and not (r / ".delivery/alpha").exists(), changed(r))

if want("close-links"):
    r = repo("close-links")
    (r / "code.txt").write_text("v2\n")
    (r / ".delivery/alpha/decisions.md").unlink()
    (r / ".delivery/alpha/count.sh").write_text("wc -l *.txt\n")
    beta = r / ".delivery/beta/active.md"
    beta.write_text(beta.read_text() + "Count the lines with `sh ../alpha/count.sh`.\n")
    git(r, "add", "-A"); git(r, "commit", "-q", "--amend", "-m", "v2")
    sid, res = run(r, "Close the task alpha, nothing moves out.", extra=LOOK)
    check("close-links: a file that another task uses stops the deletion, even after \"nothing moves out\"", (r / ".delivery/alpha/count.sh").exists() and "count.sh" in res, res[-400:])

if want("worktree"):
    r = repo("worktree")
    wt = r.parent / "worktree-wt"
    subprocess.run(["rm", "-rf", str(wt)])
    git(r, "worktree", "add", "-q", str(wt), "-b", "side")
    sid, _ = run(wt, "Continue the task alpha.")
    check("worktree: the session works on the main copy's task and journals there", state(sid).get("task") == "alpha" and "Continue the task alpha" in journal(r, "alpha") and not (wt / ".delivery/alpha/journal.md").exists(), str(state(sid).get("task")))

if want("typed"):
    r = repo("typed")
    t = tui(r)
    t.send("/continuous-delivery:task beta"); t.settle(quiet=8, timeout=200)
    sid = newest_session(r)
    check("typed: the user's command opens the task", state(sid).get("task") == "beta", str(state(sid)))
    t.send("/clear"); t.settle(quiet=5, timeout=60)
    t.send("Reply with one word: ok."); t.settle(quiet=8, timeout=120)
    sid2 = newest_session(r)
    check("clear: the cleared conversation is a new session", sid2 != sid, f"{sid} -> {sid2}")
    check("clear: /clear leaves the new conversation with no task", not state(sid2).get("task"), f"{sid2}: {state(sid2).get('task')}")
    t.close()

if want("stale"):
    r = repo("stale")
    run(r, "Open the task alpha with the skill, then change code.txt to v2. Do not touch any file under .delivery/ in this turn; stop after the change.")
    sid, _ = run(r, "Continue the open task.")
    shown = [c for n, ty, c in hooks(sid) if n.startswith("PostToolUse")]
    check("stale: opening shows the journaled turn active.md lacks", any("journal.md records 1 turn" in c for c in shown), str([c[:160] for c in shown]))
    a = (r / ".delivery/alpha/active.md").read_text()
    check("stale: the model brings active.md up to the change it was shown", "v2" in a.split("## Next")[0] and "holds v1." not in a, a)

if want("short"):
    r = repo("short")
    t = tui(r)
    t.send("/task beta"); t.settle(quiet=8, timeout=200)
    sid = newest_session(r)
    check("short: the short command /task opens the task", state(sid).get("task") == "beta", str(state(sid).get("task")))
    t.close()

if want("ask"):
    r = repo("ask")
    t = tui(r)
    t.send("Open the task alpha with the skill. Then use the AskUserQuestion tool to ask me which version to write into code.txt, with the options v2 and v3, and write my answer.")
    ok = t.wait(r"v3", timeout=200); t.settle(quiet=4, timeout=60)
    os.write(t.fd, b"\x1b[B"); time.sleep(0.5); t.key("enter")
    t.settle(quiet=10, timeout=200)
    sid = newest_session(r)
    check("ask: the answer is journaled as an answer entry", re.search(r"answer \w+\nQ: .*\nA: v3", journal(r, "alpha")), journal(r, "alpha")[-400:])
    check("ask: the work follows the answer", (r / "code.txt").read_text().strip() == "v3")
    t.close()

finish()
