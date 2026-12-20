/**
 * Real-Chromium DOM geometry stability benchmark for streaming MathML updates.
 *
 * Compares full-prefix batch partial re-parsing (`B-batch-partial`:
 * `parseToReact(prefix, { ...options, partial: true })`) against incremental
 * streaming (`C-streaming`: `createReactStreamParser(options)`) using the
 * repository's streaming browser replay harness (`test/fixtures/streaming/replay.mjs`,
 * `client.mjs`, `parse-to-react.mjs`, `react-stream-parser.mjs`).
 *
 * Usage:
 *   NODE_ENV=production node bench/streaming/browser-geometry.mjs --out bench/streaming/evidence-p4b/geometry
 *
 * Classification rules for retained DOM elements on every update after mount
 * (`EPS = 0.05` px sub-pixel rounding tolerance on `getBoundingClientRect()` deltas
 * `dx`, `dy`, `dw`, `dh`):
 *
 * - `retainedZeroMove`:
 *     `|dx| <= EPS && |dy| <= EPS && |dw| <= EPS && |dh| <= EPS`.
 * - Expected movements (evaluated in the exact order below):
 *   1. `retainedContainerGrow`:
 *        Root `<math>` (`/0`), the open fraction `<mfrac>` (`/0/0`) and open
 *        denominator `<mrow>` (`/0/0/1`) in `denominator-*`, or any MathML
 *        container (`math`, `mfrac`, `mrow`, `msqrt`, `msup`, `msub`, `msubsup`,
 *        `munder`, `mover`, `munderover`) whose width or height changes
 *        (`|dw| > EPS || |dh| > EPS`) as children grow.
 *   2. `retainedNumeratorCenter`:
 *        In `denominator-*`, the numerator (`/0/0/0`) shifting horizontally
 *        above the widening denominator while preserving width, height, and
 *        vertical offset relative to `<math>`
 *        (`|dw| <= EPS && |dh| <= EPS && |dy - mathDy| <= EPS`).
 *   3. `retainedUniformBaselineY` / `retainedPureCenteringX`:
 *        A retained element whose size is unchanged (`|dw| <= EPS && |dh| <= EPS`)
 *        and whose displacement matches the earliest retained committed leaf
 *        anchor (`mi`, `mn`, `mo`, excluding `/0/0/0` in `denominator-*`) within
 *        `EPS` (`|dx - anchorDx| <= EPS && |dy - anchorDy| <= EPS`):
 *        - `retainedUniformBaselineY` if `|dy| > EPS` (uniform vertical baseline
 *          shift when a taller construct such as `\frac` or `\sqrt` arrives);
 *        - `retainedPureCenteringX` otherwise (whole display-mode formula
 *          re-centering horizontally as its width grows; 0 for inline mode).
 *   4. `retainedTrailingOpenShift`:
 *        An element inside the still-growing trailing top-level item or its
 *        immediate boundary (`topIdx >= maxTopIdx - 1` within `/0/*` or, for
 *        `denominator-*`, within `/0/0/1/*`).
 * - `retainedUnexpected` (unexplained movement):
 *     Any retained element not covered by the rules above — i.e., a committed
 *     non-trailing element whose bounding box changes size or moves relative to
 *     the committed anchor without belonging to a growing container, centered
 *     numerator, or trailing open construct.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cases, chunksFor } from './cases.mjs';
import { replayStreaming } from '../../test/fixtures/streaming/replay.mjs';

const fixtureDir = fileURLToPath(new URL('../../test/fixtures/streaming', import.meta.url));
const EPS = 0.05;
const LEAF_TAGS = new Set(['mi', 'mn', 'mo']);
const CONTAINER_TAGS = new Set([
  'math',
  'mfrac',
  'mrow',
  'msqrt',
  'msup',
  'msub',
  'msubsup',
  'munder',
  'mover',
  'munderover',
]);

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    out: { type: 'string' },
  },
});

if (!values.out) {
  throw new Error('Usage: node bench/streaming/browser-geometry.mjs --out OUT_DIR');
}
if (!process.env.TMPDIR) {
  throw new Error('TMPDIR must be set');
}

function analyzeTrace(updates, caseId) {
  let retainedPairs = 0;
  let replacedPairs = 0;
  let removedNodes = 0;
  let merrorSteps = 0;

  let retainedZeroMove = 0;
  let retainedPureCenteringX = 0;
  let retainedUniformBaselineY = 0;
  let retainedContainerGrow = 0;
  let retainedNumeratorCenter = 0;
  let retainedTrailingOpenShift = 0;
  let retainedUnexpected = 0;

  const unexpectedSamples = [];
  const maxAbs = { dx: 0, dy: 0, dw: 0, dh: 0, relAnchorDx: 0, relAnchorDy: 0 };
  const isDenom = caseId.startsWith('denominator');

  for (let s = 0; s < updates.length; s++) {
    const u = updates[s];
    if (u.merrorCount > 0) merrorSteps++;
    if (s === 0) continue;
    removedNodes += u.nodes.removed;

    const mathG = u.geometry.find((g) => g.before.path === '/0' && g.before.tag === 'math');
    const mathDx = mathG ? mathG.delta.x : 0;
    const mathDy = mathG ? mathG.delta.y : 0;

    const anchor = u.geometry.find(
      (g) =>
        g.match === 'retained' &&
        LEAF_TAGS.has(g.before.tag) &&
        !(isDenom && g.before.path === '/0/0/0'),
    ) ?? null;
    const anchorDx = anchor ? anchor.delta.x : mathDx;
    const anchorDy = anchor ? anchor.delta.y : mathDy;

    let maxTopIdx = -1;
    for (const g of u.geometry) {
      const parts = g.before.path.split('/').filter(Boolean);
      if (!isDenom && parts.length >= 2 && parts[0] === '0') {
        const idx = Number(parts[1]);
        if (idx > maxTopIdx) maxTopIdx = idx;
      } else if (isDenom && parts.length >= 4 && parts[0] === '0' && parts[1] === '0' && parts[2] === '1') {
        const idx = Number(parts[3]);
        if (idx > maxTopIdx) maxTopIdx = idx;
      }
    }

    for (const g of u.geometry) {
      if (g.match === 'replaced') {
        replacedPairs++;
        continue;
      }
      retainedPairs++;
      const { x: dx, y: dy, width: dw, height: dh } = g.delta;
      if (Math.abs(dx) > maxAbs.dx) maxAbs.dx = Math.abs(dx);
      if (Math.abs(dy) > maxAbs.dy) maxAbs.dy = Math.abs(dy);
      if (Math.abs(dw) > maxAbs.dw) maxAbs.dw = Math.abs(dw);
      if (Math.abs(dh) > maxAbs.dh) maxAbs.dh = Math.abs(dh);

      const movedAbs = Math.abs(dx) > EPS || Math.abs(dy) > EPS || Math.abs(dw) > EPS || Math.abs(dh) > EPS;
      if (!movedAbs) {
        retainedZeroMove++;
        continue;
      }

      const relMathDy = dy - mathDy;
      const relAnchorDx = dx - anchorDx;
      const relAnchorDy = dy - anchorDy;

      const isContainer = CONTAINER_TAGS.has(g.before.tag);
      const parts = g.before.path.split('/').filter(Boolean);
      const isRootOrOpenDenom =
        g.before.path === '/0' || (isDenom && (g.before.path === '/0/0' || g.before.path === '/0/0/1'));
      const isDenomNumerator = isDenom && g.before.path === '/0/0/0';
      const topIdx =
        !isDenom && parts.length >= 2
          ? Number(parts[1])
          : isDenom && parts.length >= 4 && parts[2] === '1'
            ? Number(parts[3])
            : -1;
      const isInTrailing = topIdx >= 0 && topIdx >= maxTopIdx - 1;

      if (isRootOrOpenDenom) {
        retainedContainerGrow++;
      } else if (isDenomNumerator && Math.abs(dw) <= EPS && Math.abs(dh) <= EPS && Math.abs(relMathDy) <= EPS) {
        retainedNumeratorCenter++;
      } else if (
        Math.abs(relAnchorDx) <= EPS &&
        Math.abs(relAnchorDy) <= EPS &&
        Math.abs(dw) <= EPS &&
        Math.abs(dh) <= EPS
      ) {
        if (Math.abs(dy) > EPS) retainedUniformBaselineY++;
        else retainedPureCenteringX++;
      } else if (isInTrailing) {
        retainedTrailingOpenShift++;
      } else if (isContainer && (Math.abs(dw) > EPS || Math.abs(dh) > EPS)) {
        retainedContainerGrow++;
      } else {
        retainedUnexpected++;
        if (Math.abs(relAnchorDx) > maxAbs.relAnchorDx) maxAbs.relAnchorDx = Math.abs(relAnchorDx);
        if (Math.abs(relAnchorDy) > maxAbs.relAnchorDy) maxAbs.relAnchorDy = Math.abs(relAnchorDy);
        if (unexpectedSamples.length < 10) {
          unexpectedSamples.push({
            step: u.step,
            chunk: u.chunk,
            path: g.before.path,
            tag: g.before.tag,
            delta: { dx: +dx.toFixed(2), dy: +dy.toFixed(2), dw: +dw.toFixed(2), dh: +dh.toFixed(2) },
            relAnchor: { dx: +relAnchorDx.toFixed(2), dy: +relAnchorDy.toFixed(2) },
            mathDelta: { dx: +mathDx.toFixed(2), dy: +mathDy.toFixed(2) },
          });
        }
      }
    }
  }

  return {
    steps: updates.length,
    merrorSteps,
    retainedPairs,
    replacedPairs,
    removedNodes,
    breakdown: {
      retainedZeroMove,
      retainedPureCenteringX,
      retainedUniformBaselineY,
      retainedContainerGrow,
      retainedNumeratorCenter,
      retainedTrailingOpenShift,
      retainedUnexpected,
    },
    maxAbs: {
      dx: +maxAbs.dx.toFixed(2),
      dy: +maxAbs.dy.toFixed(2),
      dw: +maxAbs.dw.toFixed(2),
      dh: +maxAbs.dh.toFixed(2),
      relAnchorDx: +maxAbs.relAnchorDx.toFixed(2),
      relAnchorDy: +maxAbs.relAnchorDy.toFixed(2),
    },
    unexpectedSamples,
  };
}

const workloads = [
  { id: 'mixed-long-display', caseId: 'mixed-long', chunker: 'token', options: { display: true } },
  { id: 'denominator-long-display', caseId: 'denominator-long', chunker: 'token', options: { display: true } },
  { id: 'mixed-medium-inline', caseId: 'mixed-medium', chunker: 'token', options: { display: false } },
];

const adapters = [
  { id: 'B-batch-partial', file: 'parse-to-react.mjs', extraOpts: { partial: true } },
  { id: 'C-streaming', file: 'react-stream-parser.mjs', extraOpts: {} },
];

const outDir = resolve(values.out);
const tempDir = await mkdtemp(join(process.env.TMPDIR, 'flashmath-geometry-'));

try {
  await mkdir(outDir, { recursive: true });
  let chromiumVersion = null;
  let reactVersion = null;
  let viewport = null;
  const results = {};

  for (const w of workloads) {
    const c = cases.find((x) => x.id === w.caseId);
    const chunks = chunksFor(c, w.chunker);
    results[w.id] = {
      caseId: w.caseId,
      chunker: w.chunker,
      steps: chunks.length,
      options: w.options,
    };

    for (const adapter of adapters) {
      const runDir = join(tempDir, `${w.id}-${adapter.id}`);
      const trace = await replayStreaming({
        chunks,
        options: { ...w.options, ...adapter.extraOpts },
        screenshotSteps: [],
        outputDir: runDir,
        adapterPath: join(fixtureDir, adapter.file),
      });
      chromiumVersion = trace.chromium;
      reactVersion = trace.react;
      viewport = trace.viewport;

      results[w.id][adapter.id] = {
        consoleErrors: trace.consoleMessages.length,
        ...analyzeTrace(trace.updates, w.caseId),
      };
      await rm(runDir, { recursive: true, force: true });
    }
  }

  const summary = {
    ts: new Date().toISOString(),
    chromium: chromiumVersion,
    react: reactVersion,
    reactMode: 'production-profiling',
    viewport,
    epsPx: EPS,
    results,
  };

  await writeFile(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

  const totalSteps = workloads.reduce((s, w) => s + results[w.id].steps, 0);
  const cRetained = workloads.reduce((s, w) => s + results[w.id]['C-streaming'].retainedPairs, 0);
  const cUnexpected = workloads.reduce((s, w) => s + results[w.id]['C-streaming'].breakdown.retainedUnexpected, 0);
  const bUnexpected = workloads.reduce((s, w) => s + results[w.id]['B-batch-partial'].breakdown.retainedUnexpected, 0);

  console.log(
    `screen_run: Chromium ${chromiumVersion} / React ${reactVersion} (production profiling, viewport ${viewport.width}x${viewport.height}, EPS=${EPS}px); ${workloads.length} workloads (${totalSteps} steps total); C retained=${cRetained} unexpected=${cUnexpected}; B unexpected=${bUnexpected}`,
  );
  for (const w of workloads) {
    for (const adapter of adapters) {
      const r = results[w.id][adapter.id];
      const b = r.breakdown;
      console.log(
        `  ${w.id.padEnd(25)} ${adapter.id.padEnd(16)} steps=${r.steps} merror=${r.merrorSteps} retained=${r.retainedPairs} replaced=${r.replacedPairs} removed=${r.removedNodes} zero=${b.retainedZeroMove} expected=[X:${b.retainedPureCenteringX} Y:${b.retainedUniformBaselineY} grow:${b.retainedContainerGrow} num:${b.retainedNumeratorCenter} trail:${b.retainedTrailingOpenShift}] unexpected=${b.retainedUnexpected}`,
      );
    }
  }
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
