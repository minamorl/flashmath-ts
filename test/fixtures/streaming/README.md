# Chromium streaming replay

From the repository root, use the same dependencies and browser as CI:

```sh
pnpm install --frozen-lockfile
node scripts/build.mjs
npm ci --prefix test/fixtures/native-layout
node test/fixtures/native-layout/node_modules/playwright/cli.js install chromium --only-shell
node test/fixtures/streaming/replay.mjs test/fixtures/streaming/example.json test/fixtures/streaming/artifacts/baseline
```

Use a fresh output directory for each run. `chunks` are appended verbatim, `options`
go to the adapter, and `screenshotSteps` selects updates by their 1-based index.
The replay writes `trace.json` and the selected PNGs. Each input chunk triggers
one React commit in the same root. The page waits for fonts and a frame before
sampling geometry and advances after collecting any selected screenshot.

The optional third argument is a local browser-buildable module exporting
`createRenderer(options)`. The factory runs once per replay. Its returned
function receives `{chunk, prefix, step}` and synchronously returns a React node.
An incremental adapter can keep its session in the factory closure and consume
`chunk`. The default calls `parseToReact(prefix, options)` every time.

- `profiler` contains the React production profiling build's `onRender` values.
  `actualDurationMs` measures render work, and `commitTimeMs` is a timestamp.
  `flushSyncDurationMs` includes synchronous React rendering and committing.
  `adapterDurationMs` measures how long the adapter took to prepare the React node.
- `nodes` counts element and text nodes below the React root container. It
  matches live DOM references first. A vanished node and a fresh node at the
  same child-index path count as one replacement. Unmatched nodes count as
  removals or additions. A replacement records slot occupancy, without inferring
  that two nodes represent the same TeX token.
- `geometry` records viewport-relative rectangles in CSS pixels for matched
  elements. Each match includes its two paths and rectangles and the componentwise
  delta. Use `match: "retained"` to inspect movement of the same DOM element.
- `mathCount` and `merrorCount` come from the committed DOM. `consoleMessages`
  records browser console output for the whole run.

The controlled replay measures DOM identity and layout for its browser, fonts
and viewport. Profiler overhead and synchronous updates affect its timings.
