import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cases, chunksFor } from './cases.mjs';
import { replayStreaming } from '../../test/fixtures/streaming/replay.mjs';

const fixtureDir = fileURLToPath(new URL('../../test/fixtures/streaming', import.meta.url));

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    baseline: { type: 'string' },
    out: { type: 'string' },
    repeats: { type: 'string', default: '3' },
  },
});

if (!values.baseline || !values.out) {
  throw new Error('Usage: node bench/streaming/browser-measure.mjs --baseline PATH_TO_831fff0_REACT_JS --out OUT_DIR [--repeats 3]');
}
if (!process.env.TMPDIR) {
  throw new Error('TMPDIR must be set');
}

const repeats = Number(values.repeats);
const outDir = resolve(values.out);
const mixedLong = cases.find(c => c.id === 'mixed-long');
const chunks = chunksFor(mixedLong, 'token');
const screenshotSteps = [100, 280, chunks.length];

const tempDir = await mkdtemp(join(process.env.TMPDIR, 'flashmath-p4-browser-'));
const loadavgStart = loadavg();

function quantile(sorted, p) {
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function dist(vals) {
  const s = [...vals].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    count: s.length,
    sum,
    mean: sum / s.length,
    min: s[0],
    p50: quantile(s, 0.5),
    p95: quantile(s, 0.95),
    max: s[s.length - 1],
  };
}

try {
  const baselineAdapterPath = join(tempDir, 'a-baseline-831fff0.mjs');
  await writeFile(
    baselineAdapterPath,
    `import { parseToReact } from ${JSON.stringify(resolve(values.baseline))};\n` +
    `export function createRenderer(options) {\n` +
    `  return ({ prefix }) => parseToReact(prefix, options);\n` +
    `}\n`,
  );

  const configs = [
    {
      id: 'A-831fff0-batch',
      adapterPath: baselineAdapterPath,
      options: { display: true },
    },
    {
      id: 'B-p4b-fix2-partial',
      adapterPath: join(fixtureDir, 'parse-to-react.mjs'),
      options: { display: true, partial: true },
    },
    {
      id: 'C-p4b-fix2-stream',
      adapterPath: join(fixtureDir, 'react-stream-parser.mjs'),
      options: { display: true },
    },
    {
      id: 'C-p4b-fix2-StreamingMath',
      adapterPath: join(fixtureDir, 'streaming-math.mjs'),
      options: { display: true, doneOnStep: chunks.length },
    },
  ];

  await mkdir(outDir, { recursive: true });
  const runs = [];
  let chromiumVersion = null;
  let reactVersion = null;

  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (let idx = 0; idx < configs.length; idx++) {
      const cfg = configs[(repeat - 1 + idx) % configs.length];
      const runDir = join(tempDir, `${cfg.id}-r${repeat}`);
      const takeShots = repeat === 1 ? screenshotSteps : [];
      const trace = await replayStreaming({
        chunks,
        options: cfg.options,
        screenshotSteps: takeShots,
        outputDir: runDir,
        adapterPath: cfg.adapterPath,
      });
      chromiumVersion = trace.chromium;
      reactVersion = trace.react;

      if (repeat === 1) {
        for (const step of takeShots) {
          const fname = `step-${String(step).padStart(4, '0')}.png`;
          await copyFile(join(runDir, fname), join(outDir, `${cfg.id}-${fname}`));
        }
      }

      const updates = trace.updates;
      const afterMount = updates.slice(1);
      const adapterMs = updates.map(u => u.adapterDurationMs);
      const flushMs = updates.map(u => u.flushSyncDurationMs);
      const totalStepMs = updates.map(u => u.adapterDurationMs + u.flushSyncDurationMs);
      const profilerActualMs = updates.map(u => u.profiler.actualDurationMs);
      const profilerBaseMs = updates.map(u => u.profiler.baseDurationMs);

      const nodeTotals = {
        retained: afterMount.reduce((s, u) => s + u.nodes.retained, 0),
        replaced: afterMount.reduce((s, u) => s + u.nodes.replaced, 0),
        removed: afterMount.reduce((s, u) => s + u.nodes.removed, 0),
        added: afterMount.reduce((s, u) => s + u.nodes.added, 0),
        maxReplacedInStep: Math.max(...afterMount.map(u => u.nodes.replaced)),
        stepsWithReplacement: afterMount.filter(u => u.nodes.replaced > 0).length,
        stepsWithRemoval: afterMount.filter(u => u.nodes.removed > 0).length,
        finalNodes: updates.at(-1).nodes.current,
      };

      const merrorSteps = updates.filter(u => u.merrorCount > 0).length;
      const finalMerrors = updates.at(-1).merrorCount;
      const compactSteps = repeat === 1
        ? updates.map(u => ({
            step: u.step,
            inputLength: u.prefix.length,
            adapterDurationMs: Number(u.adapterDurationMs.toFixed(4)),
            flushSyncDurationMs: Number(u.flushSyncDurationMs.toFixed(4)),
            totalStepMs: Number((u.adapterDurationMs + u.flushSyncDurationMs).toFixed(4)),
            profilerActualMs: Number(u.profiler.actualDurationMs.toFixed(4)),
            nodes: u.nodes,
            mathCount: u.mathCount,
            merrorCount: u.merrorCount,
          }))
        : undefined;

      runs.push({
        engine: cfg.id,
        repeat,
        steps: updates.length,
        consoleMessages: trace.consoleMessages,
        merrorSteps,
        finalMerrors,
        nodeTotals,
        adapterMs: dist(adapterMs),
        flushMs: dist(flushMs),
        totalStepMs: dist(totalStepMs),
        profilerActualMs: dist(profilerActualMs),
        profilerBaseMs: dist(profilerBaseMs),
        compactSteps,
      });

      // Remove huge raw trace.json from tempDir promptly to keep TMPDIR lean
      await rm(runDir, { recursive: true, force: true });
    }
  }

  const loadavgEnd = loadavg();
  const byEngine = {};
  for (const cfg of configs) {
    const eruns = runs.filter(r => r.engine === cfg.id);
    const medOf = fn => {
      const vals = eruns.map(fn).sort((a, b) => a - b);
      return { median: quantile(vals, 0.5), min: vals[0], max: vals[vals.length - 1], values: eruns.map(fn) };
    };
    byEngine[cfg.id] = {
      repeats: eruns.length,
      steps: eruns[0].steps,
      consoleErrors: eruns.reduce((s, r) => s + r.consoleMessages.length, 0),
      merrorSteps: eruns[0].merrorSteps,
      finalMerrors: eruns[0].finalMerrors,
      nodeTotals: eruns[0].nodeTotals,
      totalStreamMs: medOf(r => r.totalStepMs.sum),
      meanStepMs: medOf(r => r.totalStepMs.mean),
      p50StepMs: medOf(r => r.totalStepMs.p50),
      p95StepMs: medOf(r => r.totalStepMs.p95),
      meanAdapterMs: medOf(r => r.adapterMs.mean),
      meanFlushSyncMs: medOf(r => r.flushMs.mean),
      meanProfilerActualMs: medOf(r => r.profilerActualMs.mean),
      totalAdapterMs: medOf(r => r.adapterMs.sum),
      totalFlushSyncMs: medOf(r => r.flushMs.sum),
    };
  }

  const summary = {
    ts: new Date().toISOString(),
    caseId: 'mixed-long',
    chunker: 'token',
    inputLength: mixedLong.parts.join('').length,
    steps: chunks.length,
    repeats,
    chromium: chromiumVersion,
    react: reactVersion,
    reactMode: 'production-profiling',
    viewport: { width: 900, height: 240 },
    screenshotSteps,
    loadavgStart,
    loadavgEnd,
    byEngine,
  };

  await writeFile(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  const stepTraces = Object.fromEntries(
    runs.filter(r => r.repeat === 1).map(r => [r.engine, r.compactSteps]),
  );
  await writeFile(join(outDir, 'steps-r1.json'), JSON.stringify(stepTraces) + '\n');

  console.log(`screen_run: Chromium ${chromiumVersion} / React ${reactVersion} (production profiling); mixed-long/token (${chunks.length} steps, ${repeats} interleaved repeats, viewport 900x240)`);
  for (const cfg of configs) {
    const e = byEngine[cfg.id];
    console.log(
      '  ' + cfg.id.padEnd(25) +
      ' meanStep=' + e.meanStepMs.median.toFixed(3) + 'ms (p50=' + e.p50StepMs.median.toFixed(3) + ' p95=' + e.p95StepMs.median.toFixed(3) + ')' +
      ' [adapter=' + e.meanAdapterMs.median.toFixed(3) + 'ms flush=' + e.meanFlushSyncMs.median.toFixed(3) + 'ms]' +
      ' total=' + e.totalStreamMs.median.toFixed(1) + 'ms [' + e.totalStreamMs.min.toFixed(1) + '..' + e.totalStreamMs.max.toFixed(1) + ']' +
      ' merrorSteps=' + e.merrorSteps + '/' + e.steps +
      ' replaced=' + e.nodeTotals.replaced + ' removed=' + e.nodeTotals.removed + ' retained=' + e.nodeTotals.retained + ' added=' + e.nodeTotals.added +
      ' finalDOM=' + e.nodeTotals.finalNodes
    );
  }
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
