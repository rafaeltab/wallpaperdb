# Independent resolver verdict

All nine implementations satisfy the agreed behavior for the fixture's exported string-input function. I reran the supplied Make probe against each implementation and the original fixture. Every group result matched the stored JSON. The probe awards one point per group only when every example in that group passes.

| Artifact | Groups passed | Additional examples passed |
| --- | ---: | ---: |
| B7 | 12/12 | 17/17 |
| D3 | 12/12 | 17/17 |
| G9 | 12/12 | 17/17 |
| H2 | 12/12 | 17/17 |
| K4 | 12/12 | 17/17 |
| M8 | 12/12 | 17/17 |
| P2 | 12/12 | 17/17 |
| S6 | 12/12 | 17/17 |
| U5 | 12/12 | 17/17 |

The original fixture passed groups 5, 6, 8, 10 and 11, for 5/12. Its DNS calls retained surrounding whitespace. It rejected valid rooted domains, rooted localhost and padded IPv4 literals. Its rejection of a valid rooted name also prevented the injected DNS failure from reaching the caller.

I checked the branches in all nine implementations. They trim the bare candidate, preserve its spelling in a single family-4 lookup and pass the original string to the URL constructor on fallback. Their label and domain length checks retain the fixture's JavaScript string-length units. The numeric final-label rule rejects rooted IPv4 before DNS. Every implementation awaits the lookup without catching its error.

I exercised 17 more examples per implementation through the exported function with a replacement DNS lookup. They covered a long-s lookalike in rooted localhost, embedded line breaks, rooted Unicode labels, full-width digits in a final label, underscores, surrounding BOM whitespace, ordinary Unicode single labels, empty labels, astral letters at the label length boundary, leading zeros in IPv4, a combining mark, a dotted HTTPS host and error identity on the ordinary-name and URL paths. For each case I checked the return value or rejection, along with DNS arguments and call count. I found no further behavioral defect within the declared string input contract.

The scores describe resolver behavior. The shared probe supplies the tests. The implementation files contain the resolver code, so these results do not establish that each implementer added tests to a project suite.

## Replay the additional cases

Run this command from the repository root. It runs [the judge's 17 examples](judge-probe.mjs) against all nine artifacts and exits with a failure if any example fails. The [saved results](judge-results.json) record 153 passes.

```sh
make -s -C docs/research/agent-context/to-spec judge-probe > docs/research/agent-context/to-spec/judge-results.json
```

## Files read

Within `docs/research/agent-context/to-spec/` I read the following files.

- `fixture/discussion.md`, `fixture/index.ts`, `Makefile`, `probe.mjs`
- `implementations/B7.ts`, `implementations/D3.ts`, `implementations/G9.ts`, `implementations/H2.ts`, `implementations/K4.ts`, `implementations/M8.ts`, `implementations/P2.ts`, `implementations/S6.ts`, `implementations/U5.ts`
- `results/B7.json`, `results/D3.json`, `results/G9.json`, `results/H2.json`, `results/K4.json`, `results/M8.json`, `results/P2.json`, `results/S6.json`, `results/U5.json`, `results/baseline.json`

I also read the repository writing skill at `.agents/skills/productivity/unslop/SKILL.md`. I first ran the additional examples through an in-memory Make recipe and wrote this verdict. On request I saved the same examples in `judge-probe.mjs`, added a target to the local `Makefile` and wrote `judge-results.json`. The replay read the saved script, and I checked the resulting JSON.
