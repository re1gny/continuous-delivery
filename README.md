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
- `hooks/hooks.json`:
  - SessionStart — the rules, then, after compaction or resume, the session's task with its `active.md` and
    `decisions.md` (cut to fit Claude Code's output limit), otherwise the open tasks, newest first;
  - UserPromptSubmit — the turn's start; holds the message for the journal, opens the task the user's command names,
    and states the session's task;
  - PostToolUse — on AskUserQuestion holds the answers for the journal; on the `task` skill binds the session and shows
    the task's `active.md` and `decisions.md`; on Edit and Write binds a session with no task to the task whose files
    it writes. Calls a subagent makes bind nothing;
  - Stop — writes what the turn held to the journal of the task open at its end (a turn with none leaves nothing),
    asks once to open a task when a turn changed the project without one, and warns when a turn leaves the task's
    `active.md` or `decisions.md` it changed over 4000 characters;
  - PreCompact — names what the summary keeps;
  - PostCompact — appends the summary to the journal.
- `continuous-delivery.mjs` — the hooks; `node --test continuous-delivery.test.mjs` runs its tests.

A session's task is the one it opened, or, with none open, the one whose files it wrote itself: never the branch, the
files it read, or files another session changed. Until the turn ends, its journal entries wait in the plugin's data,
`${CLAUDE_PLUGIN_DATA}/sessions/`.

The hooks see what a turn changed through `git status` against an index of the plugin's own, so they read only the
changed files. In a large repository, `git config core.fsmonitor true` (macOS, Windows) also spares them a look at each
unchanged file, and their time stops growing with the repository.

## Install

The original lives in `~/.claude/plugins-local/continuous-delivery`. Needs Node and git:

```bash norun=installs into the user's own Claude Code
claude plugin marketplace add ~/.claude/plugins-local/continuous-delivery
claude plugin install continuous-delivery@continuous-delivery --scope user
```

Then turn it on in each project that should use it, from that project's folder (only your own, git-ignored
`.claude/settings.local.json` changes):

```bash norun=changes the user's local project settings
claude plugin enable continuous-delivery@continuous-delivery --scope local
```

`claude plugin enable continuous-delivery@continuous-delivery --scope user` turns it on in every project instead.
A new session picks it up. Claude Code runs this plugin straight from this folder, not from a copy, so a change saved
here reaches the next hook call of every session at once, while a session keeps the hook events it registered when it
started. Try a change in a copy first:
`claude --plugin-dir <copy> --settings '{"enabledPlugins":{"continuous-delivery@inline":true}}'`.
