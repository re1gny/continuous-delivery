---
name: task-rules
description: Use when the user agrees or asks to close a .delivery/ task, or wants to turn a task's history into rules or skills.
argument-hint: <task name>
---

# Rules from a task

Find in a task's history what later work can use, agree on it with the user, and write it into instructions, memory or skills. Until the user answers, change no instructions, memory or skills.

## 1. Start the analysis

Start the agent `continuous-delivery:find-rules`; its prompt is the absolute path of the task's folder and nothing else, and the call names no model: the agent has its own. It works in the background: tell the user in one line that you are looking for rules in the task's history, and go on with what they ask. If its report is already in this conversation and the task has not been worked on since the analysis started, go to section 2. An analysis that failed or was cut off is not "nothing to propose": start it again once, on the same model. If it fails again, or the user stopped it, say so and why, keep the folder and ask whether to run it again or to go on as if it had nothing to propose.

## 2. Agree

When the report comes, finish the answer you are writing. If it has nothing to propose, put its line with the counts and its notes into your last reply, and do not ask. Otherwise show its first five edits word for word, each with its `Why`, and its notes; if you know from this conversation that an edit is wrong or already made, say so below. If edits are left, say how many: an answer covers only the edits shown. Show the next five the same way, as a new list, on request and, unless the user wants no more, before the task's folder is deleted.

Ask what to accept: everything, nothing, numbers, or their own wording. Only a reply that says what to accept, in any words, is an answer. Bare agreement or thanks, such as "yes, all good", may have been sent before the list appeared: write and delete nothing, ask what it is for. Ask too if a reply also fits another open question. If they ask to redo or postpone any of it, write nothing yet; after redoing, show the whole list again. Show it again before writing, too, if you no longer have its exact text.

## 3. Write

Write what was accepted; do not commit. Create an accepted new skill, then check it: have a subagent read the skill and a request the user made in the task, from `journal.md`, and say, without changing or running anything, which steps it would take. Fix the skill if those are not what the user asked for there. Edit existing skills directly, except a plugin's: the user applies those.
