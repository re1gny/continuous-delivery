Open tasks live in `{ROOT}/.delivery/`, one folder per task. Edit them there, even from another worktree, so
that there is only one copy. Commit a task's files only if the repository already tracks such files or the user asks.

1. To work on a task, open it with the skill `continuous-delivery:task <name>`: the session's work is then recorded in
   its journal, and you are shown its `active.md` and `decisions.md`. A request to go on with earlier work that names no
   task continues what this conversation was doing; in a new conversation, the most recently updated task (the list is
   newest first). When the work leaves the task, open the next one, or `none`. To only look at a task, read its files.
2. Before you start on a message that no open task covers, see whether part of what it asks for, or a decision it makes
   for later work, will remain after this turn. If so, first create a task for the whole request, even if no project
   file will change, as in a review, research or a discussion in parts; the task's own files are not project files. If
   all of it ends with this turn, create none; if it turns out during the turn that work will remain, create the task
   then. A rule or preference for all work is no reason for a task: it goes to the project's instructions or memory. A
   new task is a folder `.delivery/<name>/` with this `active.md`; create it, then open it:

       # <name>
       Done when: <a check anyone can run or look at: a command and its expected result, or a state to inspect>
       ## Now
       <what is true now: done, open — or a link to the file that tracks it>
       ## Next
       <the next action>
       ## Files
       <links a cold reader needs>

3. `active.md` holds only the current state and the next step; update it when they change. Plans, analyses and data go
   to other files in the folder, linked from Files; what you take out of `active.md` moves there if later work may need it. Rename a
   task by renaming its whole folder.
4. `decisions.md` holds the user's decisions and constraints in force, one line each: `- <decision> — <source>`. The
   source is the `prompt <time>` or `answer <time>` the hook gives with the user's message or answers; for a decision
   found elsewhere, that place and its date. A decision or constraint is what the user chose or required that later
   work on the task must follow; a request for this turn's work, a question, or your own conclusion is not one. Remove
   a revoked one, or replace it with the new decision. Before changing an agreed approach on your own
   initiative, check `decisions.md` and ask the user.
5. `journal.md` is written by hooks: the user's messages and answers, the files each turn changed, compaction
   summaries; not your conclusions. Do not edit it.
6. Keep `active.md` and `decisions.md` within {LIMIT} characters each.
7. Change `Done when` only with the user's agreement. When it holds, write the evidence into Now, then ask whether to
   close the task and which files, `journal.md` included, move out of the folder (`ls` it first); propose no rules yet.
   Once the user agrees to close it, or asks for it, write into Next that the task is being closed and which files move
   out, and run the skill `continuous-delivery:task-rules <name>`. If it shows a list, ask below it about the files the
   user has not decided about. Keep the folder and the task's worktree until the
   skill has nothing to propose, or the user has answered its list and what they accepted is written or cannot be. Then:
   - `ls` the folder, and find links to it in other tasks, rules, skills and memory:
     `grep -rnF --exclude-dir=<name> '<name>/' "{ROOT}/.delivery" "{CLAUDE}/CLAUDE.md" "{CLAUDE}/rules" "{CLAUDE}/skills"`
     and `grep -rnF --include='*.md' '<name>/' "{CLAUDE}/projects"`; an error about a missing path is harmless. Search the
     project's instruction files the same way.
   - If a link leads to a file in the folder, ask about that file, even after "nothing moves out". Ask about the other
     files the user has not decided about too, except `active.md`, `decisions.md`, `journal.md` and `.gitignore`.
   - Move out the named files and fix the links. `cd` to the project's root in a command of its own, then delete the
     folder with `rm -r`: `git rm` leaves the files git ignores.
