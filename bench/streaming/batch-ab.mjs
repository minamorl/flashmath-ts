import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const workerPath = fileURLToPath(new URL('./batch-ab-worker.mjs', import.meta.url));

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    baseline: { type: 'string' },
    current: { type: 'string', default: './dist' },
    label: { type: 'string', default: 'p4b-fix1' },
    rounds: { type: 'string', default: '15' },
    scale: { type: 'string', default: '1' },
    out: { type: 'string' },
  },
});

if (!values.baseline || !values.out) {
  throw new Error('Usage: node bench/streaming/batch-ab.mjs --baseline DIST_A --out FILE.json [--current ./dist] [--label p4b-fix1] [--rounds 15] [--scale 1]');
}

const rounds = Number(values.rounds);
const scale = Number(values.scale);
const curLabel = values.label;
const variants = [
  { id: '831fff0', dist: resolve(values.baseline) },
  { id: curLabel, dist: resolve(values.current) },
];

const loadavgStart = loadavg();
const rawRuns = [];

for (let round = 1; round <= rounds; round++) {
  const order = round % 2 === 1 ? [variants[0], variants[1]] : [variants[1], variants[0]];
  for (const v of order) {
    const child = spawnSync(process.execPath, [workerPath, v.dist, v.id, String(scale)], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'production' },
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (child.status !== 0) {
      throw new Error(`Worker failed (${v.id} round ${round}): ${child.stderr || child.error}`);
    }
    const parsed = JSON.parse(child.stdout);
    rawRuns.push({ round, ...parsed });
  }
}

const loadavgEnd = loadavg();

function stats(vals) {
  const s = [...vals].sort((a, b) => a - b);
  const q = p => {
    const pos = (s.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  };
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const median = q(0.5);
  const p25 = q(0.25);
  const p75 = q(0.75);
  return {
    n: s.length,
    min: s[0],
    p25,
    median,
    p75,
    iqr: p75 - p25,
    p95: q(0.95),
    max: s[s.length - 1],
    mean,
  };
}

function summarizeMetric(name, field) {
  const byVar = {};
  for (const v of variants) {
    const samples = rawRuns.filter(r => r.variant === v.id).map(r => r.results.find(x => x.name === name));
    byVar[v.id] = {
      ...stats(samples.map(s => s[field])),
      checksums: [...new Set(samples.map(s => s.verifyChecksum))],
      errors: samples.reduce((a, s) => a + s.errors, 0),
      values: samples.map(s => Number(s[field].toFixed(4))),
    };
  }
  const baseMed = byVar['831fff0'].median;
  const curMed = byVar[curLabel].median;
  const pairedRatios = [];
  for (let round = 1; round <= rounds; round++) {
    const a = rawRuns.find(r => r.round === round && r.variant === '831fff0').results.find(x => x.name === name)[field];
    const b = rawRuns.find(r => r.round === round && r.variant === curLabel).results.find(x => x.name === name)[field];
    pairedRatios.push(b / a);
  }
  const paired = stats(pairedRatios);
  const rangesOverlap = !(byVar[curLabel].min > byVar['831fff0'].max || byVar['831fff0'].min > byVar[curLabel].max);
  const iqrOverlap = !(byVar[curLabel].p25 > byVar['831fff0'].p75 || byVar['831fff0'].p25 > byVar[curLabel].p75);
  return {
    '831fff0': byVar['831fff0'],
    [curLabel]: byVar[curLabel],
    deltaMedianUs: curMed - baseMed,
    medianRatio: curMed / baseMed,
    medianPctChange: (curMed / baseMed - 1) * 100,
    pairedRatioMedian: paired.median,
    pairedRatioIqr: [paired.p25, paired.p75],
    pairedRatioMinMax: [paired.min, paired.max],
    rangesOverlap,
    iqrOverlap,
  };
}

const benchNames = rawRuns[0].results.map(r => r.name);
const summary = {};
for (const name of benchNames) {
  summary[name] = {
    cpu: summarizeMetric(name, 'cpuUsPerOp'),
    wall: summarizeMetric(name, 'usPerOp'),
  };
}

const report = {
  ts: new Date().toISOString(),
  node: process.version,
  cpuModel: cpus()[0]?.model,
  baselineLabel: '831fff0',
  currentLabel: curLabel,
  corpusLoweredCount: rawRuns[0].corpusLoweredCount,
  rounds,
  scale,
  loadavgStart,
  loadavgEnd,
  summary,
  rawRuns,
};

mkdirSync(dirname(resolve(values.out)), { recursive: true });
writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n');

console.log(`=== Batch A/B (${process.version}, ${rounds} interleaved rounds, thread CPU us/op, baseline=831fff0 vs ${curLabel}) ===`);
for (const name of benchNames) {
  const s = summary[name].cpu;
  console.log(
    name.padEnd(48) +
    ' 831fff0=' + s['831fff0'].median.toFixed(2).padStart(7) + 'us (IQR ' + s['831fff0'].iqr.toFixed(2).padStart(5) + ')' +
    ` ${curLabel}=` + s[curLabel].median.toFixed(2).padStart(7) + 'us (IQR ' + s[curLabel].iqr.toFixed(2).padStart(5) + ')' +
    ' diff=' + (s.medianPctChange >= 0 ? '+' : '') + s.medianPctChange.toFixed(1).padStart(5) + '%' +
    ' paired=' + s.pairedRatioMedian.toFixed(3) + 'x' +
    ' [' + s.pairedRatioMinMax[0].toFixed(3) + '..' + s.pairedRatioMinMax[1].toFixed(3) + ']' +
    ' iqrOvlp=' + s.iqrOverlap
  );
}
