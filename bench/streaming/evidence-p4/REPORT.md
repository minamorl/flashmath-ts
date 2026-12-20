# flashmath-ts P4 Streaming Measurement Report

- **Verdict**: `PASS` (measurement complete; hypothesis **partially refuted** — incremental streaming cuts total CPU by ~7–8.7x on `mixed-long` and `denominator-long` and eliminates intermediate `merror`, but asymptotically stays $O(n^2)$ due to flat-sibling re-traversal, is slower than batch on `macro-long`, and P3 introduced a ~20–31% regression in batch `mathMLAstToReact` / ~10% in batch `parseToReact`)
- **Observed at**: `2026-12-17T03:34Z–03:59Z` (primary measurements) and `2026-12-17T04:12Z–04:14Z` (diagnostic `diagnose-p4.mjs`; `2026-12-17 12:34–13:14 JST`)
- **Baseline commit (A)**: `831fff0d43e630833911cffdb2d5966b708b4663` (built cleanly in `$TMPDIR/baseline-831fff0`, removed after measurement)
- **Measured commit (B, C)**: `f25fb470892d0d89d252acc3aa22ab48a869d5c5` (`src/`, `package.json`, `.github/`, version unchanged)
- **Host & Hardware**: `Linux 7.0.0-44-generic x86_64 / AMD Ryzen 5 3600 6-Core Processor (12 threads) / 92 GiB RAM`
- **Toolchains**: Node `v26.12.1`, Node `v22.23.3`, React `19.2.4` (`NODE_ENV=production`), Chromium `159.0.8154.6` (Playwright shell, React production profiling build)
- **Memory & Isolation**: Every Node command ran sequentially inside `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0` with no concurrent heavy jobs.
- **Follow-up (P4b)**: See [`../evidence-p4b/REPORT.md`](../evidence-p4b/REPORT.md) for the P4b performance fixes and before/after comparison.
- **Storage layout**: To keep git-tracked evidence (`evidence-p4/` + `evidence-p4b/`) under 1.5 MB, large raw archives (`raw.jsonl.gz`, full `summary.json`, full `batch-ab-node*.json` with `rawRuns`, `node22-tests.txt`, `browser/steps-r1.json`, `diag-cpuprof-*.cpuprofile.gz`, and duplicate browser screenshots) are archived outside the repository (regenerable with the commands in Section 6; filenames and SHA-256 digests are listed in the external-archive table below). Compact summaries (`summary-compact.json`, `batch-ab-*-summary.json`), `slopes.svg`, representative PNGs, and diagnostic JSONs remain in git.

## 7-Point Gate Summary

| # | Gate | Status | Evidence |
|---|---|---|---|
| 1 | Why not double? | PASS | Separate reproducible diagnostic run (`bench/streaming/diagnose-p4.mjs`, saved in `diag-scaling.json`, `diag-cpuprof-stream.json`, `diag-cpuprof-stream.cpuprofile.gz`) identified flat $O(n)$ sibling traversal in `createOutputLowerer` (20.80%, `441/2120`), Fragment forest/projector (15.57%, `330/2120`), GC (14.86%, `315/2120`), `computeSiblingKeys` (13.21%, `280/2120`), and `exposeSequence` (`reusedNodes` exact $4.0\times$ per doubling) as the dominant cost in `C`; `runTokens` is only 1.32%. For batch `mathMLAstToReact`, V8 `--cpu-prof` (`diag-cpuprof-batch-react.json`, `diag-cpuprof-batch-react.cpuprofile.gz`) isolated `contentAnchorStart` (11.15%) + `computeSiblingKeys` (6.74%) + `freshAnchorStart`/`isFencedInnerRow`/`freshSiblingStart` (3.28%) = 21.18% (`245/1157`). |
| 2 | Was it tuned? | PASS | All three engines (A, B, C) ran from minified `dist/react.js` builds with `NODE_ENV=production`, `react@19.2.4`, order-rotated interleaved repeats (`repeat=6, warmup=3` for streaming; `rounds=15` fresh processes for batch A/B; `repeats=3` interleaved for Chromium). |
| 3 | Did it break limits? | PASS | Batch `parseToReact` end-to-end slowdown (+9.8% to +11.4%) matches Amdahl's Law from `mathMLAstToReact` (~25% share × +20–31%) + `mathMLForOutput` (+14–21%). Extended `mixed-4..256` (`diag-scaling.json`) confirms `B/C` speedup plateaus at ~9.6–9.9x (`4.08x` wall time per doubling from 128 to 256 terms) rather than diverging. |
| 4 | Did it error? | PASS | `B` and `C` recorded `0` `merror` across all updates and all 9 cases. `A` emitted `merror` on 407/561 updates (`mixed-long/token`), 956/1274 (`mixed-long/1char`), 565/566 (`denominator-long/token`), 1283/1284 (`denominator-long/1char`), and 49/63 (`macro-long/token`) — making `A` appear artificially faster than `B` on partial prefixes. Batch A/B had 0 errors on every run. |
| 5 | Does it reproduce? | PASS | Streaming: 6 order-balanced repeats on both Node 26 and Node 22. Batch A/B: 15 interleaved fresh-process rounds on both Node 26 and Node 22. Chromium: 3 interleaved repeats. All raw JSONL files replay byte-identically into `summary.json` and `slopes.svg`. |
| 6 | Does it matter? | PASS | Measured both isolated parser/React CPU (Node) and real Chromium end-to-end step time including React reconciliation and DOM commit (`flushSync` + `Profiler.actualDurationMs`). |
| 7 | Did it even happen? | PASS | Verified `finalOutputNodes`, `finalMerrors=0`, `newElements`/`reusedElements`, batch output checksums (`3045==3045`, `44==44`, `193==193`, `202==202`, `992==992`), Chromium DOM counts (`finalDOM=992`, `consoleErrors=0`), and rendered screenshots (`step-0100`, `step-0280`, `step-0561`). |

---

## 1. Instrument Calibration (`calibration-node26/`, `calibration-node22/`)

Calibration ran 5 known-complexity adapters (`cal-noop`, `cal-const-small`, `cal-const`, `cal-linear`, `cal-quad`) on `mixed-{short,medium,long}` with `token` and `1char`, `--repeat 5 --warmup 2`, `NODE_ENV=production`.

### Findings on instrument precision and error band

1. **Linux 1,000 us tick quantization**: On this Linux kernel, `process.threadCpuUsage()` is quantized to ~1,000 us scheduler ticks (in raw calibration data, p10=999 us, p50=1,000 us among nonzero `cpuUserUs` samples).
   - **Noise floor (`cal-noop`)**: `0.00–2.08 us/update` on Node 26 (`mixed-long/token` 0.36 us/upd, `mixed-long/1char` 2.08 us/upd), `0.00–2.71 us/update` on Node 22.
   - **Sub-millisecond bias**: When a `short` stream's total CPU is `< 2 ms`, individual repeats quantize to `0` or `1000` us, adding up to `±0.18` slope bias (e.g., `cal-quad` `mixed/token` Node 26: `short` = 400 us `[0,0,1001,0,1001]` -> measured `2.162` vs analytical `1.981`, error `+0.181`) or causing `n=2` point dropout (e.g., `A` on `mixed/term` Node 26 where all 6 `mixed-short` repeats read `0 us`).
2. **First-workload cold-JIT bias**: `bench/streaming/run.mjs` executes `short` before `medium` and `long`.
   - On Node 26, `cal-const` (`short` = 10–21 ms) shows a `-0.046` to `-0.077` downward slope bias (`perUpd` drops from `312 us` on `short` to `238–251 us` on `medium`/`long`).
   - On Node 22 (V8 12.4), `cal-const` on the very first workload (`mixed-short/token`) stayed un-TurboFan'd (`1050 us/upd` vs `295 us/upd` on `medium`/`long`), giving `-0.449` slope at `--warmup 2` (and `-0.305` at `--warmup 5`); once warmed up on `mixed/1char`, Node 22 recovered exact slopes within `±0.014` (`cal-const` `+0.014`, `cal-linear` `+0.001`, `cal-quad` `+0.002`).
3. **Readable significance threshold**: Only slope differences exceeding **`±0.15`** (when `short >= 3 ms` and warmed up) or **`±0.25`** (when `short < 2 ms` or first-workload JIT applies) are treated as real scaling differences.

### Calibration Slope Table (`inputLength` axis; `per-update` / `total`)

| Adapter | Expected (`token` / `1char`) | Node 26 `token` | Node 26 `1char` | Node 22 `token` | Node 22 `1char` |
|---|---|---|---|---|---|
| `cal-noop` | floor (0 work) | n/a (`long` 0.36 us/upd) | 1.003 / 2.003 (n=2, `long` 2.08 us/upd) | n/a (`long` 1.43 us/upd) | -0.508 / 0.492 (`long` 0.64 us/upd) |
| `cal-const-small` (~12 us/upd) | 0.000 / 0.996 \| 0.000 / 1.000 | -0.063 / 0.933 | -0.066 / 0.934 | -0.521 / 0.475 (cold short) | -0.017 / 0.983 |
| `cal-const` (~250–300 us/upd) | 0.000 / 0.996 \| 0.000 / 1.000 | -0.077 / 0.918 | -0.046 / 0.954 | -0.449 / 0.547 (cold short) | 0.014 / 1.014 |
| `cal-linear` ($O(\text{prefix})$/upd) | 0.989 / 1.985 \| 0.996 / 1.996 | 0.921 / 1.917 | 0.957 / 1.957 | 0.975 / 1.971 | 0.996 / 1.996 |
| `cal-quad` ($O(\text{prefix}^2)$/upd) | 1.981 / 2.976 \| 1.993 / 2.993 | 2.162 / 3.157 (`short` 0.4 ms) | 2.005 / 3.005 | 1.873 / 2.868 (`short` 1.0 ms) | 1.996 / 2.996 |

- Load averages: Node 26 start `[9.87, 8.56, 8.83]` -> end `[13.28, 10.19, 9.38]`; Node 22 start `[14.83, 10.80, 9.61]` -> end `[16.14, 12.79, 10.50]`.

---

## 2. Three-Way Streaming Comparison (`streaming-node26/`, `streaming-node22/`)

Engines (all from built `dist/react.js`, `NODE_ENV=production`, 9 cases × 3 chunkers `token`/`1char`/`term`, `--repeat 6 --warmup 3`):
- **A (`A-831fff0-batch`)**: `831fff0` `parseToReact(prefix)` (pre-change; emits `merror` on incomplete TeX).
- **B (`B-f25fb47-partial`)**: `f25fb47` `parseToReact(prefix, { partial: true })` (full re-parse every update, 0 `merror`).
- **C (`C-f25fb47-stream`)**: `f25fb47` `createReactStreamParser().append(chunk)` (incremental, 0 `merror`).

Charts:
- `bench/streaming/evidence-p4/streaming-node26/slopes.svg`
- `bench/streaming/evidence-p4/streaming-node22/slopes.svg`

### Log-Log Slopes (`token` and `1char`, Node 26 / Node 22)

Format: `inputLength (perUpd / total)` | `finalOutputNodes (perUpd / total)`.

| Family / Chunker | Engine | Node 26 vs `inputLength` | Node 26 vs `finalOutputNodes` | Node 22 vs `inputLength` | Node 22 vs `finalOutputNodes` |
|---|---|---|---|---|---|
| `mixed / token` | A | 0.390 / 1.385 | 0.401 / 1.423 | 0.177 / 1.173 | 0.184 / 1.206 |
| `mixed / token` | B | 0.506 / 1.501 | 0.520 / 1.542 | 0.441 / 1.436 | 0.454 / 1.476 |
| `mixed / token` | C | 0.022 / 1.017 | 0.024 / 1.042 | 0.030 / 1.025 | 0.031 / 1.049 |
| `mixed / 1char` | A | 0.555 / 1.555 | 0.571 / 1.597 | 0.487 / 1.487 | 0.503 / 1.529 |
| `mixed / 1char` | B | 0.820 / 1.820 | 0.842 / 1.868 | 0.769 / 1.769 | 0.791 / 1.818 |
| `mixed / 1char` | C | 0.280 / 1.280 | 0.288 / 1.310 | 0.256 / 1.256 | 0.263 / 1.286 |
| `denominator / token` | A | 0.513 / 1.503 | 0.516 / 1.511 | 0.326 / 1.317 | 0.328 / 1.323 |
| `denominator / token` | B | 0.733 / 1.723 | 0.737 / 1.732 | 0.700 / 1.691 | 0.704 / 1.699 |
| `denominator / token` | C | 0.468 / 1.459 | 0.468 / 1.459 | -0.007 / 0.983 | -0.007 / 0.983 |
| `denominator / 1char` | A | 0.507 / 1.507 | 0.510 / 1.514 | 0.235 / 1.235 | 0.236 / 1.241 |
| `denominator / 1char` | B | 0.863 / 1.863 | 0.868 / 1.872 | 0.749 / 1.749 | 0.752 / 1.757 |
| `denominator / 1char` | C | 0.420 / 1.420 | 0.420 / 1.420 | 0.241 / 1.241 | 0.241 / 1.241 |
| `macro / token` | A | 1.503 / 2.506 | 0.427 / 0.694 | 0.595 / 1.598 | 0.190 / 0.457 |
| `macro / token` | B | 1.736 / 2.739 | 0.489 / 0.756 | 1.020 / 2.023 | 0.309 / 0.576 |
| `macro / token` | C | 2.430 / 3.432 | 0.680 / 0.945 | 1.296 / 2.299 | 0.374 / 0.640 |
| `macro / 1char` | A | 2.127 / 3.127 | 0.599 / 0.865 | 1.169 / 2.169 | 0.334 / 0.600 |
| `macro / 1char` | B | 2.189 / 3.189 | 0.612 / 0.878 | 1.521 / 2.521 | 0.432 / 0.697 |
| `macro / 1char` | C | 2.487 / 3.487 | 0.701 / 0.965 | 1.478 / 2.478 | 0.428 / 0.693 |

### Representative `-long` Points (mean over 6 repeats, with `median [min–max]` total CPU)

| Case / Chunker | Engine | Node 26 CPU/upd | Node 26 Total (med [min–max]) | Node 22 CPU/upd | Node 22 Total (med [min–max]) | Error updates | `newEl` / `reuseEl` / `slots` |
|---|---|---|---|---|---|---|---|
| `mixed-long / token` (L=1274, 561 upd) | A | 172.6 us | 96.86 ms (95.28 [76.1–126.3]) | 195.8 us | 109.83 ms (107.69 [86.8–143.2]) | 407/561 | 47,496 / 0 / 79,240 |
| `mixed-long / token` | B | 328.1 us | 184.08 ms (183.72 [172.4–201.6]) | 391.2 us | 219.47 ms (217.19 [200.3–253.2]) | 0/561 | 165,362 / 0 / 278,518 |
| `mixed-long / token` | C | **37.8 us** | **21.22 ms** (20.37 [18.9–25.0]) | **49.3 us** | **27.66 ms** (27.57 [20.2–37.4]) | 0/561 | 2,613 / 170,067 / 13,016 |
| `mixed-long / 1char` (L=1274, 1274 upd) | A | 155.4 us | 198.01 ms (197.99 [160.5–236.3]) | 241.9 us | 308.23 ms (283.75 [204.9–427.1]) | 956/1274 | 97,295 / 0 / 162,068 |
| `mixed-long / 1char` | B | 337.1 us | 429.51 ms (441.02 [367.8–466.4]) | 460.9 us | 587.20 ms (505.46 [470.4–833.1]) | 0/1274 | 375,094 / 0 / 631,706 |
| `mixed-long / 1char` | C | **43.7 us** | **55.65 ms** (56.15 [45.0–66.1]) | **54.5 us** | **69.42 ms** (72.37 [42.9–88.7]) | 0/1274 | 5,026 / 386,655 / 28,097 |
| `denominator-long / token` (L=1284, 566 upd) | A | 106.3 us | 60.16 ms (61.42 [53.4–64.7]) | 117.9 us | 66.71 ms (63.10 [59.6–87.8]) | 565/566 | 2,285 / 0 / 2,690 |
| `denominator-long / token` | B | 335.9 us | 190.13 ms (194.64 [172.5–196.7]) | 367.4 us | 207.93 ms (208.75 [188.3–232.8]) | 0/566 | 167,670 / 0 / 281,770 |
| `denominator-long / token` | C | **47.1 us** | **26.63 ms** (26.98 [23.0–31.8]) | **41.7 us** | **23.60 ms** (21.43 [20.7–31.5]) | 0/566 | 3,753 / 171,262 / 14,716 |
| `denominator-long / 1char` (L=1284, 1284 upd) | B | 398.2 us | 511.28 ms (506.38 [430.9–601.9]) | 380.7 us | 488.76 ms (472.54 [427.4–606.8]) | 0/1284 | 379,519 / 0 / 637,804 |
| `denominator-long / 1char` | C | **58.0 us** | **74.49 ms** (76.26 [47.6–98.5]) | **50.0 us** | **64.26 ms** (63.91 [52.0–78.3]) | 0/1284 | 7,589 / 388,545 / 31,945 |
| `macro-long / token` (L=141, M=4087/4376, 63 upd) | A | 287.9 us | 18.13 ms (13.99 [11.0–32.1]) | 198.0 us | 12.47 ms (12.61 [7.8–16.9]) | 49/63 | 6,843 / 0 / 13,511 |
| `macro-long / token` | B | 345.1 us | 21.74 ms (19.80 [16.2–29.8]) | 278.4 us | 17.54 ms (17.11 [13.0–22.0]) | 0/63 | 16,953 / 0 / 33,780 |
| `macro-long / token` | C | **547.6 us** | **34.50 ms** (31.35 [29.2–44.7]) | **294.3 us** | **18.54 ms** (17.44 [15.0–27.4]) | 0/63 | 9,711 / 9,562 / 10,628 |
| `macro-long / 1char` (L=141, 141 upd) | B | 313.8 us | 44.25 ms (42.20 [35.4–56.9]) | 252.7 us | 35.63 ms (34.04 [29.7–44.8]) | 0/141 | 34,459 / 0 / 68,636 |
| `macro-long / 1char` | C | **466.3 us** | **65.75 ms** (62.93 [52.0–96.3]) | **333.9 us** | **47.09 ms** (43.24 [39.7–57.3]) | 0/141 | 19,065 / 20,092 / 21,097 |

- Load averages: Node 26 start `[13.99, 13.03, 10.78]` -> end `[11.62, 12.52, 10.69]`; Node 22 start `[11.65, 12.51, 10.69]` -> end `[10.02, 12.03, 10.59]`.

### Hypothesis Check: Does $O(n^2)$ vs $O(n)$ Hold?

**No — asymptotically `C` is still $O(n^2)$ total ($O(n)$ per update), with an ~8–10x smaller constant factor on `mixed`/`denominator`, and slower than `B` on `macro-long`.**

Separate reproducible diagnostic stage-breakdown (`bench/streaming/diagnose-p4.mjs` -> `diag-scaling.json`, Node 26, wall time median of 5 runs after 3 warmups) extending `mixed/token` up to 256 terms (`L=5114`):

| Workload | `L` | `rootKids` | `C_ast` (`createStreamParser`) | `C_full` (`createReactStreamParser`) | `proj` share | `B_full` | `B/C` ratio | `C` `rereadChars` | `C` `createdNodes` | `C` `reusedNodes` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `mixed-4/token` | 74 | 11 | 0.26 ms | 0.50 ms | 47.1% | 1.25 ms | 2.51x | 114 | 117 | 188 |
| `mixed-16/token` | 314 | 49 | 2.01 ms | 3.77 ms | 46.5% | 18.54 ms | 4.92x | 523 | 472 | 3,374 |
| `mixed-64/token` | 1274 | 201 | 16.19 ms | 37.22 ms | 56.5% | 294.57 ms | 7.91x | 2,174 | 1,863 | 56,384 |
| `mixed-128/token` | 2550 | 402 | 38.36 ms | 113.04 ms | 66.1% | 1115.04 ms | 9.86x | 4,381 | 3,710 | 226,003 |
| `mixed-256/token` | 5114 | 809 | 155.31 ms | 461.77 ms | 66.4% | 4452.77 ms | 9.64x | 8,763 | 7,456 | 909,878 |
| `macro-long/token` | 141 | 2043 | 13.37 ms | 75.02 ms | 82.2% | 20.04 ms | 0.27x | 605 | 8,465 | 8,488 |

What dominates (confirmed by V8 `--cpu-prof` on `mixed-long/token` ×60, `2,120` samples, saved in `diag-cpuprof-stream.json` and `diag-cpuprof-stream.cpuprofile.gz`):
- TeX re-scanning (`rereadChars`) and new AST/React node creation (`createdNodes`, `newElements`) ARE strictly $O(n)$ (`reread / L = 1.71` across all sizes; `runTokens` is only **1.32%** of CPU).
- However, on every update the modified parent container (`<math>` or open denominator `<mrow>`) has a flat array of $O(n)$ direct children (`rootKids`). Re-assembling and traversing that flat sibling list dominates CPU (`reusedNodes` scales by exact `4.01x`–`4.03x` per doubling, and `C_full` scales `4.08x` from `mixed-128` to `mixed-256`):
  1. `createOutputLowerer` (`src/output.ts`: `k` 5.99% + `g` 5.52% + `a` 4.34% + `f` 2.97% + `ie` 0.99% + `w` 0.99%): **20.80%** self CPU (`441/2120`).
  2. Fragment forest & projector traversal (`m` `buildLevel` 2.83% + `r` `getCachedReact` 2.74% + `S` `resolveOrPush` 2.69% + `D` `matchesChunk` 2.36% + `p` `getOrCreateChunk` 2.03% + `P` `buildElementProps` 1.60% + `y` `project` 1.32%): **15.57%** self CPU (`330/2120`).
  3. `(garbage collector)`: **14.86%** CPU (`315/2120`).
  4. `computeSiblingKeys` (`src/stream-react.ts`, `W @ react.js`: allocates `new Set()` and hashes all $O(n)$ sibling keys every update): **13.21%** self CPU (`280/2120`).
  5. `createStreamParser` (`G` `append` 3.35% + `d` `exposeSequence` 2.08% + `unfinishedControl` 1.46% + `runTokens` 1.32% + `r` 1.27% + `s` 1.08% + `n` 1.04%): **11.60%** self CPU (`246/2120`).
- On `macro-long`, `rootKids` jumps to `2,043` in just 63/141 updates, so the higher per-child constant cost of `createProjector` + `createOutputLowerer` (`61.65 ms`, 82.2% of `C_full`) outweighs the modest parse reuse (`13.37 ms` vs `B_ast` `16.63 ms`).

---

## 3. Batch Path A/B Regression Check (`batch-ab-node26.json`, `batch-ab-node22.json`)

15 strictly interleaved fresh-process rounds (`A, B`, `B, A`, ...), `NODE_ENV=production`, ~120–200 ms thread CPU per sub-benchmark, verified 0 errors and identical output checksums across all runs.

### Thread CPU median `us/op` (IQR) and paired ratio `f25fb47 / 831fff0`

| Benchmark | Node 26 `831fff0` | Node 26 `f25fb47` | Node 26 diff / paired (slower/15) | Node 22 `831fff0` | Node 22 `f25fb47` | Node 22 diff / paired (slower/15) |
|---|---:|---:|---|---:|---:|---|
| `corpus12:parseToMathMLString` | 13.34 (2.03) | 12.31 (1.82) | -7.7% / 1.014x (9/15) | 16.00 (1.79) | 16.01 (2.63) | +0.0% / 1.060x (11/15) |
| `corpus12:parseToMathMLAst` | 9.12 (1.24) | 8.88 (0.89) | -2.7% / 1.049x (8/15) | 9.22 (1.31) | 10.20 (1.50) | +10.6% / 1.061x (9/15) |
| `corpus12:mathMLForOutput(native)` | 0.43 (0.09) | 0.52 (0.09) | +20.9% / 1.126x (13/15) | 0.46 (0.10) | 0.53 (0.10) | +14.5% / 1.165x (12/15) |
| `corpus12:mathMLAstToReact(native)` | 3.36 (0.57) | 4.13 (0.58) | **+23.0% / 1.211x (14/15, no IQR ovlp)** | 3.86 (0.75) | 4.20 (0.49) | +8.8% / 1.172x (12/15) |
| `corpus12:mathMLAstToReact(mathjax,prelowered)` | 2.78 (0.52) | 3.43 (0.48) | **+23.1% / 1.214x (14/15, no IQR ovlp)** | 3.25 (0.58) | 3.62 (0.56) | **+11.4% / 1.173x (13/15, no IQR ovlp)** |
| `corpus12:parseToReact(display)` | 12.58 (1.46) | 13.91 (1.55) | **+10.5% / 1.092x (13/15)** | 15.13 (2.29) | 15.30 (3.45) | +1.1% / 1.136x (11/15) |
| `mixedLong:parseToMathMLAst` | 492.06 (54.61) | 515.85 (73.55) | +4.8% / 1.000x (7/15) | 507.35 (62.05) | 498.99 (82.92) | -1.6% / 1.016x (9/15) |
| `mixedLong:mathMLForOutput(native)` | 21.82 (2.83) | 26.49 (3.51) | **+21.4% / 1.131x (14/15, no IQR ovlp)** | 21.62 (3.57) | 24.67 (3.74) | **+14.1% / 1.244x (14/15, no IQR ovlp)** |
| `mixedLong:mathMLAstToReact(native)` | 146.64 (27.09) | 175.47 (28.56) | **+19.7% / 1.209x (15/15, no IQR ovlp)** | 143.27 (16.71) | 186.66 (14.89) | **+30.3% / 1.310x (15/15, no IQR ovlp)** |
| `mixedLong:mathMLAstToReact(mathjax,prelowered)` | 132.52 (24.49) | 146.00 (28.13) | +10.2% / 1.160x (14/15) | 115.00 (20.98) | 162.00 (28.72) | **+40.9% / 1.314x (15/15, no IQR ovlp)** |
| `mixedLong:parseToReact(display)` | 631.24 (95.99) | 693.04 (134.54) | +9.8% / 1.122x (13/15) | 649.75 (146.45) | 723.75 (162.22) | +11.4% / 1.070x (10/15) |

- **Isolated cause of regression** (NOT fixed per scope):
  1. **Core parser & serializer (`parseToMathMLAst`, `toMathMLString`)**: No statistically significant regression on either Node 26 or Node 22.
  2. **`mathMLAstToReact` (P3 key computation, `src/react.ts` + `src/stream-react.ts`)**: Slowed by **+11% to +23%** on `corpus12` and **+20% to +41%** on `mixedLong` (14/15 to 15/15 rounds slower). V8 `--cpu-prof` on `f25fb47 mathMLAstToReact(mathjax, prelowered)` (`1,157` samples, saved in `diag-cpuprof-batch-react.json` and `diag-cpuprof-batch-react.cpuprofile.gz`) shows **21.18%** (`245/1157`) of CPU spent in the new key pipeline: `contentAnchorStart` (`z`, 11.15%, explicit stack frame objects + `WeakMap` lookups), `computeSiblingKeys` (`W`, 6.74%, string key allocations + array/Map), `freshAnchorStart` (`q`, 2.33%), `isFencedInnerRow` (`Q`, 0.78%), `freshSiblingStart` (`L`, 0.17%) — none of which existed in `831fff0`'s numeric key arithmetic.
  3. **`mathMLForOutput(native)` (`src/output.ts`)**: Slowed by **+14% to +21%** (12/15 to 14/15 rounds slower) due to the new `createOutputLowerer` / `needsNativeLowering` WeakMap-backed traversal. *(Methodological note: `parseToMathMLAst` defaults to `output: 'native'` and internally calls `mathMLForOutput`, so the original P4 `batch-ab-worker.mjs` passed already-lowered ASTs into `mathMLForOutput(native)` and measured the pre-scan no-op path (`a2 === a1`). P4b-fix1 updated `batch-ab-worker.mjs` to measure both raw pre-lowered `output: 'mathjax'` ASTs (`(native,raw)`) and already-lowered scans (`(native,alreadyLowered)`); see `../evidence-p4b/REPORT.md`.)*
  4. **End-to-end `parseToReact`**: Net **~+9–12%** slower (consistent with Amdahl's Law since `mathMLAstToReact` is ~25% of total `parseToReact` CPU).
- Load averages: Node 26 `[6.87, 10.52, 10.51]` -> `[6.97, 9.92, 10.30]`; Node 22 `[7.15, 9.85, 10.27]` -> `[7.65, 9.55, 10.14]`.

---

## 4. Node 22 Unit Tests (`node22-tests.txt`)

`v22.23.3`: `exit_code=0`, `tests 2631`, `pass 2625`, `fail 0`, `skipped 6`, `duration_ms 97994.3`, `maxrss_kb=426540`.

---

## 5. Real Browser Measurement (`browser/`)

Chromium `159.0.8154.6` / React `19.2.4` (production profiling), `mixed-long` / `token` (561 steps, 3 interleaved repeats, viewport 900×240, 0 console/page errors).

| Engine | Mean step (p50 / p95) | Adapter / FlushSync mean | Profiler actual mean | Late steps 462–561 (`total` / `flush` / `profAct`) | Total stream med [min–max] | `merror` steps | DOM `replaced` / `removed` / `retained` |
|---|---|---|---|---|---|---|---|
| `A-831fff0-batch` | 0.956 ms (0.600 / 2.600) | 0.388 / 0.569 ms | 0.180 ms | 1.179 / 0.653 / 0.225 ms | 536.5 ms [487.8–619.0] | 407/561 | 19,950 / 46,831 / 12,028 |
| `B-f25fb47-partial` | 1.228 ms (1.200 / 2.100) | 0.538 / 0.691 ms | 0.308 ms | 1.828 / 1.057 / 0.520 ms | 689.1 ms [680.0–750.4] | 0/561 | 543 / 59 / 277,485 |
| `C-f25fb47-stream` | **0.590 ms** (0.500 / 0.900) | **0.298 / 0.292 ms** | **0.064 ms** | **0.634 / 0.259 / 0.067 ms** | **331.0 ms** [310.6–345.0] | 0/561 | 543 / 59 / 277,485 |
| `C-f25fb47-StreamingMath` | **0.602 ms** (0.500 / 0.900) | 0.014 / 0.591 ms* | 0.353 ms* | **0.708** / 0.691* / 0.490* ms | **338.0 ms** [321.8–370.7] | 0/561 | 543 / 59 / 277,485 |

*\*For `StreamingMath`, parsing runs inside the React component render phase, so parse time is included inside `flushSync` and `profiler.actualDurationMs` rather than `adapterDurationMs`.*

Key browser findings:
- **DOM retention**: Both `B` and `C` retain the exact same 277,485 DOM nodes with only 543 uncommitted-placeholder replacements and 59 removals across 561 steps (vs A's 19,950 replacements and 46,831 removals from `merror` thrashing and length-dependent keys).
- **React reconciliation speedup**: Across all 561 steps, `C` is **2.08x faster** end-to-end than `B` (`331.0 ms` vs `689.1 ms`). In the final 100 steps (largest formula, ~800–992 DOM nodes), `C` is **2.88x faster** total (`0.634 ms` vs `1.828 ms`), **4.08x faster** in `flushSync` (`0.259 ms` vs `1.057 ms`), and **7.76x faster** in React `Profiler.actualDurationMs` (`0.067 ms` vs `0.520 ms`).
- Screenshots verified visually: at step 100 (`...\sum_`), `A` displays `<merror>` (`Missing superscript or subscript argument`), while `B`, `C`, and `C-StreamingMath` produce byte-identical rendered MathML (`15,833` B at step 100, `22,668` B at step 280, `31,447` B at step 561).
- Load averages: start `[20.78, 15.15, 12.22]` -> end `[9.63, 10.35, 10.89]`.

---

## 6. Reproducible Commands & SHA-256 Checksums

All commands were executed sequentially under `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0`:

```bash
# Baseline build in TMPDIR (removed after measurement)
mkdir -p "$TMPDIR/baseline-831fff0" && git archive 831fff0d43e630833911cffdb2d5966b708b4663 | tar -x -C "$TMPDIR/baseline-831fff0"
(cd "$TMPDIR/baseline-831fff0" && pnpm install --frozen-lockfile --prefer-offline && node scripts/build.mjs)

# Calibration (Node 26 & Node 22)
NODE_ENV=production node bench/streaming/run.mjs measure --out bench/streaming/evidence-p4/calibration-node26 \
  --engine bench/streaming/adapters/cal-noop.mjs --engine bench/streaming/adapters/cal-const-small.mjs \
  --engine bench/streaming/adapters/cal-const.mjs --engine bench/streaming/adapters/cal-linear.mjs \
  --engine bench/streaming/adapters/cal-quad.mjs --case mixed-short --case mixed-medium --case mixed-long \
  --chunker token --chunker 1char --repeat 5 --warmup 2

# 3-way streaming comparison (Node 26 & Node 22)
NODE_ENV=production FLASHMATH_BASELINE_REACT="$TMPDIR/baseline-831fff0/dist/react.js" \
  node bench/streaming/run.mjs measure --out bench/streaming/evidence-p4/streaming-node26 \
  --engine bench/streaming/adapters/a-baseline-831fff0.mjs \
  --engine bench/streaming/adapters/b-partial-batch.mjs \
  --engine bench/streaming/adapters/c-incremental.mjs \
  --chunker token --chunker 1char --chunker term --repeat 6 --warmup 3

# Batch A/B regression check (Node 26 & Node 22)
NODE_ENV=production node bench/streaming/batch-ab.mjs \
  --baseline "$TMPDIR/baseline-831fff0/dist" --current ./dist --rounds 15 --scale 1 \
  --out bench/streaming/evidence-p4/batch-ab-node26.json

# Node 22 unit tests (run with Node v22.23.3 binary)
node --test \
  test/*.test.mjs test/packages/*.test.mjs scripts/ci-checks.test.mjs conformance/harness.test.mjs

# Chromium real-browser measurement
NODE_ENV=production node bench/streaming/browser-measure.mjs \
  --baseline "$TMPDIR/baseline-831fff0/dist/react.js" --out bench/streaming/evidence-p4/browser --repeats 3

# Separate diagnostic stage-breakdown & V8 --cpu-prof capture
NODE_ENV=production node bench/streaming/diagnose-p4.mjs --out bench/streaming/evidence-p4
```

### Repo-tracked files (`sha256sum -c` passes in any checkout)

```text
95d5c2ef40acb1a0e7ff6b99a073b14235cd938000776bb68b31f79b60c87f85  bench/streaming/evidence-p4/streaming-node26/summary-compact.json
d8dda2a0038bf0ae67ea95a3b5036888393f7babd397301107726b8dc6fb43bb  bench/streaming/evidence-p4/streaming-node26/slopes.svg
77df967556e6df879ac6c47eafbcedab411e795b520ce0bd011c18394189d281  bench/streaming/evidence-p4/streaming-node22/summary-compact.json
217c7b31539ce76ba8e0139a8dfb6ee2fd2599d391e2c5436d4d43e91f83d0b7  bench/streaming/evidence-p4/streaming-node22/slopes.svg
5a8287be97a5b010fa1c4d1511324de5e384a5e6f4256520f6863c4ae4950366  bench/streaming/evidence-p4/calibration-node26/summary-compact.json
7f3b4bb9e7039ffd5af12b9fa78ddc41fc9360d9848c94d7e62063ed8076cce9  bench/streaming/evidence-p4/calibration-node26/slopes.svg
a2bb5b61978a4d79862da7366219bddc18dee4b4ccd3886dd8ed86122c6d578a  bench/streaming/evidence-p4/calibration-node22/summary-compact.json
cfc9f701e9c03f6b526b606eb45c72bf37dd16243eadc682d68a0efacc178be6  bench/streaming/evidence-p4/calibration-node22/slopes.svg
4c2b048f7339653e8d1a93a32732f44b496f0e3ee5445999dfe48856d1c6cb4d  bench/streaming/evidence-p4/batch-ab-node26-summary.json
2098b1109e8cbc1a165b5ed93d2a4abf22f4b436f5e69ac5752f7daddbbc9209  bench/streaming/evidence-p4/batch-ab-node22-summary.json
fc743b51204a1533001da0e53965d4bd575d9585cf6b3e864885b24b0865ad83  bench/streaming/evidence-p4/browser/summary.json
233ad1c234ebbdcd08158969637c4f5bdfdcb5fcdec9532aa061dd64a5800c43  bench/streaming/evidence-p4/browser/A-831fff0-batch-step-0100.png
325190fb9089f9ea95d267a48ee84ac4763b630b9034b3757f61fe3c6da0427b  bench/streaming/evidence-p4/browser/C-f25fb47-stream-step-0100.png
ff1180ddf8d93cf41567426797a458a0d9c2bd4562bd0139b27d311ddb28633c  bench/streaming/evidence-p4/browser/C-f25fb47-stream-step-0561.png
8d1e18f5ba51d43b7d35c767aba3a241afda0e96719a127e3c3edc0dbe7619b5  bench/streaming/evidence-p4/diag-scaling.json
db07b1370c4bd34e63ceef6d1ebb400626a8a59bab6ab8b301b1fd8c8c47c1b2  bench/streaming/evidence-p4/diag-cpuprof-stream.json
f5173e8f91d5c6c8f4753c7f2586af309e3954086d1d77a4ed4be560b6689032  bench/streaming/evidence-p4/diag-cpuprof-batch-react.json
```

### External archived raw files (archived outside the repository; regenerable via commands above)

| Relative filename | SHA-256 |
|---|---|
| `p4/streaming-node26/summary.json` | `eddf86ddb06d765081f1be4620cedd2586bf7aa7793fb872ac6b50d5946a2a50` |
| `p4/streaming-node26/raw.jsonl.gz` | `616a5834f49b460554ab6222c2de5c0440e6885d5f93669d81980c1390a69487` |
| `p4/streaming-node22/summary.json` | `cff02216d779f96f59c8ebae793597754c08944de3a08582c47dfcd75d6f4016` |
| `p4/streaming-node22/raw.jsonl.gz` | `16483388dff96b5ab6b3c08ded1cc08ed45110f254dc045c7f77209120d0e74e` |
| `p4/calibration-node26/summary.json` | `954bca1e292cfccc7c31038d50f1bdc985171d359e8eae6692b7317c716a6786` |
| `p4/calibration-node26/raw.jsonl.gz` | `a7c7b8a9ff332515212616a61aa89582973647c5760b5b28e188d391cf3c15ab` |
| `p4/calibration-node22/summary.json` | `c05e585d353b4f8d8e08561ba1962db72e935b3733a5098237198712a8113f31` |
| `p4/calibration-node22/raw.jsonl.gz` | `73b7ac4929ec08992cf478347dd9788ada941d07a3a86996a24323122c9d5faf` |
| `p4/batch-ab-node26.json` | `0386b0c0f80944aefe8d22e8affcc20951041b2b4762af476c910b92f9d20ccf` |
| `p4/batch-ab-node22.json` | `f6d60a925f7fd70e3d67cb5b5377cd1a9ad72763ac73441869c3d50a8d1a2f9c` |
| `p4/node22-tests.txt` | `3adc2dc858d2ed98e378b043bd8f2f65593043f81233bdbb03ce4615110d9bf7` |
| `p4/browser/steps-r1.json` | `b1d246a8bec4d304e031efa82e6113e20cf2bda9e0f329f5db164522e14db9d7` |
| `p4/diag-cpuprof-stream.cpuprofile.gz` | `996bba198cc63406577ba5b565909fd62fa2b7b45a306ecbeb92405ffe53dea3` |
| `p4/diag-cpuprof-batch-react.cpuprofile.gz` | `c39ade962eaabc428d6459f55b22581228bf03c73c5ccc78ef5fef53d92afd3d` |
