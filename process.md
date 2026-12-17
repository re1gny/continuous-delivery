Open tasks live in `{ROOT}/.delivery/`, one folder per task. Edit them there, also from another worktree, so there is
one copy.

1. To work on a task, open it with the skill `continuous-delivery:task <name>`: the session's work is then recorded in
   its journal, and you are shown its `active.md` and `decisions.md`. A request that names no task continues this
   session's task, or, if it has none, the most recently updated one (the list is newest first). When the work leaves
   the task, open the next one, or `none`. To only look at a task, read its files.
2. Work that changed files and is unfinished when a turn ends needs a task. Work finished in the turn it began needs
   none. A new task is a folder `.delivery/<name>/` with this `active.md`; create it, then open it:

       # <name>
       Done when: <a check anyone can run or look at: a command and its expected result, or a state to inspect>
       ## Now
       <what is true now: done, open — or a link to the file that tracks it>
       ## Next
       <the next action>
       ## Files
       <links a cold reader needs>

3. `active.md` holds only the current state and the next step; update it when they change. Plans, analyses and data go
   to other files in the folder, linked from Files; what leaves `active.md` moves there, never just away.
4. `decisions.md` holds the user's decisions and constraints in force, one line each: `- <decision> — <date>, <source>`.
   A decision or constraint is what the user chose or required that later work on the task must follow; a request for
   this turn's work, a question, or your own conclusion is not one. Replace a revoked one. Before changing an approach
   the task already agreed, check it and ask the user.
5. `journal.md` is written by hooks: the user's messages and answers, the files each turn changed, compaction
   summaries; not your conclusions. Do not edit it.
6. Keep `active.md` and `decisions.md` within 4000 characters each.
7. Change `Done when` only with the user's agreement. When it holds, write the evidence into Now, then ask what moves
   out of the folder; after a yes, move it out and delete the folder.
