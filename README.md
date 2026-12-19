# continuous-delivery

A personal Claude Code plugin: each open task keeps its state in `.delivery/<task>/`, so a later session — or the same
one after compaction — can continue it. It is off by default and changes nothing for anyone who does not enable it.

A task folder holds:

- `active.md` — the current state and the next step; the model writes it.
- `decisions.md` — the user's decisions and constraints in force, one line each; the model writes it.
- `journal.md` — history the hooks append: the user's messages, answers to the model's questions, the files each turn
  changed, compaction summaries. `.delivery/.gitignore` keeps it out of git; the hooks create that file.

The hooks never write `active.md` or `decisions.md`.

- `process.md` — the rules SessionStart puts into every session.
- `skills/task` — the skill that opens a task: the model calls it, or the user types `/continuous-delivery:task <name>`;
  `none` leaves the task.
- `skills/task-rules` — the skill that runs when a task is closed, before its folder is deleted: from the task's history
  it proposes rules and skills worth keeping and writes only what the user accepts. `/continuous-delivery:task-rules <name>`
  runs it on an open task too.
- `hooks/hooks.json`:
  - SessionStart — the rules, then, after compaction or resume, the session's task with its `active.md` and
    `decisions.md` (cut to fit Claude Code's output limit), otherwise the open tasks, newest first;
  - UserPromptSubmit — the turn's start; holds the message for the journal and gives its source, `prompt <time>`,
    with the notes the last turn left for it;
  - UserPromptExpansion — opens the task the user's own `/continuous-delivery:task <name>` names;
  - PostToolUse — on AskUserQuestion holds the answers for the journal and gives their source, `answer <time>`; on
    the `task` skill binds the session and shows the task's `active.md` and `decisions.md`; on Edit, Write and
    NotebookEdit binds a session with no task to the task whose files it writes, asks once to open a task when a
    session with none changes a project file git tracks or would track, and warns, once a turn, when the session's
    task's `active.md` or `decisions.md` is written over 4000 characters. Calls a subagent makes are left alone;
  - Stop — writes what the turn held to the journal of the task open at its end, or of the one it left with `none`
    (a turn with neither leaves nothing). It gives the model nothing, since that would make it reply again: what the
    turn changed with no hook seeing it, such as a shell command, gets the same two notes with the next message. Such
    a turn's entries wait for that message and go to a task created after it, never to one that was already there;
  - PreCompact — names what the summary keeps;
  - PostCompact — appends the summary to the journal.
- `continuous-delivery.mjs` — the hooks; `node --test continuous-delivery.test.mjs` runs its tests.

A session's task is the one it opened, or, with none open, the one whose files it wrote itself: never the branch, the
files it read, or files another session changed. Until the turn ends, its journal entries wait in the plugin's data,
`${CLAUDE_PLUGIN_DATA}/sessions/`, kept 30 days, as long as Claude Code keeps a session's transcript by default.

The hooks see what a turn changed through `git status` against an index of the plugin's own, so they read only the
changed files, and they keep only hashes, never a file's content. A turn's journal entry is stamped with the time the
turn began: a task's files are shown with the number of turns that changed files after its `active.md` last changed.
Changes made between turns count only while an agent of the session runs in the background. In a large repository,
`git config core.fsmonitor true` (macOS, Windows) also spares the hooks a look at each unchanged file.

## Install

Needs Node and git, and read access to the private repository `re1gny/continuous-delivery`:

```bash
claude plugin marketplace add re1gny/continuous-delivery
claude plugin install continuous-delivery@continuous-delivery --scope user
```

`--scope user` turns it on in every project; to turn it on in one project only, install it with `--scope local` from
that project's folder (only your own, git-ignored `.claude/settings.local.json` changes). A new session picks it up.

## Change

Edit and test in a clone of the repository; a session started with
`claude --plugin-dir <clone> --settings '{"enabledPlugins":{"continuous-delivery@inline":true}}'` runs the clone.
Installed sessions run the version in `.claude-plugin/plugin.json`: raise it, push, then
`claude plugin marketplace update continuous-delivery` and `claude plugin update continuous-delivery@continuous-delivery`;
sessions started after that run the new version.

`python3 tests/live/scenarios.py [name ...]` checks the clone in real Claude Code sessions, all scenarios or the named
ones (`grep 'want("' tests/live/scenarios.py` lists them): `claude -p`, and a pseudo-terminal where the user types a
command or answers a question. Each runs in a throwaway repository on your subscription, haiku unless `CD_MODEL` names
another model. It accepts the folder-trust prompt, so `~/.claude.json` keeps an entry per run folder. When all pass it
removes the run folders, their transcripts and the plugin data of these sessions; otherwise it keeps them and prints
where.
