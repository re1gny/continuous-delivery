# continuous-delivery

A Claude Code plugin that keeps your work continuous: one task flows through as many sessions as it needs.

Sessions end and context gets compacted, but the work does not start over. Claude keeps track of where each task stands, what comes next and what you decided. Stop when you like, switch to another task, come back in a week: you go on working instead of explaining it all again. Your corrections can become rules for later tasks.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/scene-dark.svg">
  <img src="docs/assets/scene-light.svg" width="640" alt="Session 1 does the first step of a task. The task's folder keeps the next step and your decisions. In session 2 you type “continue”, and Claude does the next step and keeps to them.">
</picture>

## Install

```bash
claude plugin marketplace add re1gny/continuous-delivery
claude plugin install continuous-delivery@continuous-delivery
```

Then start a new session: the plugin is on in all your projects. To have it in one only, run the second command in that project's folder with `--scope local` instead. [Update or remove](docs/how-it-works.md#update-or-remove)

Needs Node.js 18+ and git 2.31+. On Windows only the automated tests have been run so far.

## Use

Work as usual. When work is left for later, Claude creates a task in `.delivery/<task>/`:

- `active.md`: where the task stands and the next step
- `decisions.md`: what you decided
- `journal.md`: your messages, lists of changed files and compaction summaries

In a new session type `continue` for the latest task, or pick one with `/continuous-delivery:task <task>`.

## Learn from each task

Explain something once, not in every task. When a task is done, ask Claude to close it: Claude proposes rules and skills from your corrections and its own mistakes, and you choose which to accept. Then it moves out the files you want to keep and deletes the task's folder.

## Your data

The plugin's scripts run locally and make no network requests; what Claude reads goes to the model as usual. `journal.md` keeps your messages word for word and compaction summaries until the task's folder is deleted; it stays out of git, unlike `active.md` and `decisions.md`. When you close a task, Claude reads the local transcripts of its sessions and may search your prompt history, rules and memory, those of other projects included.

[How it works](docs/how-it-works.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)
