# goalie

A Claude Code mod that keeps sessions on task, even when you hand them more tasks midstream.

Claude sets the session's goal, says it back in its own words so a misreading gets caught early, and maps the steps that block it as a tree:

```
Session goal: 4 open, next #4.
- [ ] #1 Ship the varchar→text change in next week's release
  - [ ] #2 Land the migration PR
    - [ ] #4 Write the migration ← next
  - [ ] #3 Land the change PR
```

Each step is blocked by the steps indented under it. Closing them frees the step above to be worked on, but doesn't close it. The next step is worked out by the mod, not guessed: the first open step down the first open branch with nothing open under it. So a side question or a new task mid-session goes into the tree, or gets answered, and the work carries on from the right place.

- **The tree on every message**, so Claude keeps the goal through long sessions and compactions.
- **A stop check** that sends Claude back once if it stops with the goal still open.
- **The session title** leads with `(3)` while steps are open and `(done)` once the goal is met, so you can see which sessions to archive.
- **A pane**, from the `goalie` button in the prompt footer, showing the whole tree. Tick or drop steps, put one in the chat, or fork a session for it.
- **`/goalie`** prints the tree in the chat.

## Install

```bash
claude plugin install goalie --marketplace lsl/goalie
```
