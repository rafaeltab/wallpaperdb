# What did the repository instructions buy on a catalogue change?

Three fresh implementations per condition all scored 10/10. The pre-registered two-point threshold selects C. On this task, advertising 31 repository skills and supplying the full root instructions cost an additional 2,084 median input tokens on the first model call. No scored behavior improved.

| Repository instructions | Eligible packet scores | Median score | Median first-call input tokens | Median cumulative input tokens, including cached input |
| --- | --- | ---: | ---: | ---: |
| A · Current root, skills and documents | 10, 10, 10 | 10 | 24,015 | 698,750 |
| B · Minimal root, glossaries and ADRs | 10, 10, 10 | 10 | 21,928 | 399,993 |
| C · Minimal root alone | 10, 10, 10 | 10 | 21,931 | 415,862 |

## Method

The task extended gateway catalogue search to admit CSS shorthand wherever six-digit targets worked. The three treatments used baseline source from `7fed06dd358ee22a1eb430d960484f61ce8759d1`. Every worker received the same task and a separate prepared Git checkout. B and C removed Markdown and skill descriptors, retained non-prose executables, and used the same 35-byte root. B restored ADRs and glossary Markdown. The B tree was committed as `d63f52acaad02100ba4d0fbc59119e3c8773d801` and C as `6821401a3e67af802283dd7c10141ccbb4ecc47f`. The file inventory records membership in each tree. All arms received the normal global harness, including machine-wide skill descriptions. The register predates the first worker and has SHA-256 `9e298958bf3b3355d013fbeb9ea9f8015892075f6c16f495afd56777049b611a`. [Protocol](protocol.md)

Workers used GPT-6.2-astra with high reasoning effort. Eight equally weighted probe groups called the compiled catalogue through its service interface. They exercised mixed case, black, equivalent red targets, duplicate multiplicity, proportions and quality, alpha forms, malformed input, and prior behavior. The rejection checks inspected the controlled read adapter for unintended calls. Run the probe from a worker's built `apps/gateway/dist/compiled` directory with `node --input-type=module < /absolute/path/to/probe.mjs`. [Probe](probe.mjs)

GPT-6.2-sol independently awarded one point for a dedicated regression through catalogue search and one for a localized implementation with a single normalization policy. The judge received numbered code diffs and emitted JavaScript with Git index hashes, worktree paths, condition labels and worker notes omitted. Each implementation used catalogue search tests and one expansion rule. Packet 8 also changed the research method document, which could indirectly suggest its condition. Packet 10's first compiled schema predated its final field-description edit. We rebuilt it, verified the three compiled source maps against each worker's final TypeScript, reran the probe and obtained a fresh blind 2/2 on the corrected packet. [Judge packets](packets.tar.gz) · [Per-probe scores](scorecard.tsv)

## Transcript audit

Two workers in different conditions wrote and read the same temporary test log concurrently. We excluded packets 3 and 6 regardless of score. Their replacements, 10 and 11, used fresh checkouts and sessions. Packet 11 truncated its logs before reading them, after the earlier writers finished. The executable audit reproduces both exclusions and the median selection from timestamped log accesses and per-probe scores. [Verify the scorecard](verify.py) · [Log access events](log-access.tsv)

No other cross-condition reads were evident in the eligible tool calls. The workers shared a host, and the transcript records commands and model-visible results rather than OS-level file opens.

A supplied the root text and 31 catalogue descriptions to each worker. All three explicitly opened the development-principles, testing and unslop skill bodies. The other 54 skill bodies have no observed content read. Across all eligible runs, 185 of the 200 Markdown files have neither a targeted read nor a returned search hit. The inventory records these states per file. A targeted read can be partial, filtered, truncated, or redirected. For example, packet 8 sent three documents to `/dev/null`. A recursive search can scan unmatched files without returning any content to the model. [File inventory and access matrix](files.tsv) · [Worker tool calls](commands.json.gz)

A produced one additional research-document change. Its median cumulative input was larger than B's or C's, including cached tokens. None of those differences changed the rubric score. One task, three valid runs per condition and a ceiling score in every run limit the conclusion. The experiment cannot rank individual documents or establish whether even the one-line root helps over an empty root.

## Inventory and shipped changes

The baseline inventory covers all 200 tracked Markdown files and all 45 additional tracked skill files, totaling 890,102 bytes. There were no tracked Cursor rules. The claim ledger contains 1,262 restatement entries, 3,627 mechanically checkable candidates, 3,356 judgment candidates and 1,511 structural or non-prose entries. These are annotated sentences, ranges and table records. Classification used section rules, lexical evidence and manual review. A proposed check identifies a candidate for enforcement; it does not certify existing test coverage. [Compressed TSV claim ledger](claims.tsv.gz)

The root now matches C. Of 57 repository skills, 42 were removed along with orphaned support files and lock entries. The factory explicitly dispatches implementation, review, publication and CI skills. Those four and their eleven workflow dependencies remain callable explicitly. Tests check skill names, layout, references and invocation policy. We kept operator procedures, human-readable workspace and domain contracts, and historical decision and research evidence outside the default prompt. This shipping tree consequently differs from the experimental C checkout. The catalogue experiment supplies no performance estimate for those other uses.

The architecture lint now catches type-only and external wildcard re-exports at capability entry points. The Biome integration suite checks CLI pins against the installed plugin runtime. Both checks accompany removal of their corresponding prose. No implementation failed a catalogue probe. The overlap in experiment logs was a runner isolation failure, so those results were removed from the analysis.

The inventory includes enforceable candidates still present in human or factory documentation. Only checks with verified behavior are represented here as implemented. [Architecture tests](../../../scripts/check-architecture.test.ts) · [Factory skill check](../../../scripts/factory-skills.test.ts) · [Biome check](../../../packages/biome-test-rules/test/integration.test.ts)
