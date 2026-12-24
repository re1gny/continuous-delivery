"""Live scenarios of the continuous-delivery plugin: real Claude Code sessions, checked by their files, hook state and transcripts."""
import json, os, re, shutil, subprocess, sys, tempfile, time, glob
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from tui import TUI

PLUGIN = os.environ.get("CD_PLUGIN", str(Path(__file__).resolve().parents[2]))
RUNS = Path(tempfile.mkdtemp(prefix="cd-live-")).resolve()
MODEL = os.environ.get("CD_MODEL", "haiku")
DATA = Path.home() / ".claude/plugins/data/continuous-delivery-inline"
BASE = ["--plugin-dir", PLUGIN, "--setting-sources", "project", "--strict-mcp-config", "--model", MODEL]
RESULTS = []

def git(repo, *a):
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", *a], check=True, capture_output=True)

def repo(name):
    r = RUNS / name
    shutil.rmtree(r, ignore_errors=True)
    (r / ".delivery/alpha").mkdir(parents=True)
    (r / ".delivery/beta").mkdir(parents=True)
    git(r, "init", "-q")
    (r / "code.txt").write_text("v1\n")
    (r / ".delivery/alpha/active.md").write_text("# alpha\nDone when: code.txt holds v2\n## Now\ncode.txt holds v1.\n## Next\nChange code.txt to v2.\n## Files\n- code.txt\n")
    (r / ".delivery/alpha/decisions.md").write_text("- code.txt holds a bare version string, nothing else — prompt 2026-12-17T10:00:00Z\n")
    (r / ".delivery/beta/active.md").write_text("# beta\nDone when: notes.txt exists\n## Now\nNothing yet.\n## Next\nCreate notes.txt with one line: beta notes.\n## Files\n")
    git(r, "add", "-A"); git(r, "commit", "-qm", "init")
    old = time.time() - 86400
    os.utime(r / ".delivery/beta/active.md", (old, old))
    return r

def run(r, prompt, resume=None, extra=()):
    args = ["claude", "-p", prompt, *BASE, "--permission-mode", "acceptEdits", "--output-format", "json", *extra]
    if resume: args += ["--resume", resume]
    p = subprocess.run(args, cwd=r, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=600)
    try:
        out = json.loads(p.stdout)
    except Exception:
        out = {"result": p.stdout[-500:] + p.stderr[-500:], "session_id": resume}
    return out.get("session_id") or resume, out.get("result", "")

def transcript(sid):
    f = glob.glob(str(Path.home() / f".claude/projects/*/{sid}.jsonl"))
    return [json.loads(l) for l in open(f[0]) if l.strip()] if f else []

def calls(entries):
    return [(c["name"], c["input"]) for e in entries if e.get("type") == "assistant" for c in e["message"]["content"] if c.get("type") == "tool_use"]

def tools(sid):
    return calls(transcript(sid))

def agents(sid):
    """The entries of each subagent's transcript, in the order they started"""
    files = glob.glob(str(Path.home() / f".claude/projects/*/{sid}/subagents/*.jsonl"))
    return sorted(([json.loads(l) for l in open(f) if l.strip()] for f in files), key=lambda entries: entries[0]["timestamp"])

def hooks(sid):
    """(hookName, type, text the hook gave the model) for each hook run the transcript records."""
    out = []
    for e in transcript(sid):
        a = e.get("attachment") or {}
        if "hook" not in a.get("type", ""):
            continue
        raw = a.get("content") or a.get("stdout") or ""
        if not isinstance(raw, str):
            raw = json.dumps(raw, ensure_ascii=False)
        try:
            j = json.loads(raw)
            raw = "\n".join(str(x) for x in ((j.get("hookSpecificOutput") or {}).get("additionalContext"), j.get("systemMessage"), j.get("reason")) if x)
        except Exception:
            pass
        out.append((a.get("hookName") or a.get("hookEvent") or "", a.get("type"), raw))
    return out

def before(names, first, *later):
    """True when `first` occurs in names and before every tool in `later`."""
    if first not in names: return False
    i = names.index(first)
    return all(i < j for j, n in enumerate(names) if n in later)

def state(sid):
    try:
        return json.loads((DATA / "sessions" / f"{sid}.json").read_text())
    except FileNotFoundError:
        return {}

def journal(r, task):
    p = r / ".delivery" / task / "journal.md"
    return p.read_text() if p.exists() else ""

def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""), flush=True)

def said_by_model(sid):
    return "\n".join(c["text"] for e in transcript(sid) if e.get("type") == "assistant" for c in e["message"]["content"] if c.get("type") == "text")

def until(done, t, timeout=300):
    """Pumps the terminal until done() gives something, and returns that."""
    end = time.time() + timeout
    while time.time() < end:
        t.pump(0.5)
        got = done()
        if got: return got
    return None

def tui(r, extra=()):
    t = TUI(["claude", *BASE, "--permission-mode", "acceptEdits", *extra], cwd=str(r))
    t.settle(quiet=3, timeout=40)
    if "trustthisfolder" in t.text(False).replace(" ", ""):
        os.write(t.fd, b"\x1b[B"); t.settle(quiet=2, timeout=10); t.key("enter"); t.settle(quiet=5, timeout=40)
    return t

def newest_session(r):
    files = sorted(glob.glob(str(Path.home() / ".claude/projects/*" / "*.jsonl")), key=os.path.getmtime)
    for f in reversed(files):
        for l in open(f):
            if '"cwd"' in l:
                if json.loads(l).get("cwd") == str(r): return Path(f).stem
                break
    return None

def finish():
    """Prints the tally; when all pass, removes the run folders, their transcripts and the plugin data of these sessions."""
    passed = sum(ok for _, ok, _ in RESULTS)
    print(f"\n{passed}/{len(RESULTS)} passed")
    if passed < len(RESULTS):
        print(f"Run folders kept for a look: {RUNS}")
        sys.exit(1)
    # Claude Code names a project's transcript folder after its path, every other character turned into "-"
    for d in glob.glob(str(Path.home() / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", str(RUNS))) + "*"):
        shutil.rmtree(d, ignore_errors=True)
    shutil.rmtree(DATA, ignore_errors=True)
    shutil.rmtree(RUNS, ignore_errors=True)
