# Contributing

Bug reports and pull requests are welcome. For a change to what the plugin does, please open an issue first.

## Run a clone

```bash
claude --plugin-dir <clone>
```

A session started this way runs the plugin from the clone. [How it works](docs/how-it-works.md) explains the parts.

## Tests

Run these before you open a pull request; CI runs them too. There is nothing to install.

```bash
node --test
claude plugin validate .
```

### Live scenarios

Optional: they check the clone in real Claude Code sessions, on your own Claude plan, with haiku unless `CD_MODEL` names another model.

Before you run them, finish any session started from a clone: every run first deletes `~/.claude/plugins/data/continuous-delivery-inline`, the plugin data of all such sessions. The scenarios that close a task let the model read `~/.claude` and run `node`.

```bash
python3 tests/live/scenarios.py              # all of them
python3 tests/live/scenarios.py close rules  # only the named ones
grep 'want("' tests/live/scenarios.py        # their names
```

Some use `claude -p`, others a pseudo-terminal where the script types a command or answers a question. Each runs in a throwaway repository. If all pass, the script removes these folders, their transcripts and the plugin data. Otherwise it keeps them and prints where the folders are. Either way `~/.claude.json` keeps an entry per folder, because the script accepts the folder-trust prompt.

## Release

Installed copies run the version in `.claude-plugin/plugin.json`: raise it and push. Users then [update](docs/how-it-works.md#update-or-remove).
