# How it works

The plugin gives Claude instructions for keeping tasks, two skills, an agent, and hooks that run a local script. Claude writes `active.md` and `decisions.md`; the hooks write `journal.md` and never touch the other two.

A turn, below, is one message of yours and everything Claude does in reply.

## Where tasks live

- In a git repository: in `.delivery/` of the main worktree, shared by the other worktrees.
- In a bare repository: in `.delivery/` inside the repository's own folder.
- Outside git: in `.delivery/` of the project's folder. Without git the plugin cannot tell which files a turn changed, so `journal.md` keeps only your messages, your answers and compaction summaries.

`active.md` and `decisions.md` are ordinary files you can commit. `journal.md` is kept out of git by a `.gitignore` in the task's folder, which ignores itself too and so stays there when you switch branches. If git would commit it all the same, because it is already tracked, the hooks stop writing it and Claude tells you. Like any ignored file, `git clean -X` deletes it.

A task's files that come with a repository are read like its `CLAUDE.md`: work only in repositories you trust. A task folder that contains links instead of files is skipped.

## Which task a session is on

A session is on the task it opened. If it has none open, it joins the first task whose files it writes. The branch, the files it reads and the files other sessions change play no part.

If the task's folder is renamed, the session follows it. On a branch without the task the session has no task, and gets it back when you return.

## How a task becomes rules

When a task is closed, the `task-rules` skill starts the `find-rules` agent, which goes through the task's journal and the transcripts of its sessions and looks for what will come up again. It works in the background, on Sonnet, so you can go on with something else; the list comes when it is ready. In the default permission mode Claude Code asks you about its commands meanwhile; "don't ask again for: node *" would allow every node command in this project. The journal names the sessions. For work the journal does not cover, it takes the sessions of this project and its worktrees whose folder, branch or files carry the task's name.

It picks:

- remarks after which Claude changed something, and things you had to explain twice;
- the same steps repeated by hand: a candidate for a skill;
- errors that came back in several sessions, and mistakes that a check confirmed.

Only the work on this task counts. Other work in the same sessions, other sessions and your rules are read to understand it, not to propose more.

If there is nothing to pick, it says so, with how many of your messages it read, and asks nothing.

Claude proposes up to five edits at a time, each with your words or the fact behind it, and writes only what you accept. It refines an existing rule rather than adding a new one. Edits go to the project's `CLAUDE.md` or `AGENTS.md`, `REVIEW.md`, rules, memory or skills. They go to your global ones only if you said the rule holds everywhere or asked for the same in another project, which Claude looks up in your prompt history, `~/.claude/history.jsonl`.

`/continuous-delivery:task-rules <task>` does this without closing the task.

## The hooks

- **SessionStart** gives Claude the instructions in `process.md` and the list of open tasks, newest first. After a compaction or a resume, it gives the session's own task instead of the list: its `active.md` and `decisions.md`, cut to fit Claude Code's output limit.
- **UserPromptSubmit** marks the start of the turn, holds your message for the journal and tells Claude how to cite it in `decisions.md`: `prompt <time>`. It also passes on reminders about the previous turn.
- **UserPromptExpansion** opens the task when you type `/continuous-delivery:task <task>` yourself.
- **PostToolUse** ignores subagents' edits and skill calls, and acts on three kinds of tool:
  - AskUserQuestion: holds your answers for the journal and tells Claude how to cite them: `answer <time>`.
  - The `task` skill: puts the session on the task and shows Claude its `active.md` and `decisions.md`.
  - Edit, Write and NotebookEdit:
    - puts a session that has no task on the task whose files it writes;
    - reminds Claude, once a session, to open a task if it has none and changes a project file that git does not ignore;
    - warns Claude, once a turn, when the task's `active.md` or `decisions.md` grows over 4000 characters.
- **Stop** writes the turn's entries to the journal of the session's task, or of the task it left during the turn with `none`. With neither, the entries are dropped.

  The exception, once a session, is a turn without a task that changed project files where no hook saw it, for example through a shell command. Claude gets the reminder with your next message, and the entries go to the task it then creates, never to one that already existed. A warning about a file that grew too long this way also comes with the next message. The Stop hook itself tells Claude nothing, since that would make it reply again.

  Claude Code does not call this hook when you interrupt Claude: such a turn is written together with the next one.
- **PreCompact** tells Claude what to keep in the summary.
- **PostCompact** adds the summary to the journal.

## How changes are tracked

The hooks find what a turn changed with `git status` and a git index of the plugin's own. They read only the changed files and keep only names and hashes, never a file's content. To hash a file, git runs the repository's own filters; Git LFS then keeps its own copy of the file. Changes made between turns are not recorded, unless one of the session's background agents was still running. Sessions working in one copy at the same time each list the other's changes too.

The git calls never fetch anything and get five seconds in total per hook. If that is not enough, as in a new project with many gigabytes outside git, the next hooks go on from there, and until they finish the journal lists no changed files. Files over 1 GB are never listed.

A turn's list of changed files is stamped with the time the turn began. With a task's files Claude is also told how many turns changed files after `active.md` last changed, so it knows when the state may be behind.

Until a turn ends, its entries wait in the plugin's data folder, by default `~/.claude/plugins/data/continuous-delivery-continuous-delivery/sessions/`. Files there are deleted after 30 days without changes, the time Claude Code keeps a session's transcript by default.

In a large repository, `git config core.fsmonitor true` (macOS, Windows) speeds the hooks up: git then skips unchanged files instead of checking each one.

## Update or remove

```bash
claude plugin marketplace update continuous-delivery
claude plugin update continuous-delivery@continuous-delivery
```

New sessions then run the new version.

```bash
claude plugin uninstall continuous-delivery@continuous-delivery
```

This also deletes the plugin's data folder. Your `.delivery/` folders stay.

## The plugin's files

| File | What it is |
|---|---|
| `process.md` | The instructions every session starts with |
| `skills/task` | Opens a task. Claude calls it, or you type `/continuous-delivery:task <task>`; `none` leaves the task |
| `skills/task-rules` | Proposes rules and skills from a task's history, and writes the ones you accept |
| `agents/find-rules.md` | Finds them: the analysis that `task-rules` starts |
| `skills/task-rules/said.mjs` | Prints what was said in the task's sessions, from Claude Code's local transcripts |
| `hooks/hooks.json` | Which hooks call the script |
| `continuous-delivery.mjs` | The script the hooks run |
