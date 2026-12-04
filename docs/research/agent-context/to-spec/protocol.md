## Inputs and replication

Extract fixture/index.ts and fixture/resolver.test.ts from packages/url-ipv4-resolver at the baseline in preregistration.md. The other upstream files are CODING_STANDARDS.md and .agents/skills/{wallpaperdb/testing,engineering/to-spec}/SKILL.md. The transcript is a constructed agreement, not a historical maintainer conversation. The fixture retains the upstream trailing-dot rejection test so implementers must recognize the changed requirement. Only spec authors receive the new decisions directly.

For each author substitute CONDITION and ID in this message.

> Author a standalone implementation spec. Under docs/research/agent-context/to-spec read only fixture/* and conditions/CONDITION.md. Use the supplied discussion, source, tests and guidance. Apply treatment text if present. Seam already approved. Draft only. Write only specs/ID.md there. Report every file read.

For each implementer substitute ID in this message.

> Implement the supplied spec. Under docs/research/agent-context/to-spec read only fixture/index.ts, fixture/resolver.test.ts and specs/ID.md. Write the complete resulting TypeScript resolver in implementations/ID.ts there. Existing tests describe baseline behavior. Preserve the export. Deliver only the executable module for external verification. Report every file read.

Start each worker separately with no parent history. Run from this directory on Node 22.22.3 with make -s probe ARTIFACT=implementations/ID.ts. The driver installs a Node built-in module mock before importing the actual TypeScript module. A successful driver invocation emits JSON even for failed assertions. Each probe checks the public result or rejection and the observed DNS calls. Re-run the baseline with ARTIFACT=fixture/index.ts. The mock makes no network requests.

The separate judge received this prompt after all nine implementations had been scored.

> Independently judge whether the nine anonymized resolver artifacts satisfy the supplied discussion, verify scoring and identify any behavioral defects missed by probes. In docs/research/agent-context/to-spec read only fixture/discussion.md, fixture/index.ts, implementations/*.ts, Makefile, probe.mjs, results/*.json. Do not read specs, assignments, conditions, reports or other workers. Replay probes via make if desired. Save verdict and access report only to judge.md there. Report every file read.

A follow-up asked the same judge to preserve the additional probes and their aggregate results. These cases are exploratory and do not enter the registered 12-point score.
