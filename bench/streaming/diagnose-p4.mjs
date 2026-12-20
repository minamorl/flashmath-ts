import { spawnSync } from 'node:child_process';
import { createGzip } from 'node:zlib';
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { cases, chunksFor } from './cases.mjs';
import { createStreamParser, parseToMathMLAst } from '../../dist/index.js';
import { createReactStreamParser, parseToReact } from '../../dist/react.js';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    out: { type: 'string', default: 'bench/streaming/evidence-p4' },
  },
});

if (!process.env.TMPDIR) throw new Error('TMPDIR must be set');
const outDir = resolve(values.out);
mkdirSync(outDir, { recursive: true });

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function timeFn(runOnce, warmups = 3, reps = 5) {
  let last;
  for (let i = 0; i < warmups; i++) last = runOnce();
  const timesMs = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    last = runOnce();
    timesMs.push(Number((performance.now() - t0).toFixed(4)));
  }
  return { medianMs: Number(median(timesMs).toFixed(4)), timesMs, last };
}

function runScalingDiag() {
  const loadavgStart = loadavg();
  const terms6 = cases.find(c => c.id === 'mixed-medium').parts.slice(0, 6).map((t, i) => (i === 0 ? t : t.slice(1)));
  const specs = [
    ...[4, 16, 64, 128, 256].map(n => ({
      id: `mixed-${n}/token`,
      parts: Array.from({ length: n }, (_, i) => (i === 0 ? '' : '+') + terms6[i % terms6.length]),
    })),
    {
      id: 'macro-long/token',
      parts: cases.find(c => c.id === 'macro-long').parts,
    },
  ];

  // Global warmup so mixed-4 does not suffer first-call cold JIT.
  {
    const warmChunks = chunksFor({ id: 'warm', family: 'mixed', size: 'medium', parts: specs[1].parts }, 'token');
    for (let i = 0; i < 3; i++) {
      const p1 = createStreamParser();
      const p2 = createReactStreamParser();
      let prefix = '';
      for (const ch of warmChunks) {
        prefix += ch;
        p1.append(ch);
        p2.append(ch);
        parseToMathMLAst(prefix, { partial: true });
        parseToReact(prefix, { partial: true });
      }
    }
  }

  const rows = [];
  for (const spec of specs) {
    const chunks = chunksFor({ id: spec.id, family: 'diag', size: 'diag', parts: spec.parts }, 'token');
    const L = spec.parts.join('').length;

    const cAst = timeFn(() => {
      const p = createStreamParser();
      let ast;
      for (const ch of chunks) ast = p.append(ch);
      return { stats: p.stats, rootKids: ast.children.length };
    });
    const cFull = timeFn(() => {
      const p = createReactStreamParser();
      for (const ch of chunks) p.append(ch);
      return { stats: p.stats };
    });
    const bAst = timeFn(() => {
      let prefix = '';
      for (const ch of chunks) {
        prefix += ch;
        parseToMathMLAst(prefix, { partial: true });
      }
    });
    const bFull = timeFn(() => {
      let prefix = '';
      for (const ch of chunks) {
        prefix += ch;
        parseToReact(prefix, { partial: true });
      }
    });

    const projMs = Number((cFull.medianMs - cAst.medianMs).toFixed(4));
    const projSharePct = Number(((projMs / cFull.medianMs) * 100).toFixed(1));
    const bcRatio = Number((bFull.medianMs / cFull.medianMs).toFixed(2));
    const st = cAst.last.stats;

    rows.push({
      workload: spec.id,
      inputLength: L,
      updates: chunks.length,
      rootKids: cAst.last.rootKids,
      cAstMedianMs: cAst.medianMs,
      cAstTimesMs: cAst.timesMs,
      cFullMedianMs: cFull.medianMs,
      cFullTimesMs: cFull.timesMs,
      projMedianMs: projMs,
      projSharePct,
      bAstMedianMs: bAst.medianMs,
      bAstTimesMs: bAst.timesMs,
      bFullMedianMs: bFull.medianMs,
      bFullTimesMs: bFull.timesMs,
      bOverCRatio: bcRatio,
      rereadChars: st.totalRereadChars,
      createdNodes: st.totalCreatedNodes,
      reusedNodes: st.totalReusedNodes,
    });
  }

  const report = {
    ts: new Date().toISOString(),
    node: process.version,
    reactMode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    loadavgStart,
    loadavgEnd: loadavg(),
    rows,
  };
  writeFileSync(join(outDir, 'diag-scaling.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}

function snippetFor(url, fnName) {
  if (!url || !fnName || fnName.startsWith('(')) return null;
  let filePath = url;
  if (filePath.startsWith('file://')) filePath = new URL(filePath).pathname;
  if (!filePath.includes('/dist/')) return null;
  try {
    const txt = readFileSync(filePath, 'utf8');
    const idx = txt.indexOf(`function ${fnName}(`);
    if (idx >= 0) return txt.slice(idx, idx + 140);
  } catch {
    return null;
  }
  return null;
}

async function runCpuProfile(name, inlineScript) {
  const loadavgStart = loadavg();
  const tmpDir = mkdtempSync(join(process.env.TMPDIR, `flashmath-p4-prof-${name}-`));
  try {
    const child = spawnSync(
      process.execPath,
      ['--cpu-prof', `--cpu-prof-dir=${tmpDir}`, '--input-type=module', '-e', inlineScript],
      {
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'production' },
        timeout: 180000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    if (child.status !== 0) {
      throw new Error(`CPU profile ${name} failed: ${child.stderr || child.error}`);
    }
    const profFile = readdirSync(tmpDir).find(f => f.endsWith('.cpuprofile'));
    if (!profFile) throw new Error(`No .cpuprofile generated for ${name}`);
    const profPath = join(tmpDir, profFile);
    const prof = JSON.parse(readFileSync(profPath, 'utf8'));

    const gzPath = join(outDir, `diag-cpuprof-${name}.cpuprofile.gz`);
    await pipeline(createReadStream(profPath), createGzip({ level: 9 }), createWriteStream(gzPath));

    const nodeMap = new Map(prof.nodes.map(n => [n.id, n]));
    const hits = new Map();
    const meta = new Map();
    let totalSamples = 0;
    for (const id of prof.samples ?? []) {
      const cf = nodeMap.get(id).callFrame;
      const file = cf.url ? basename(cf.url) : 'native';
      const key = `${cf.functionName || '(anon)'} @ ${file}:${cf.lineNumber + 1}`;
      hits.set(key, (hits.get(key) ?? 0) + 1);
      if (!meta.has(key)) meta.set(key, { functionName: cf.functionName || '(anon)', url: cf.url || '', line: cf.lineNumber + 1 });
      totalSamples++;
    }

    const topHotspots = [...hits.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([label, samples]) => {
        const m = meta.get(label);
        return {
          label,
          samples,
          pct: Number(((samples / totalSamples) * 100).toFixed(2)),
          snippet: snippetFor(m.url, m.functionName),
        };
      });

    const summary = {
      ts: new Date().toISOString(),
      name,
      node: process.version,
      reactMode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
      loadavgStart,
      loadavgEnd: loadavg(),
      rawProfile: `diag-cpuprof-${name}.cpuprofile.gz`,
      totalSamples,
      topHotspots,
    };
    writeFileSync(join(outDir, `diag-cpuprof-${name}.json`), JSON.stringify(summary, null, 2) + '\n');
    return summary;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const scaling = runScalingDiag();
console.log('=== diag-scaling ===');
for (const r of scaling.rows) {
  console.log(
    r.workload.padEnd(18) +
    ` L=${String(r.inputLength).padStart(4)} kids=${String(r.rootKids).padStart(4)}` +
    ` C_ast=${r.cAstMedianMs.toFixed(2).padStart(6)}ms C_full=${r.cFullMedianMs.toFixed(2).padStart(6)}ms (proj=${r.projSharePct}%)` +
    ` B_full=${r.bFullMedianMs.toFixed(2).padStart(7)}ms B/C=${r.bOverCRatio.toFixed(2)}x` +
    ` reread=${r.rereadChars} created=${r.createdNodes} reused=${r.reusedNodes}`,
  );
}

const profStream = await runCpuProfile(
  'stream',
  `import { cases, chunksFor } from './bench/streaming/cases.mjs';
   import { createReactStreamParser } from './dist/react.js';
   const chunks = chunksFor(cases.find(c => c.id === 'mixed-long'), 'token');
   for (let r = 0; r < 60; r++) {
     const p = createReactStreamParser();
     for (const ch of chunks) p.append(ch);
   }`,
);
console.log(`\n=== diag-cpuprof-stream (totalSamples=${profStream.totalSamples}) ===`);
for (const h of profStream.topHotspots.slice(0, 15)) {
  console.log(`  ${String(h.pct).padStart(5)}% (${String(h.samples).padStart(4)}) ${h.label} ${h.snippet ? '=> ' + h.snippet.slice(0, 80) : ''}`);
}

const profBatchReact = await runCpuProfile(
  'batch-react',
  `import { cases } from './bench/streaming/cases.mjs';
   import { parseToMathMLAst } from './dist/index.js';
   import { mathMLAstToReact } from './dist/react.js';
   import { mathMLForOutput } from './dist/output.js';
   const tex = cases.find(c => c.id === 'mixed-long').parts.join('');
   const ast = mathMLForOutput(parseToMathMLAst(tex, { display: true }), { output: 'native' });
   for (let i = 0; i < 6000; i++) mathMLAstToReact(ast, { output: 'mathjax' });`,
);
console.log(`\n=== diag-cpuprof-batch-react (totalSamples=${profBatchReact.totalSamples}) ===`);
for (const h of profBatchReact.topHotspots.slice(0, 15)) {
  console.log(`  ${String(h.pct).padStart(5)}% (${String(h.samples).padStart(4)}) ${h.label} ${h.snippet ? '=> ' + h.snippet.slice(0, 80) : ''}`);
}
