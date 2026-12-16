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
