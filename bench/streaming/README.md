# Streaming math benchmark

```sh
pnpm install --frozen-lockfile
node scripts/build.mjs
NODE_ENV=production node bench/streaming/run.mjs measure --out ./streaming-results
node bench/streaming/run.mjs report --raw ./streaming-results/raw.jsonl --out ./streaming-replay
```

Measurement requires Node.js 22.19+ on the 22 line or 23.9+. It writes `raw.jsonl`, `summary.json` and `slopes.svg` to a new output directory. `report` recreates the JSON and SVG from the saved JSONL. Use `--help` for selection and repeat options. `--case mixed-short --case mixed-medium --case mixed-long --chunker term` selects the checked-in pilot workloads.

The nine cases cover mixed expressions, a denominator that remains open until the final chunk, and a series of macros with successively larger expansions. Each family has short, medium and long inputs. Every chunker reconstructs the same input. `token` approximates LLM arrival sizes using a fixed, irregular pattern of UTF-16 lengths. One update is one simulated token arrival in that mode. `1char`, `4chars` and `term` split by code units or fixture term boundaries.

## Engine adapters

The default `current` adapter calls the built `parseToReact` with the full prefix on every update. Pass `--engine current --engine ./path/to/adapter.mjs` to compare it with another adapter. Each local module default-exports an object with a unique `id` and a `create({ id, family, size })` method. The harness calls `create` once per stream, including each warmup and repeat. The returned session implements synchronous `update(chunk)` and returns `{ element, stagesUs? }`. `element` is a React element or `null`. The tree's children may contain nested arrays, elements, text, numbers or empty nodes. `stagesUs`, when available, supplies any of `scan`, `parse`, `mathml` and `react` in microseconds.

## What the numbers measure

- `cpuUserUs` and `cpuSystemUs` come from `process.threadCpuUsage()` around `update`. Adapter initialization, traversal, serialization and output I/O sit outside that interval. CPU totals include parsing and React element construction performed synchronously within the adapter. Browser reconciliation, layout and paint are outside this benchmark. The run header and footer record the 1-, 5- and 15-minute system load averages. Per-update values retain clock overhead and microsecond granularity.
- `newElements` counts distinct output element references absent from the immediately previous output. `reusedElements` counts distinct references present in both. `childArrays` counts distinct reachable `props.children` array references, including nested arrays, and equals `newChildArrays + reusedChildArrays`.
- `newChildArraySlots` sums `.length` once for each distinct child array absent from the immediately previous output. A freshly rebuilt array of length `n` contributes `n` even when every entry is a reused element. A shared nested array contributes its length once when newly observed. The parent arrays also contribute their own slots. These are observations of returned references. Temporary allocations, prebuilt objects and references that reappear after an absent update can affect how these counts relate to allocations.
- `elementNodes` and `merrors` count occurrences. `outputNodes` includes those element occurrences and text/number leaves. Arrays group children and contribute no nodes of their own. Shared references can therefore contribute multiple occurrences.
- Each summary point averages stream totals across the repeats. CPU per update divides the mean total by the number of updates. Stage totals retain their count of reporting updates. The chart fits slopes on log-log axes across positive case means within the same engine, family and chunker. Its x-axis is either final prefix length or mean final output node count. Those slopes describe the measured workloads. Errors that collapse a tree also change the output-size measurements.

JSONL schema 2 records `newChildArraySlots` per update and the summary adds it across each stream. Schema 1 runs can still be replayed with the fields they originally recorded.

## Verification artifacts

`pilot/` contains the three mixed term-boundary workloads with three repeats. `evidence/` contains the command transcript, the external adapter smoke capture and the full nine-case, four-chunker capture with one repeat. To replay the full capture, decompress `evidence/full-grid.raw.jsonl.gz` with `gzip -dc` into a JSONL file and pass it to `report`.

## P4 / P4b three-way, batch A/B, and browser measurement (`evidence-p4/`, `evidence-p4b/`)

`adapters/` adds built-`dist/` adapters for comparing pre-streaming `831fff0` (`a-baseline-831fff0.mjs`, requiring `FLASHMATH_BASELINE_REACT`), full-prefix partial re-parse (`b-partial-batch.mjs`), and incremental `createReactStreamParser` (`c-incremental.mjs`), plus synthetic calibration adapters (`cal-noop.mjs`, `cal-const-small.mjs`, `cal-const.mjs`, `cal-linear.mjs`, `cal-quad.mjs`). `batch-ab.mjs` runs interleaved fresh-process A/B checks for the default batch APIs, `browser-measure.mjs` measures real Chromium per-step timing and DOM node churn via `test/fixtures/streaming/replay.mjs`, `browser-geometry.mjs` measures Chromium DOM bounding-box stability (`NODE_ENV=production node bench/streaming/browser-geometry.mjs --out bench/streaming/evidence-p4b/geometry`), and `diagnose-p4.mjs` records extended scaling and V8 `--cpu-prof` breakdowns.

- `evidence-p4/` stores the pre-optimization baseline record (`f25fb47`, calibrated on Node `v26.12.1` and `v22.23.3`) and `evidence-p4/REPORT.md`.
- `evidence-p4b/` stores the post-optimization & P4b-fix2 measurements and full before/after comparison (`evidence-p4b/REPORT.md`). After P4b / P4b-fix2 (`src/react.ts`, `src/output.ts`, `src/stream-react.ts`):
  - Default batch APIs (`mathMLForOutput(native,raw)` on pre-lowered ASTs, `mathMLAstToReact`, `parseToReact`) match or beat `831fff0` across the measured `corpus12` and `mixedLong` suites on both Node 26 and Node 22 with identical checksums.
  - Incremental `createReactStreamParser` runs 9.12x–18.98x faster than partial batch `B` on `mixed-long` / `denominator-long` (`36.37x` on `mixed-256/token`, `63.83 ms` vs `2,321.13 ms`); on `macro-long` (141 chars, `4,087` MathML elements and text leaves in the final batch output), `C`'s 6-repeat range stays strictly below `B`'s on Node 26 `token` (`8.00..10.14 ms` vs `11.00..15.42 ms`, no overlap), touches `B`'s boundary on Node 22 `token` (`C` max `11.000 ms` vs `B` min `10.999 ms`) and overlaps `B` on `1char` for both Node 26 and Node 22 (not reliably resolvable under 1 ms thread-CPU tick granularity in those three overlapping cells), and is slower than `B` on 9-step `macro-long/term`; and runs Chromium 561-step `mixed-long/token` in `234.1 ms` (`p50 0.400 ms`, `p95 0.600 ms`, `3.21x` faster than `B`, `5.66x` faster on steps 462–561) with identical DOM retention (`277,485` retained, `543` placeholder replacements, `59` removals, `0` merrors).
- To keep git-tracked evidence (`evidence-p4/` + `evidence-p4b/`) under 1.5 MB, git retains `REPORT.md`, `slopes.svg`, representative screenshots (`step-0100` A/C and `step-0561` C), compact JSON summaries (`summary-compact.json`, `batch-ab-*-summary.json`, `browser/summary.json`, `geometry/summary.json`), and diagnostic JSONs (`diag-*.json`). Large raw measurement files (`raw.jsonl.gz`, full `summary.json`, full `batch-ab-node*.json` with `rawRuns`, `node22-tests.txt`, `browser/steps-r1.json`, `diag-cpuprof-*.cpuprofile.gz`, and duplicate screenshots) are excluded from the repository and can be regenerated by the commands in `evidence-p4b/REPORT.md` and above.
