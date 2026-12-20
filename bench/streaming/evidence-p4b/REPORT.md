# flashmath-ts P4b / P4b-fix2 Streaming Performance & Correctness Report (Before / After P4)

- **Verdict**: `PASS` — All P4b performance goals and P4b-fix2 universal correctness criteria (including the narrowed sibling-key collision exception) are satisfied:
  1. **Batch paths match or beat `831fff0`** on both Node 26 and Node 22 across all 13 benchmarks (`src/output.ts` and `src/react.ts` unchanged since P4b-fix1), including real pre-lowered `output: 'mathjax'` ASTs (`corpus12:mathMLForOutput(native,raw)` `-19.9%` on both Node 26 and Node 22; `mixedLong:mathMLForOutput(native,raw)` `-49.1%` Node 26 / `-51.9%` Node 22; `mathMLAstToReact(native,raw)` `-12.4%` to `-41.7%`; `mathMLAstToReact(mathjax,prelowered)` `-12.4%` to `-26.8%`; `parseToReact(display)` `-8.2%` to `-18.3%`), with identical output checksums and 0 errors.
  2. **Incremental post-parse stages uphold universal output parity and Promise A under the narrowed exception**:
     - Closed Review 1 Bugs 1–4 (`src/output.ts`, `src/stream-react.ts`) and Review 2 Bug 5A/5B/5C (`staleGen` `ContainerProjectMemo` reusing dead `MultiKeyCache` elements), plus dead cached container reuse when `multiKeyEpoch > 0` (preserving `curStepFresh`/`curStepEls` same-step consistency).
     - Implemented collision-only iterative BFS maximum bipartite matching (`matchLiveKeys`) so whenever a conflict-free assignment exists mapping every Step-(t-1)-live child occurrence in a parent to one of its Step-(t-1) keys (e.g., `A` live with `{'0', '0:1'}`, `B` live with `{'0'}` -> `[A, B]` assigns `A -> '0:1'`, `B -> '0'`), every live occurrence keeps its `===` element and key, with zero overhead on collision-free steps.
     - On `mixed-long` and `denominator-long`, `C` runs **9.12x–18.98x faster than `B`** (improved **-37.9% to -73.4%** vs P4). On `macro-long`, `C` cuts CPU by **-47.4% to -74.8%** vs P4 on `token`/`1char`; in this run `C`'s 6-repeat range stays strictly below `B`'s on Node 26 `token` (`8.00..10.14 ms` vs `11.00..15.42 ms`, no overlap), touches `B`'s boundary on Node 22 `token` (`11.000 ms` vs `10.999 ms`), and overlaps `B` on `1char` for both Node 26 and Node 22 (in those 3 overlapping cells the gap is not reliably resolvable under Linux's 1 ms CPU tick granularity), while `C` is slower than `B` on 9-step `macro-long / term`.
     - In real Chromium (`mixed-long / token`, 561 steps, 3 repeats), `C-p4b-fix2-stream` measured **`234.1 ms`** (`[231.4–241.1]`, `p50 0.400 ms`, `p95 0.600 ms`, **3.21x faster than `B`** overall and **5.66x faster** on late steps 462–561) and `C-p4b-fix2-StreamingMath` measured **`241.2 ms`** (`[238.6–244.7]`), down from `331.0 ms` / `338.0 ms` in P4, with identical DOM retention (`277,485` retained, `543` placeholder replacements, `59` removals, `0` merrors).
  3. **Git-tracked evidence stays under 1.5 MB** (`evidence-p4/` + `evidence-p4b/` combined ~1.02 MB) with zero local absolute paths in git-tracked files and a repo-local `sha256sum -c` table.
- **Observed at**: `2026-12-20T07:51Z–08:01Z` (`2026-12-20 16:51–17:01 JST`, P4b-fix2 re-measurement; batch A/B carried forward verbatim from P4b-fix1 `2026-12-20T06:57Z–06:58Z` since `src/output.ts` and `src/react.ts` are byte-identical)
- **Pre-fix baseline (P4)**: `bench/streaming/evidence-p4/REPORT.md` (commit `f25fb470892d0d89d252acc3aa22ab48a869d5c5`)
- **Pre-streaming baseline (A)**: `831fff0d43e630833911cffdb2d5966b708b4663` (built cleanly in `$TMPDIR/baseline-831fff0`, removed after measurement)
- **Labeling note (P4b vs P4b-fix1 vs P4b-fix2)**: Prior P4b artifacts (2026-12-17) kept the label `"f25fb47"` (`B-f25fb47-partial`, `C-f25fb47-stream`, `C-f25fb47-StreamingMath`). Batch A/B summaries keep `"p4b-fix1"` (`src/output.ts` and `src/react.ts` unchanged). All re-measured P4b-fix2 streaming, diagnostic, and Chromium runs use explicit `p4b-fix2` labels (`B-p4b-fix2-partial`, `C-p4b-fix2-stream`, `C-p4b-fix2-StreamingMath`).
- **Modified source scope**: `src/react.ts`, `src/output.ts` (MathML output unchanged vs `831fff0`), `src/stream-react.ts` only (`src/stream.ts`, `parser`, `scanner`, `configuration`, `packages`, `src/index.ts`, `package.json`, `.github`, and version untouched).
- **Host & Hardware**: `Linux 7.0.0-44-generic x86_64 / AMD Ryzen 5 3600 6-Core Processor (12 threads) / 92 GiB RAM`
- **Toolchains**: Node `v26.12.1`, Node `v22.23.3`, React `19.2.4` (`NODE_ENV=production`), Chromium `159.0.8154.6` (Playwright shell, React production profiling build)
- **Memory & Isolation**: Every Node command ran sequentially inside `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0` with no concurrent heavy jobs.
- **Storage layout**: Git stores `REPORT.md`, `slopes.svg`, representative PNGs (`step-0100` A/C and `step-0561` C), compact JSON summaries (`summary-compact.json`, `batch-ab-*-summary.json`, `browser/summary.json`, `geometry/summary.json`, `diag-*.json`). Large raw files (`raw.jsonl.gz`, full `summary.json`, full `batch-ab-node*.json` with `rawRuns`, `node22-tests.txt`, `browser/steps-r1.json`, `diag-cpuprof-*.cpuprofile.gz`, and duplicate screenshots) are NOT stored in the repository; they can be regenerated directly with the commands in Section 6.

---

## 1. Batch A/B Comparison (`831fff0` vs P4 vs Prior P4b vs P4b-fix1/fix2)

`src/output.ts` and `src/react.ts` are unchanged since P4b-fix1; the 15-round interleaved fresh-process batch A/B measurements (`NODE_ENV=production`, `process.threadCpuUsage()` us/op median and IQR) carry forward unchanged. Every benchmark verified identical serialized/tree checksums between `831fff0` and `p4b-fix1` (`chk=true`, `0` errors), and independent output parity checks verified 0 XML/HTML mismatches across 2,635 conformance fixtures, 222 native cases, and 9 benchmark cases.

**Methodological note on `mathMLForOutput(native)` and `parseToMathMLAst`**:
- `parseToMathMLAst` defaults to `output: 'native'` and internally calls `mathMLForOutput` (`src/parser.ts`). Consequently, `mixedLong:parseToMathMLAst` improvements partly reflect `src/output.ts` optimization (in addition to host load differences across sessions).
- In the original P4 and prior P4b runs, `batch-ab-worker.mjs` constructed its AST inputs via `parseToMathMLAst(tex, { display: true, throwOnError: true })` (already lowered!) and passed them into `mathMLForOutput(ast, { output: 'native' })`, measuring only the pre-scan no-op path (`a2 === a1`).
- In P4b-fix1/fix2, `batch-ab-worker.mjs` builds raw pre-lowered ASTs via `{ display: true, throwOnError: true, output: 'mathjax' }` (asserting `corpusLoweredCount > 0` and `mixedLongLoweredAst !== mixedLongRawAst` so lowering is guaranteed to execute) and reports **both** `(native,raw)` (real lowering) and `(native,alreadyLowered)` (no-op scan comparable to prior P4/P4b).

### Node `v26.12.1` (`batch-ab-node26-summary.json`)

Load average: `[3.45, 3.74, 2.78]` -> `[4.85, 4.07, 2.94]`.

| Benchmark | P4 diff (`f25fb47/831fff0`) | Prior P4b diff | `831fff0` med (IQR) | Current med (IQR) | Diff | Paired med | IQR ovlp | Checksum |
|---|---:|---:|---:|---:|---:|---:|:---:|:---:|
| `corpus12:parseToMathMLString` | -7.7% (1.014x) | -3.6% (0.991x) | 13.03 (2.35) | **10.89** (0.92) | **-16.4%** | 0.837x | false (faster) | match |
| `corpus12:parseToMathMLAst` | -2.7% (1.049x) | +2.7% (1.017x) | 9.49 (1.59) | **7.82** (1.13) | **-17.6%** | 0.877x | true | match |
| **`corpus12:mathMLForOutput(native,raw)`** | *(not measured)* | *(not measured)* | 1.08 (0.26) | **0.87** (0.15) | **-19.9%** | **0.833x** | false (faster) | match |
| `corpus12:mathMLForOutput(native,alreadyLowered)` | +20.9% (1.126x) | -22.7% (0.789x) | 0.47 (0.09) | **0.30** (0.05) | **-35.7%** | **0.654x** | false (faster) | match |
| **`corpus12:mathMLAstToReact(native,raw)`** | +23.0% (1.211x)* | -16.4% (0.833x)* | 3.71 (0.32) | **3.14** (0.66) | **-15.2%** | **0.865x** | true | match |
| **`corpus12:mathMLAstToReact(mathjax,prelowered)`** | +23.1% (1.214x) | -14.9% (0.850x) | 2.50 (0.21) | **2.19** (0.49) | **-12.4%** | **0.874x** | true | match |
| **`corpus12:parseToReact(display)`** | +10.5% (1.092x) | -7.7% (0.939x) | 11.56 (1.12) | **10.53** (1.48) | **-8.9%** | **0.915x** | true | match |
| `mixedLong:parseToMathMLAst` | +4.8% (1.000x) | -9.8% (0.879x) | 429.38 (91.05) | **393.91** (50.53) | **-8.3%** | 0.878x | true | match |
| **`mixedLong:mathMLForOutput(native,raw)`** | *(not measured)* | *(not measured)* | 134.05 (34.91) | **68.17** (9.10) | **-49.1%** | **0.509x** | false (faster) | match |
| `mixedLong:mathMLForOutput(native,alreadyLowered)` | +21.4% (1.131x) | -20.6% (0.788x) | 21.32 (4.17) | **15.82** (2.33) | **-25.8%** | **0.736x** | false (faster) | match |
| **`mixedLong:mathMLAstToReact(native,raw)`** | +19.7% (1.209x)* | -27.5% (0.727x)* | 240.94 (23.54) | **161.05** (27.63) | **-33.2%** | **0.687x** | false (faster) | match |
| **`mixedLong:mathMLAstToReact(mathjax,prelowered)`** | +10.2% (1.160x) | -31.0% (0.675x) | 99.92 (8.01) | **77.99** (11.51) | **-21.9%** | **0.774x** | false (faster) | match |
| **`mixedLong:parseToReact(display)`** | +9.8% (1.122x) | -4.0% (0.968x) | 522.10 (21.21) | **462.80** (82.08) | **-11.4%** | **0.916x** | true | match |

### Node `v22.23.3` (`batch-ab-node22-summary.json`)

Load average: `[4.88, 4.16, 3.01]` -> `[3.82, 4.01, 3.03]`.

| Benchmark | P4 diff (`f25fb47/831fff0`) | Prior P4b diff | `831fff0` med (IQR) | Current med (IQR) | Diff | Paired med | IQR ovlp | Checksum |
|---|---:|---:|---:|---:|---:|---:|:---:|:---:|
| `corpus12:parseToMathMLString` | 0.0% (1.060x) | +3.0% (0.978x) | 15.18 (1.84) | **14.10** (1.93) | **-7.1%** | 0.948x | true | match |
| `corpus12:parseToMathMLAst` | +10.6% (1.061x) | -1.7% (0.983x) | 9.12 (0.93) | **8.44** (2.35) | **-7.5%** | 0.932x | true | match |
| **`corpus12:mathMLForOutput(native,raw)`** | *(not measured)* | *(not measured)* | 1.14 (0.15) | **0.92** (0.35) | **-19.9%** | **0.851x** | true | match |
| `corpus12:mathMLForOutput(native,alreadyLowered)` | +14.5% (1.165x) | -20.1% (0.821x) | 0.43 (0.07) | **0.32** (0.07) | **-25.7%** | **0.743x** | false (faster) | match |
| **`corpus12:mathMLAstToReact(native,raw)`** | +8.8% (1.172x)* | -16.1% (0.808x)* | 4.32 (0.43) | **3.78** (0.63) | **-12.4%** | **0.917x** | false (faster) | match |
| **`corpus12:mathMLAstToReact(mathjax,prelowered)`** | +11.4% (1.173x) | -20.5% (0.800x) | 2.90 (0.22) | **2.36** (0.30) | **-18.8%** | **0.826x** | false (faster) | match |
| **`corpus12:parseToReact(display)`** | +1.1% (1.136x) | -8.2% (0.919x) | 12.47 (1.63) | **11.45** (2.55) | **-8.2%** | **0.924x** | true | match |
| `mixedLong:parseToMathMLAst` | -1.6% (1.016x) | -17.3% (0.866x) | 446.39 (59.92) | **354.29** (80.21) | **-20.6%** | 0.831x | true | match |
| **`mixedLong:mathMLForOutput(native,raw)`** | *(not measured)* | *(not measured)* | 143.82 (28.82) | **69.16** (12.89) | **-51.9%** | **0.455x** | false (faster) | match |
| `mixedLong:mathMLForOutput(native,alreadyLowered)` | +14.1% (1.244x) | -9.5% (0.925x) | 20.99 (4.71) | **15.82** (2.00) | **-24.6%** | **0.748x** | false (faster) | match |
| **`mixedLong:mathMLAstToReact(native,raw)`** | +30.3% (1.310x)* | -30.4% (0.720x)* | 252.99 (38.78) | **147.57** (21.11) | **-41.7%** | **0.590x** | false (faster) | match |
| **`mixedLong:mathMLAstToReact(mathjax,prelowered)`** | +40.9% (1.314x) | -34.1% (0.676x) | 112.98 (12.43) | **82.65** (4.49) | **-26.8%** | **0.764x** | false (faster) | match |
| **`mixedLong:parseToReact(display)`** | +11.4% (1.070x) | -14.8% (0.871x) | 537.32 (47.95) | **438.73** (52.13) | **-18.3%** | **0.825x** | false (faster) | match |

*\*In P4 and prior P4b, `mathMLAstToReact(native)` also received already-lowered ASTs from default `parseToMathMLAst`. P4b-fix1/fix2 passes raw pre-lowered `output: 'mathjax'` ASTs (`corpusLoweredCount = 1/12` in `corpus12` and `mixedLong` lowered), measuring full lowering + React element construction.*

In `diag-cpuprof-batch-react.json` (`mathMLAstToReact(mathjax, prelowered)`), total samples fell from `1,157` (P4) and `504` (P4b-fix1) to **`467`** (P4b-fix2, **-59.6%** vs P4), with **0.00%** (`0/467`) in the P3 key pipeline.

---

## 2. 3-Way Streaming Comparison (P4 vs P4b-fix1 vs P4b-fix2)

Same 27-workload matrix (9 cases × `token`/`1char`/`term`, `--repeat 6 --warmup 3`, `NODE_ENV=production`, `process.threadCpuUsage()`, `0` merrors on `B` and `C` across all repeats).

- Node 26 (`streaming-node26/summary-compact.json`, `slopes.svg`): loadavg `[0.60, 0.89, 1.77]` -> `[0.79, 0.92, 1.76]`.
- Node 22 (`streaming-node22/summary-compact.json`, `slopes.svg`): loadavg `[1.07, 0.97, 1.77]` -> `[1.99, 1.20, 1.82]`.

### Long Cases: Total Thread CPU (ms, 6-repeat mean)

| Node | Workload | P4 `B` | P4 `C` | Fix1 `B` | Fix1 `C` | Fix2 `A` | Fix2 `B` | Fix2 `C` | Fix2 `B/C` | `C` P4 -> Fix2 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Node 26 | `mixed-long / token` | 184.08 | 21.22 | 136.04 | 9.33 | 83.44 | 148.39 | **10.14** | **14.63x** | **-52.2%** |
| Node 26 | `mixed-long / 1char` | 429.51 | 55.65 | 323.91 | 24.08 | 180.81 | 323.94 | **23.36** | **13.87x** | **-58.0%** |
| Node 26 | `denominator-long / token` | 190.13 | 26.63 | 136.10 | 11.95 | 60.97 | 151.28 | **16.53** | **9.15x** | **-37.9%** |
| Node 26 | `denominator-long / 1char` | 511.28 | 74.49 | 319.88 | 21.52 | 128.03 | 323.18 | **35.46** | **9.12x** | **-52.4%** |
| Node 26 | **`macro-long / token`** | 21.74 | 34.50 | 12.77 | 8.76 | 9.06 | 13.88 | **8.69** | **1.60x** | **-74.8%** |
| Node 26 | **`macro-long / 1char`** | 44.25 | 65.75 | 30.78 | 22.88 | 20.21 | 27.21 | **21.19** | **1.28x** | **-67.8%** |
| Node 26 | `macro-long / term` | 2.68 | 4.91 | 2.67 | 3.49 | 3.17 | 2.33 | **3.63** | **0.64x (C slower)** | -26.1% |
| Node 22 | `mixed-long / token` | 219.47 | 27.66 | 143.16 | 8.33 | 94.11 | 150.00 | **8.70** | **17.23x** | **-68.5%** |
| Node 22 | `mixed-long / 1char` | 587.20 | 69.42 | 342.56 | 19.56 | 213.20 | 349.93 | **18.44** | **18.98x** | **-73.4%** |
| Node 22 | `denominator-long / token` | 207.93 | 23.60 | 155.34 | 11.62 | 68.32 | 149.59 | **14.07** | **10.63x** | **-40.4%** |
| Node 22 | `denominator-long / 1char` | 488.77 | 64.26 | 346.48 | 31.63 | 147.00 | 340.12 | **26.30** | **12.93x** | **-59.1%** |
| Node 22 | **`macro-long / token`** | 17.54 | 18.54 | 13.98 | 11.07 | 10.38 | 13.55 | **9.75** | **1.39x** | **-47.4%** |
| Node 22 | **`macro-long / 1char`** | 35.63 | 47.09 | 28.53 | 23.17 | 21.22 | 26.41 | **24.26** | **1.09x** | **-48.5%** |
| Node 22 | `macro-long / term` | 4.33 | 4.50 | 3.64 | 4.00 | 4.54 | 4.60 | **6.39** | **0.72x (C slower)** | +42.0% |

### `macro-long` Repeat Distributions (Mean, Median, `[min..max]`, and Range Overlap)

| Node | Chunker | `B` mean / med `[min..max]` (ms) | `C` mean / med `[min..max]` (ms) | `B/C` (mean / med) | `B` vs `C` `[min..max]` overlap? |
|---|---|---|---|---:|:---:|
| Node 26 | `token` (63 upd) | 13.88 / 14.43 `[11.00..15.42]` | **8.69 / 8.50** `[8.00..10.14]` | 1.60x / 1.70x | No (`10.14 < 11.00`; overlapped in Fix1) |
| Node 26 | `1char` (141 upd) | 27.21 / 26.43 `[21.30..37.85]` | **21.19 / 20.30** `[16.95..29.85]` | 1.28x / 1.30x | **Yes** (`21.30 <= 29.85`) |
| Node 26 | `term` (9 upd) | **2.33 / 2.00** `[2.00..3.00]` | 3.63 / 3.50 `[3.00..4.78]` | **0.64x / 0.57x (C slower)** | **Yes** |
| Node 22 | `token` (63 upd) | 13.55 / 14.01 `[11.00..14.80]` | **9.75 / 9.82** `[8.86..11.00]` | 1.39x / 1.43x | **Yes** (boundary: `C` max `11.000` vs `B` min `10.999`) |
| Node 22 | `1char` (141 upd) | 26.41 / 25.71 `[20.97..33.77]` | **24.26 / 23.70** `[15.00..33.62]` | 1.09x / 1.09x | **Yes** (`20.97 <= 33.62`) |
| Node 22 | `term` (9 upd) | **4.60 / 5.00** `[3.00..5.63]` | 6.39 / 6.23 `[4.00..9.88]` | **0.72x / 0.80x (C slower)** | **Yes** |

Honest reading of `macro-long`:
- Compared to P4 (where `C` was 1.06x–1.59x slower than `B` on `macro-long`), P4b-fix2 cuts `C`'s `macro-long` CPU by **-47.4% to -74.8%** on `token`/`1char`.
- In this run, `C`'s 6-repeat `[min..max]` range lies strictly below `B`'s on Node 26 `token` (`8.00..10.14 ms` vs `11.00..15.42 ms`, no overlap; this cell had overlapped in P4b-fix1). On the other three `token`/`1char` cells — Node 22 `token` (touching at the boundary: `C` max `11.000 ms` vs `B` min `10.999 ms`) and `1char` on both Node 26 and Node 22 — the ranges overlap, so the `B` vs `C` gap is not reliably resolvable under Linux's 1 ms thread-CPU tick granularity in those three overlapping cells.
- On `macro-long / term` (only 9 updates, ~2–6 ms total), **`C` is slower than `B`** on both Node 26 (`3.63 ms` vs `2.33 ms`) and Node 22 (`6.39 ms` vs `4.60 ms`) because session/cache initialization overhead is not amortized across 9 steps.

### Log-Log Scaling Slopes (`per-update / total CPU` vs `inputLength`, short/medium/long)

| Node | Family / Chunker | P4 `C` slope | Fix1 `C` slope | Fix2 `B` slope | Fix2 `C` slope |
|---|---|---|---|---|---|
| Node 26 | `mixed / token` | 0.022 / 1.017 | -0.193 / 0.802 | 0.553 / 1.549 | **-0.276 / 0.720** |
| Node 26 | `mixed / 1char` | 0.280 / 1.280 | 0.046 / 1.046 | 0.589 / 1.589 | **-0.033 / 0.967** |
| Node 26 | `denominator / token` | 0.468 / 1.459 | 0.058 / 1.049 | 0.742 / 1.733 | **0.061 / 1.051** |
| Node 26 | `denominator / 1char` | 0.420 / 1.420 | -0.055 / 0.945 | 0.690 / 1.690 | **0.113 / 1.113** |
| Node 22 | `mixed / token` | 0.030 / 1.025 | -0.352 / 0.644 | 0.366 / 1.362 | **-0.290 / 0.706** |
| Node 22 | `mixed / 1char` | 0.256 / 1.256 | -0.208 / 0.792 | 0.636 / 1.636 | **-0.298 / 0.702** |
| Node 22 | `denominator / token` | -0.007 / 0.983 | -0.236 / 0.754 | 0.991 / 1.982 | **-0.072 / 0.918** |
| Node 22 | `denominator / 1char` | 0.241 / 1.241 | 0.130 / 1.130 | 0.829 / 1.829 | **-0.032 / 0.968** |

*(Negative short->long per-update slopes on fast runs reflect fixed session startup/JIT overhead dominating `short` ~1–2 ms total CPU.)*

---

## 3. Extended Scaling (`mixed-4..256`) and CPU Hotspots

Measured with `bench/streaming/diagnose-p4.mjs --out bench/streaming/evidence-p4b` (`NODE_ENV=production`, Node `v26.12.1`, wall-time median of 5 repeats after 3 warmups; loadavg `[1.83, 1.18, 1.81]` -> `[2.56, 1.45, 1.87]`, saved in `diag-scaling.json`).

| Workload | `L` | Root kids | P4 `C_full` | Fix1 `C_full` | Fix2 `C_ast` | Fix2 `C_full` (proj %) | Fix2 `B_full` | Fix2 `B/C` | `rereadChars` | `createdNodes` | `reusedNodes` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `mixed-4/token` | 74 | 11 | 0.50 ms | 0.36 ms | 0.19 ms | **0.42 ms** (55.2%) | 0.58 ms | 1.38x | 114 | 117 | 188 |
| `mixed-16/token` | 314 | 49 | 3.77 ms | 1.44 ms | 0.93 ms | **1.65 ms** (43.6%) | 9.08 ms | 5.50x | 523 | 472 | 3,374 |
| `mixed-64/token` | 1,274 | 201 | 37.22 ms | 10.17 ms | 5.71 ms | **11.39 ms** (49.8%) | 149.11 ms | 13.09x | 2,174 | 1,863 | 56,384 |
| `mixed-128/token` | 2,550 | 402 | 113.04 ms | 19.21 ms | 14.82 ms | **32.48 ms** (54.4%) | 590.95 ms | 18.19x | 4,381 | 3,710 | 226,003 |
| `mixed-256/token` | 5,114 | 809 | 461.77 ms | 65.59 ms | 31.25 ms | **63.83 ms** (51.0%) | 2,321.13 ms | **36.37x** | 8,763 | 7,456 | 909,878 |
| `macro-long/token` | 141 | 2,043 | 75.02 ms | 9.70 ms | 7.98 ms | **11.15 ms** (28.5%) | 13.42 ms | **1.20x** | 605 | 8,465 | 8,488 |

### Local Scaling Slopes (`log(t2/t1) / log(L2/L1)`)

| Interval | P4 `C_full` | Fix1 `C_full` | Fix2 `C_ast` | Fix2 `C_full` | Fix2 `proj` | Fix2 `B_full` |
|---|---:|---:|---:|---:|---:|---:|
| `mixed-64 -> 128` (`L`: 1,274 -> 2,550) | 1.60 | 0.92 | 1.37 | 1.51 | 1.64 | 1.98 |
| `mixed-128 -> 256` (`L`: 2,550 -> 5,114) | 2.02 | 1.76 | 1.07 | 0.97 | 0.88 | 1.97 |
| `mixed-64 -> 256` (`L`: 1,274 -> 5,114) | 1.81 | 1.34 | 1.22 | 1.24 | 1.26 | 1.98 |

### Scaling Observations & Remaining Hotspots

- **Practical speedup vs P4**: `mixed-64/token` dropped **3.27x** (`37.22 -> 11.39 ms`), `mixed-128/token` dropped **3.48x** (`113.04 -> 32.48 ms`), `mixed-256/token` dropped **7.23x** (`461.77 -> 63.83 ms`, **36.37x faster than `B`**), and `macro-long/token` dropped **6.73x** (`75.02 -> 11.15 ms`).
- **Per-interval variance and isolated projection scaling**: Five-repeat medians show substantial run-to-run variance on individual intervals (`mixed-128 -> 256` `C_full` was `1.76` in Fix1 vs `0.97` in Fix2; `mixed-64 -> 128` was `0.92` in Fix1 vs `1.51` in Fix2; `mixed-64 -> 256` was `1.34` in Fix1 vs `1.24` in Fix2). Measuring `createProjector.project` in isolation over pre-parsed AST sequences (`n = 64, 128, 256, 512`, median of 5 runs after 3 warmups) gave `13.98 ms`, `18.79 ms`, `44.43 ms`, `108.20 ms` (overall 64->512 slope `0.99`, with GC/sweep spikes up to `9.15 ms` at `n=256` and `19.56 ms` at `n=512`). Because the exact contribution of individual stages to the super-linear `64 -> 256` total slope was not isolated by controlled ablation, per-`n` measured times are reported directly without attributing the slope to a single module.
- **Top CPU hotspots (`diag-cpuprof-stream.json`, `mixed-long/token` ×60, total samples `751` vs `720` Fix1 and `2,120` P4)**:
  - `(garbage collector)`: **18.91%** (`142/751`)
  - `src/stream.ts` + `src/parser.ts` (untouched): `exposeSequence` (`d`, 4.93%, 37), `unfinishedControl` (4.53%, 34), `append` (`G`, 3.99%, 30), `runTokens` (3.06%, 23), `s` (2.26%, 17)
  - `src/output.ts` (`createOutputLowerer`): `resolveImmediateOrPush` (`k`, 4.39%, 33), `lower` (`E`, 2.93%, 22), `subtreeNeedsLowering` (`o`, 2.93%, 22), `setCached` (`s`, 2.13%, 16)
  - `src/stream-react.ts` (`createProjector`): `resolveOrPush` (`je`, 4.13%, 31), `finalizeContainer` (`pe`, 2.13%, 16), `project` (`lt`, 1.86%, 14), `assignAndProjectSmall` (`ot`, 1.86%, 14).

---

## 4. Source Changes Summary (`src/` Diffs)

Only the three permitted `src/` files were changed (`src/stream.ts` untouched):

1. **`src/react.ts`** (`mathMLAstToReact`, unchanged since P4b-fix1):
   - Restored `831fff0`-style integer keys `kid.start * (len + 1) + i` on the stateless batch path (eliminating `computeSiblingKeys`, `contentAnchorStart`, and per-call `WeakMap` allocations while keeping SSR HTML parity identical).
   - Mutated `frame.visited = true` in place and added a leaf fast-path to skip double stack push/pop and empty-array `splice`.
2. **`src/output.ts`** (`mathMLForOutput` & `createOutputLowerer`, MathML output unchanged vs `831fff0`, unchanged since P4b-fix1):
   - Batch `mathMLForOutput`: inlined pre-scan with indexed loops and early leaf skip, removed per-node array `.includes()` allocations, threaded `packageMark()`, inlined leaf completion, and mutated `job.done = true` in place.
   - Incremental `createOutputLowerer`: fixed Bug 3 (`needsPrefixMemo` no longer overwrites `prev.children` on `firstNeedsIdx` fast-hits) and Bug 4 (`lowerPrefixMemo` excludes child-rewriting `menclose` and verifies child-array identity/length before caching).
3. **`src/stream-react.ts`** (`buildElementProps`, `createProjector`, updated in P4b-fix2):
   - `buildElementProps`: replaced `Object.entries` with an indexed `Object.keys` loop.
   - `createProjector` (Bugs 1, 2, 5A/5B/5C, dead-container cache reuse, and narrowed exception fixed):
     - Single `reactCache: Map` and `containerMemo: Map` swept by an **exact live-tree copy-GC** at the end of `project(ast)` whenever `reactCache.size >= sweepThreshold` (`Math.max(2048, nextCache.size * 2)`).
     - `ContainerProjectMemo` tracks `ownerEl: ReactElement | null`, `lastGen`, and `multiKeyEpoch`. `isMemoLive(m)` verifies `m.lastGen === projectGen - 1` in O(1) or confirms `m.ownerEl ∈ prevLiveEls` when `m.lastGen < projectGen - 1`, rejecting memos from containers absent in Step `t-1` (closing Bug 5A/5B/5C). When `multiKeyEpoch > 0` and any dirty child in `[p, dirtyHi)` is in `reactCache`, memo reuse bails out to full-container matching over `[0, len)`.
     - When `multiKeyEpoch > 0`, dead cached containers (`!prevLiveEls.has(el)` and not freshly constructed in the current step via `curStepFresh`/`curStepEls`) are rebuilt rather than returned stale, preventing a resurrected container from exposing an outdated `MultiKeyCache` descendant.
     - Collision-only iterative BFS maximum bipartite matching (`matchLiveKeys`) runs in `assignAndProjectRange` and `assignAndProjectSmall` ONLY when greedy Pass 1 leaves at least one Step-(t-1)-live occurrence without a Step-(t-1)-live element, preserving all live nodes whenever a conflict-free assignment exists while keeping zero overhead on collision-free steps.
     - Kept integer-indexed `UsedKeySet`, `assignAndProjectSmall` (`<= 4` children), incremental radix-8 Fragment forest (`updateForest`/`updateLevel`), and `react/jsx-runtime` `jsx`/`jsxs` leaf projection.

---

## 5. Correctness, Regression & Fuzz Tests, Chromium Real-Browser, and Node 22 Verification

### Regression & Property/Fuzz Tests

- `test/streaming-projection.test.mjs`: `15/15 PASS` (regression tests for Review 1 Bugs 1–4, dead-vs-live resurrected key collision, post-collision primary promotion, Review 2 Bug 5A/5B/5C, dead cached container resurrection, and narrowed-exception maximum bipartite matching for small `[A, B]`, memoized `[A, pad..., B]`, and 3-hop augmenting chain `[A, B, C]`).
- `test/streaming-property.test.mjs`: `4/4 PASS` — exact per-parent maximum bipartite matching in `verifyPromiseA`, Bug 5A/5B/5C + Bug 6 + `[A, B]` patterns in `generateSyntheticSequence`, explicit `lowerer` `===` cache-identity check in `runSequenceOracle`. Calibrated verbatim against pre-fix2 `72872aec` (`src/stream-react.ts` snapshot in `$TMPDIR`: **FAILS** at default counts on `colliding seed=5003 step 20`, catching Bug 5 and greedy `[A, B]`), **PASSES** on fixed `src/stream-react.ts` (default `2,128` steps / `134,240` checks + `7,623` forest + `30,217` eviction; stress-tested up to `16` seeds × `250` steps = `17,216` steps / `1,433,350` checks + `2,500` eviction steps / `62,977` checks, 0 failures), and catches all 6 intentionally broken implementations (batch projector, no-op lowerer, corrupted SSR, duplicate sibling keys, mid-stream eviction loss, and non-caching lowerer).
- Node `v22.23.3` full test suite: `exit_code=0`, `tests 2643`, `pass 2637`, `fail 0`, `skipped 6`, `duration_ms 60637.9`, `maxrss_kb=432500`.

### Real Browser Benchmark (`browser/summary.json`, Chromium `159.0.8154.6` / React `19.2.4`, `mixed-long / token`, 561 steps, 3 repeats)

Load average: `[2.13, 1.41, 1.85]` -> `[2.10, 2.33, 2.17]`.

| Engine | P4 Total med | Fix1 Total med | Fix2 Total med [min–max] | Fix2 Mean step (p50 / p95) | Fix2 Adapter / FlushSync | Fix2 Late 100 steps (462–561: mean / p50 / p95) | `merror` steps | DOM `replaced` / `removed` / `retained` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `A-831fff0-batch` | 536.5 ms | 453.1 ms | 436.7 ms [423.6–442.7] | 0.778 ms (0.500 / 2.000) | 0.328 / 0.450 ms | 1.026 / 0.700 / 2.500 ms | 407/561 | 19,950 / 46,831 / 12,028 |
| `B-p4b-fix2-partial` | 689.1 ms | 744.3 ms* | 752.0 ms [740.1–772.7]* | 1.340 ms (1.100 / 2.900) | 0.480 / 0.860 ms | 2.090 / 1.700 / 4.000 ms | 0/561 | 96,102* / 63 / 181,922 |
| **`C-p4b-fix2-stream`** | 331.0 ms | 231.7 ms | **234.1 ms** [231.4–241.1] | **0.417 ms** (0.400 / 0.600) | **0.171 / 0.247 ms** | **0.369 / 0.400 / 0.600 ms** | 0/561 | **543 / 59 / 277,485** |
| **`C-p4b-fix2-StreamingMath`** | 338.0 ms | 242.8 ms | **241.2 ms** [238.6–244.7] | **0.430 ms** (0.400 / 0.600) | 0.011 / 0.419 ms | **0.366 / 0.300 / 0.600 ms** | 0/561 | **543 / 59 / 277,485** |

*\*In P4, batch `B` still ran P3's sticky/position key pipeline (`computeSiblingKeys`), which caused the +20–41% batch CPU regression. Restoring `831fff0`'s length-dependent integer keys in batch `mathMLAstToReact` recovered full batch speed while leaving streaming DOM retention to `C` (`createReactStreamParser` / `StreamingMath`), which ran in `234.1 ms` (**3.21x faster than `B`** overall and **5.66x faster** on the final 100 steps) with identical DOM retention (`277,485` retained, `543` placeholder replacements, `59` removals, `0` merrors, `0` console errors).*

Screenshot verification: Step 100 (`A` shows `<merror>`, `B`/`C-stream`/`C-StreamingMath` are byte-identical `325190fb...`), Step 280 (`1b7fea33...`, all 4 byte-identical), Step 561 (`ff1180dd...`, all 4 byte-identical).

### Real Browser Geometry Stability (`geometry/summary.json`, Chromium `159.0.8154.6` / React `19.2.4`, viewport `900×240`, `EPS = 0.05 px`)

Measured with `bench/streaming/browser-geometry.mjs` (`NODE_ENV=production`, React production profiling build via `test/fixtures/streaming/replay.mjs`) across three `token`-chunked workloads (`mixed-long` display, `denominator-long` display, and `mixed-medium` inline; 1,265 steps total) comparing `B-batch-partial` (`parseToReact` with `partial: true`) against `C-streaming` (`createReactStreamParser`).

**Movement classification rules for retained DOM elements after mount** (`getBoundingClientRect()` step-to-step deltas `dx, dy, dw, dh`, sub-pixel tolerance `EPS = 0.05 px`):
- **Zero movement (`retainedZeroMove`)**: `|dx| <= 0.05`, `|dy| <= 0.05`, `|dw| <= 0.05`, and `|dh| <= 0.05`.
- **Expected movement** (5 mutually exclusive categories evaluated in order):
  1. **Container growth (`retainedContainerGrow`)**: root `<math>` (`/0`), the open `<mfrac>` (`/0/0`) and open denominator `<mrow>` (`/0/0/1`) in `denominator-*`, or any MathML container (`math`, `mfrac`, `mrow`, `msqrt`, `msup`, `msub`, `msubsup`, `munder`, `mover`, `munderover`) whose width or height grows as children are added.
  2. **Numerator re-centering (`retainedNumeratorCenter`)**: in `denominator-*`, the numerator (`/0/0/0`) shifting horizontally above the widening denominator while preserving width, height, and vertical offset relative to `<math>`.
  3. **Display horizontal centering (`retainedPureCenteringX`)**: a retained element with unchanged width/height moving rigidly with the earliest retained committed leaf anchor (`mi`/`mn`/`mo`, excluding `/0/0/0` in `denominator-*`) horizontally (`|dy| <= 0.05`) as display-mode `<math>` re-centers (`0` in inline mode).
  4. **Uniform baseline shift (`retainedUniformBaselineY`)**: a retained element with unchanged width/height moving rigidly with the committed leaf anchor vertically (`|dy| > 0.05`) when a taller construct (e.g. `\frac` or `\sqrt`) changes overall formula ascent.
  5. **Trailing uncommitted construct (`retainedTrailingOpenShift`)**: an element inside the still-growing trailing top-level item or its immediate predecessor boundary (`topIdx >= maxTopIdx - 1` within `/0/*`, or `/0/0/1/*` for `denominator-*`).
- **Unexplained movement (`retainedUnexpected`)**: any retained element outside the categories above — i.e., a committed non-trailing element whose bounding box changes size or moves relative to the committed anchor without belonging to a growing container, centered numerator, or trailing open construct.

| Workload (steps) | Engine | `merror` steps | Retained pairs | Replaced pairs | Removed nodes | Zero move (`<=0.05px`) | Expected (center X / base Y / grow / num / trail) | Unexplained |
|---|---|---:|---:|---:|---:|---:|---|---:|
| `mixed-long` `display:true` (561) | `B-batch-partial` | 0 | 107,796 | 56,940 | 63 | 107,374 | X:336 / Y:17 / grow:9 / num:0 / trail:58 | **2** (`step 124, 456`) |
| `mixed-long` `display:true` (561) | **`C-streaming`** | 0 | **164,345** | **393** | 59 | 163,282 | X:869 / Y:34 / grow:9 / num:0 / trail:151 | **0** |
| `denominator-long` `display:true` (566) | `B-batch-partial` | 0 | 41,485 | 125,558 | 66 | 41,221 | X:32 / Y:28 / grow:133 / num:49 / trail:21 | **1** (`step 152`) |
| `denominator-long` `display:true` (566) | **`C-streaming`** | 0 | **166,621** | **423** | 64 | 164,497 | X:920 / Y:75 / grow:681 / num:295 / trail:153 | **0** |
| `mixed-medium` `display:false` (138) | `B-batch-partial` | 0 | 6,722 | 3,439 | 18 | 6,591 | X:0 / Y:37 / grow:82 / num:0 / trail:11 | **1** (`step 124`) |
| `mixed-medium` `display:false` (138) | **`C-streaming`** | 0 | **10,060** | **102** | 16 | 9,877 | X:0 / Y:65 / grow:82 / num:0 / trail:36 | **0** |
| **Total (1,265 steps)** | `B-batch-partial` | 0 | 156,003 | 185,937 | 147 | 155,186 | X:368 / Y:82 / grow:224 / num:49 / trail:90 (813) | **4** |
| **Total (1,265 steps)** | **`C-streaming`** | 0 | **341,026** | **918** | 139 | 337,656 | X:1,789 / Y:174 / grow:772 / num:295 / trail:340 (3,370) | **0** |

All `4` unexplained movements in `B-batch-partial` (`dx=-18 px, dy=-3 px, dw=+7 px, dh=+3 px`) occur when sibling-array growth shifts `mathMLAstToReact`'s array-length-dependent integer key `start * (len + 1) + i` onto a different `<mi>` sibling, causing React to reuse and jump the prior DOM element. `C-streaming` recorded `0` unexplained movements across all `341,026` retained pairs (`0` console errors across both engines).

---

## 6. Reproducible Commands & SHA-256 Checksums

All commands ran sequentially under `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0`:

```bash
# Baseline build in TMPDIR (removed after measurement)
mkdir -p "$TMPDIR/baseline-831fff0" && git archive 831fff0d43e630833911cffdb2d5966b708b4663 | tar -x -C "$TMPDIR/baseline-831fff0"
(cd "$TMPDIR/baseline-831fff0" && pnpm install --frozen-lockfile --prefer-offline && node scripts/build.mjs)

# Batch A/B regression check (Node 26 & Node 22; unchanged since P4b-fix1)
NODE_ENV=production node bench/streaming/batch-ab.mjs \
  --baseline "$TMPDIR/baseline-831fff0/dist" --current ./dist --label p4b-fix1 --rounds 15 \
  --out "$TMPDIR/batch-ab-node26.json"

# 3-way streaming comparison (Node 26 & Node 22)
NODE_ENV=production FLASHMATH_BASELINE_REACT="$TMPDIR/baseline-831fff0/dist/react.js" \
  node bench/streaming/run.mjs measure --out "$TMPDIR/streaming-node26" \
  --engine bench/streaming/adapters/a-baseline-831fff0.mjs \
  --engine bench/streaming/adapters/b-partial-batch.mjs \
  --engine bench/streaming/adapters/c-incremental.mjs \
  --chunker token --chunker 1char --chunker term --repeat 6 --warmup 3

# Extended scaling & V8 --cpu-prof
NODE_ENV=production node bench/streaming/diagnose-p4.mjs --out "$TMPDIR/diag"

# Chromium real-browser measurement
NODE_ENV=production node bench/streaming/browser-measure.mjs \
  --baseline "$TMPDIR/baseline-831fff0/dist/react.js" --out "$TMPDIR/browser" --repeats 3

# Chromium DOM geometry stability measurement
NODE_ENV=production node bench/streaming/browser-geometry.mjs \
  --out bench/streaming/evidence-p4b/geometry

# Node 22 full test suite (run with Node v22.23.3 binary)
/usr/bin/time -f "maxrss_kb=%M" node --test \
  test/*.test.mjs test/packages/*.test.mjs scripts/ci-checks.test.mjs conformance/harness.test.mjs
```

### Repo-tracked files (`sha256sum -c` passes in any checkout)

```text
e7f6397dda9bf4fd9b35ff5bd49861653e7d8556371574d89c58562bcd49038b  bench/streaming/evidence-p4b/streaming-node26/summary-compact.json
216f28f05ddaf97394e6463e038729755edebe37853fdfac82edb489885b8f0f  bench/streaming/evidence-p4b/streaming-node26/slopes.svg
7776e8c520b2d6a424efc032285192555f6bb4ed9eabb831f11a3f90b8cb6b9b  bench/streaming/evidence-p4b/streaming-node22/summary-compact.json
d617c75b090a7d2ac60c8bc2543c421e19dd172eb89a561f2468d62bd3c93eb8  bench/streaming/evidence-p4b/streaming-node22/slopes.svg
60e527e5911058dabd0d76aeb0f56812f78dcebf18c52f85a746796716314754  bench/streaming/evidence-p4b/batch-ab-node26-summary.json
bf6465e0f617cabbfc36c60b9901b800b91c4f807e947f0c88c5d85553e15ec9  bench/streaming/evidence-p4b/batch-ab-node22-summary.json
37bb5953631f4f119b33a34064c5ec597c553b3adfea26c7aacf0f087e909231  bench/streaming/evidence-p4b/browser/summary.json
301a167087dcdd72ca4efbc00472912b9eb231aa09ac06cf82ecaf7f43abb3e0  bench/streaming/evidence-p4b/geometry/summary.json
233ad1c234ebbdcd08158969637c4f5bdfdcb5fcdec9532aa061dd64a5800c43  bench/streaming/evidence-p4b/browser/A-831fff0-batch-step-0100.png
325190fb9089f9ea95d267a48ee84ac4763b630b9034b3757f61fe3c6da0427b  bench/streaming/evidence-p4b/browser/C-p4b-fix2-stream-step-0100.png
ff1180ddf8d93cf41567426797a458a0d9c2bd4562bd0139b27d311ddb28633c  bench/streaming/evidence-p4b/browser/C-p4b-fix2-stream-step-0561.png
85ddf34420693cf5d62a39f04f1b4bfa4c29a03392245573457e4a241eea009f  bench/streaming/evidence-p4b/diag-scaling.json
4e06031fb10e13e47e05f827e92c402f07c89fa3b5b65d3224851d9ffe1978f4  bench/streaming/evidence-p4b/diag-cpuprof-stream.json
d078528c10f3dffcc4d5dbde63d042355904ea127e9597d2987b1e7802924676  bench/streaming/evidence-p4b/diag-cpuprof-batch-react.json
```

### Non-repo raw measurement outputs (excluded from git; regenerable via commands above)

| Relative filename | SHA-256 |
|---|---|
| `p4b-fix2/streaming-node26/summary.json` | `2555050d8ce532df93daa80be5609c2fb9ed4cc54df1bc334991eadcd959483d` |
| `p4b-fix2/streaming-node26/raw.jsonl.gz` | `906088839766bf4228b0345ebf2ec329a61d267040782082b4f286898395a4fe` |
| `p4b-fix2/streaming-node22/summary.json` | `39fcdbfc2c6a925028ca9751921383acd516c36beca9b82b794b9745f29a66c1` |
| `p4b-fix2/streaming-node22/raw.jsonl.gz` | `62f3cbc90166cc57fd6b8202aaae4a7aeae9b7fb6ed18bd13effbad7e8a8c8c8` |
| `p4b-fix1/batch-ab-node26.json` | `c09f728f4686dae67f8e67ef1a3eba6961a73be4c5dfa75dd7d09ae31a1a3523` |
| `p4b-fix1/batch-ab-node22.json` | `4c90f297abb71c7076d477799382d255e7a4f453c608d2cf91586f935899c6d7` |
| `p4b-fix2/node22-tests.txt` | `41b46352bf85b986577ddce96b49463a0ddf43801bcc1702d177f853b53903df` |
| `p4b-fix2/browser/steps-r1.json` | `9ff58506367f940eaff25362e0ad05c7424032483921c5fe83cc3493f84e4cf0e` |
| `p4b-fix2/diag-cpuprof-stream.cpuprofile.gz` | `9012924c61eea96900923c632695c41a952ee38c8643248ea104fb5a00b261e8` |
| `p4b-fix2/diag-cpuprof-batch-react.cpuprofile.gz` | `ab37a5d2f9cc81f39850e80c1b9744cc2da1d3099f48e45972b8187cc5dc21d7` |
