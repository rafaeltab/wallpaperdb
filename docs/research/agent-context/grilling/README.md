# Does the grilling skill improve a WallpaperDB release brief?

For this wallpaper-sharing task, the full baseline skill met the preregistered two-point margin over an empty instruction file. It gained one median point over a single task-specific instruction. The experiment therefore falls short of its joint criterion for attributing incremental value to the full instructions.

| Instruction given | Block 1 | Block 2 | Block 3 | Median / 10 |
|---|---:|---:|---:|---:|
| Full baseline grilling skill | 6 | 9 | 6 | 6 |
| Concise task instruction | 6 | 5 | 3 | 5 |
| Empty instruction file | 4 | 4 | 1 | 4 |
| Full minus concise | 0 | +4 | +3 | |
| Full minus empty | +2 | +5 | +5 | |

The threshold applies to the difference between arm medians. Within-block differences describe the individual comparisons. Blocks match the product scenario and budget. Model sampling was independent.

One of nine workers asked about both the intended audience and delivery in its opening round. That worker, in the full-skill arm, went on to distinguish what museum volunteer coordinators send from what a shift sees after the selection changes. Its brief scored 9. A concise-instruction worker reached 6 by asking about expiration, revocation and deleted wallpapers, matching two full-skill briefs. No brief earned the point for the 12-wallpaper cap. The simulator required a prior audience answer before it could disclose that cap. [Per-item scoring and evidence](scores.json)

Full-skill workers used all four question rounds. The other workers used two to four. One full-skill transcript contains 44 question marks before the brief, including question headings and repeated questions. The score measures decisions elicited and correctly recorded plus two interview behaviors. It does not measure stakeholder effort or whether a real engineering team could implement the brief unaided.

## Scope and integrity

Nine isolated conversations used the same user prompt, technical facts, hidden product decisions, four-round allowance and worker model. The full treatment is the exact baseline skill file. The concise treatment asks the worker to refine the feature scope and produce a release brief. Separate root commits contain only the common task and treatment file. The runner explicitly supplies the treatment text on each turn. This tests instruction content under closed-book interview conditions. Skill discovery, repository fact-finding, subagent use, issue management and implementation were outside the exercise.

A stateless classifier matched questions to eligible decision topics. Only the simulator held the keyed answers. A fresh judge session received anonymous transcripts and the objective rubric. The judge used the same model family and could infer the full treatment from distinctive formatting. The two process points reward behaviors the skill explicitly teaches. Across three replicates per arm, small changes in elicitation or scoring can change a median.

The initial lexical simulator leaked sender identity when asked about recipient access. Its entire batch was excluded before scoring. The preregistered amendment restarted all nine interviews with semantic routing. The classifier still interprets requests, including proposals offered for confirmation, and can repeat prior decisions. This may affect how much detail a worker receives. Five worker turns were recovered after a CLI reconnection event was misclassified as a tool call. All five repeated inputs matched their original hashes. The accepted worker and judge audits contain no tool actions. No trial result warrants removing the skill.

[Task and threshold](protocol.md) · [Frozen hashes](preregistration.sha256) · [Fixture commits](fixtures.json) · [Treatment assignments](assignment.json) · [Anonymous transcripts](transcripts/) · [Access audits](audit/) · [Reproduction and verification](reproduction.md)
