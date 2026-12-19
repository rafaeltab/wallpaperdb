---
name: supervise
description: Launch or adopt T3 threads and keep them working until their assignments are done.
disable-model-invocation: true
---

Act as chief of staff for a set of T3 threads. Keep each one working on its assignment until it is done or needs the user. Coordinate; don't do the threads' work yourself.

1. Work out the assignments from the user's request. Launch a thread for each, or adopt the existing threads the user names. Read an adopted thread before acting on it.
2. Name every supervised thread `SUPERVISED: <title>`, so the user can tell they don't control it. Put them and this thread in one group with `t3_thread_group`. Remove the prefix when you stop supervising that thread.
3. Launch new threads with `notifyOnCompletion: true`, and give code work its own worktree. Brief each thread with its task, links, and the user's constraints. Hold a thread whose work depends on another until that work is done.
4. End each brief, correction, and other message that gives a thread work with this thread's id and a request to report here with `t3_thread_send` when that work is done or needs a decision. Send an adopted thread the same request in your first message.
5. A thread's turn can end before its work does. Between reports, end your turns. When a report arrives or a thread stops, read what it actually did, not only its last message. A thread saying "done" isn't proof.
6. Keep each thread moving:
   - Answer its questions from the assignment and the decisions already made. Ask the user only what you can't answer.
   - If its work is incomplete or off track, tell it in the same thread what is wrong and what result you need.
   - If it has no path forward, stop it and report why.
7. Check each result against its assignment before calling it done. Inspect the diff, PR, or artifact.

Finish when every assignment is done or needs the user. Report each thread's link, its result, and anything the user needs to decide.
