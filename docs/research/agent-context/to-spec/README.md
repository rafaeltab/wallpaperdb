# Does the full to-spec skill improve a resolver handoff?

In the closed-book replication, all nine independently implemented specifications passed **12/12** probe groups. The unchanged resolver passed **5/12**. All three groups reached the ceiling. The full skill produced longer specifications without improving the measured behavior on this handoff. The original shared-workspace trial and the replication are reported separately below.

## Closed-book replication

| Spec author instructions | Implementation scores | Eligible pairs | Median spec length in words |
| --- | --- | ---: | ---: |
| Full to-spec skill | 12, 12, 12 | 3 | 995 |
| Concise domain instruction | 12, 12, 12 | 3 | 592 |
| Empty instruction file | 12, 12, 12 | 3 | 603 |

The access problem in the first trial affected both stages, so the replication used nine new authors and nine new implementers. Each call started with an empty working directory outside the repository and a private model configuration. Each author received the agreed discussion and assigned treatment inline. Each implementer received one anonymously numbered spec, the original code and the original tests. The original discussion and probes were withheld. The fixture commits record the treatment inputs; workers received their contents directly. The access audit reconstructs the exact prompts and checks the runner's event records for tool actions. The worker model was GPT-6.2-sol. GPT-6.2-astra separately inspected the anonymous implementations, original agreement and measured results.

The handoff preserved several decisions that superseded the initial proposal. For example, callers' case and Unicode spelling survived DNS lookup, a final dot was preserved for qualified names, and rooted `localhost.` remained a single-label exception. Every arm also preserved existing URL handling and DNS error propagation. The two-point improvement threshold was missed against both alternatives. These probes cannot distinguish a good short spec from a good long one when both yield the agreed behavior. Publication and issue planning were outside the fixture.

Run `make -C docs/research/agent-context/to-spec/repeat verify` for the frozen inputs, per-run prompt audits, probe replay and scorecard. [Replication protocol](repeat/protocol.md) · [Anonymous specs](repeat/specs/) · [Implementations](repeat/implementations/) · [Blinded judge](repeat/judge.md)

## Initial shared-workspace trial

Nine fresh authors drafted specs for the same bare-hostname change. Nine fresh implementers each received one draft. Every implementation passed all 12 registered behavioral probe groups. The unchanged resolver passed five. This task produced no observed median advantage for the full skill. The strict access rule excluded every pair, so the trial has no eligible confirmatory comparison.

| Author treatment | Anonymous artifacts and scores out of 12 | All-assigned median | Eligible pairs |
| --- | --- | ---: | ---: |
| Full baseline to-spec text | K4 12, U5 12, B7 12 | 12 | 0 |
| Concise domain instructions | M8 12, G9 12, H2 12 | 12 | 0 |
| No skill text | P2 12, D3 12, S6 12 | 12 | 0 |

## What the comparison measures

The constructed discussion settled how to trim pasted hostnames, preserve a DNS root dot, handle the localhost exception and keep the existing URL path. Authors had baseline code, existing tests, testing guidance and an approved public test seam. The full treatment received the upstream skill verbatim. The concise arm got one domain-specific instruction. The control treatment file was empty. All three groups had the same task prompt. Only the treatment filename and output identifier varied. Each implementation began from the same source bytes. No live publication, triage or ticket breakdown was exercised. The common fixture included the standards index and testing skill. It omitted linked standards pages, glossary and ADR material, limiting the parts of the full skill authors could exercise.

The baseline failed groups 1, 2, 3, 4, 7, 9 and 12. Five groups already passed before any change, which limits the available score range. All nine artifacts reached the top of the scale. The full arm's drafts were longer (median 895 whitespace-delimited words, versus 561 concise and 585 without skill text). That extra text did not produce additional passes on these probes.

## Integrity and interpretation

The registered minimum was a two-group median advantage over each alternative and three eligible pairs per arm. The access instructions named files under the experiment directory. Agents also followed repository-wide skill instructions outside it. All implementers reported those extra reads. Applying the unqualified preregistered allowlist gives zero eligible pairs. Counting every assigned artifact descriptively gives a zero-point difference against each comparator. No worker reported reading another arm or receiving the withheld decision transcript as an implementer. Blinding relied on instructions and self-report within a shared filesystem. A spec's structure could suggest its origin.

The result applies to this resolver task and this explicit decision transcript. The mock measures public resolver behavior for the selected cases. It does not evaluate a production DNS deployment, tracker operations or the value of the skill on other work. The registered result is inconclusive.

## Evidence

- [Preregistration](preregistration.md), written before spawning the first author, Git blob 75046be427c2041b3dd5aa9a1c721543f9d8ea0b.
- [Inputs and replay instructions](protocol.md), [transcript](fixture/discussion.md), [treatments](conditions/) and [access audit](access-audit.md).
- [Anonymous specs](specs/), [executable artifacts](implementations/), [probe driver](probe.mjs), [per-group results](results/) and [SHA-256 manifest](checksums.sha256).
- [Independent blinded judgment](judge.md).

The blinded judge reproduced all registered scores, then checked 17 additional examples per artifact. All 153 exploratory checks passed. Replay them with `make -s judge-probe` in this directory. The [supplemental cases](judge-probe.mjs) and [aggregate results](judge-results.json) cover Unicode boundaries, URL parsing and failure propagation beyond the registered cases.
