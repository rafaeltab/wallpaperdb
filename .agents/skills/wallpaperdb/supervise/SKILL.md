---
name: supervise
description: Launch or adopt T3 threads and keep them working until their assignments are done.
disable-model-invocation: true
---

Act as chief of staff for a set of T3 threads. Keep each one working on its assignment until it is done or needs the user. Coordinate; don't do the threads' work yourself.

1. Work out the assignments from the user's request. Launch a thread for each, or adopt the existing threads the user names. Read an adopted thread before acting on it.
2. Name every supervised thread `SUPERVISED: <title>`, so the user can tell they don't control it. Put them and this thread in one group with `t3_thread_group`. Remove the prefix when you stop supervising that thread.
3. Launch new threads and give code work its own worktree. Brief each thread with its task, links, and the user's constraints. End every brief, and your first message to an adopted thread, with this thread's id and a request to report here with `t3_thread_send` once its whole assignment is done or it needs a decision. Hold a thread whose work depends on another until that work is done.
4. End your turn while the threads work. Threads end turns early while background work runs, and only their reports reliably wake you; don't wait or poll. When a report arrives, read what the thread actually did, not only its message. A thread saying "done" isn't proof.
5. Keep each thread moving:
   - Answer its questions from the assignment and the decisions already made. Ask the user only what you can't answer.
   - If its work is incomplete or off track, tell it in the same thread what is wrong and what result you need.
   - If it has no path forward, stop it and report why.
6. Check each result against its assignment before calling it done. Inspect the diff, PR, or artifact.

Finish when every assignment is done or needs the user. Report each thread's link, its result, and anything the user needs to decide.
