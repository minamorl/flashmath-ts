import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidElement } from 'react';
import corpus12 from '../flashmath/corpus.mjs';
import { cases } from './cases.mjs';

const [distDirArg, variant, scaleArg] = process.argv.slice(2);
const distDir = resolve(distDirArg);
const scale = Number(scaleArg || 1);

const coreMod = await import(pathToFileURL(resolve(distDir, 'index.js')).href);
const reactMod = await import(pathToFileURL(resolve(distDir, 'react.js')).href);
const outputMod = await import(pathToFileURL(resolve(distDir, 'output.js')).href);

const { parseToMathMLAst, toMathMLString } = coreMod;
const { parseToReact, mathMLAstToReact } = reactMod;
const { mathMLForOutput } = outputMod;

const mixedLongTex = cases.find(c => c.id === 'mixed-long').parts.join('');

function countReactTree(el) {
  let nodes = 0;
  let merrors = 0;
  const work = [el];
  while (work.length) {
    const cur = work.pop();
    if (isValidElement(cur)) {
      nodes++;
      if (cur.type === 'merror') merrors++;
      work.push(cur.props.children);
    } else if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) work.push(cur[i]);
    } else if (typeof cur === 'string' || typeof cur === 'number') {
      nodes++;
    }
  }
  return { nodes, merrors };
}

function measureBatch(name, inputs, fn, warmPasses, timedPasses, verify) {
  const actualTimed = Math.max(1, Math.round(timedPasses * scale));
  let checksum = 0;
  let errors = 0;
  for (const input of inputs) {
    const out = fn(input);
    const v = verify(out);
    checksum += v.checksum;
    errors += v.errors;
  }
  if (errors > 0) throw new Error(`${variant}/${name}: ${errors} errors during verification`);
  const verifyChecksum = checksum;

  let sink = 0;
  for (let w = 0; w < warmPasses; w++) {
    for (let i = 0; i < inputs.length; i++) {
      const out = fn(inputs[i]);
      sink += typeof out === 'string' ? out.length : (out.children ? out.children.length : (out.props ? 1 : 0));
    }
  }
  const cpu0 = process.threadCpuUsage();
  const t0 = performance.now();
  for (let r = 0; r < actualTimed; r++) {
    for (let i = 0; i < inputs.length; i++) {
      const out = fn(inputs[i]);
      sink += typeof out === 'string' ? out.length : (out.children ? out.children.length : (out.props ? 1 : 0));
    }
  }
  const elapsedMs = performance.now() - t0;
  const cpu = process.threadCpuUsage(cpu0);
  const cpuUs = cpu.user + cpu.system;
  const conversions = actualTimed * inputs.length;
  return {
    name,
    conversions,
    elapsedMs,
    cpuMs: cpuUs / 1000,
    usPerOp: (elapsedMs * 1000) / conversions,
    cpuUsPerOp: cpuUs / conversions,
    verifyChecksum,
    errors,
    sink,
  };
}

const verifyString = s => ({
  checksum: s.length,
  errors: (!s.includes('<math') || s.includes('<merror')) ? 1 : 0,
});
const verifyAst = ast => {
  const xml = toMathMLString(ast, { output: 'mathjax' });
  return {
    checksum: xml.length,
    errors: ast.kind === 'math' && !ast.children.some(c => c.kind === 'merror') ? 0 : 1,
  };
};
const verifyReact = el => {
  const { nodes, merrors } = countReactTree(el);
  return { checksum: nodes, errors: merrors };
};

const corpusRawAsts = corpus12.map(tex => parseToMathMLAst(tex, { display: true, throwOnError: true, output: 'mathjax' }));
const corpusLoweredAsts = corpusRawAsts.map(ast => mathMLForOutput(ast, { output: 'native' }));
const mixedLongRawAst = parseToMathMLAst(mixedLongTex, { display: true, throwOnError: true, output: 'mathjax' });
const mixedLongLoweredAst = mathMLForOutput(mixedLongRawAst, { output: 'native' });

// Assert raw ASTs actually trigger native lowering (avoiding silent no-op scans).
const corpusLoweredCount = corpusRawAsts.filter((ast, i) => corpusLoweredAsts[i] !== ast).length;
if (corpusLoweredCount === 0 || mixedLongLoweredAst === mixedLongRawAst) {
  throw new Error(`${variant}: expected raw ASTs to require lowering (corpus=${corpusLoweredCount}/${corpusRawAsts.length}, mixedLongLowered=${mixedLongLoweredAst !== mixedLongRawAst})`);
}

const optsDisp = { display: true, throwOnError: true };
const optsNative = { output: 'native' };
const optsMathJax = { output: 'mathjax' };

// Timed pass counts chosen so each benchmark runs ~120-250 ms of thread CPU (~120-250 Linux ticks).
const results = [
  measureBatch('corpus12:parseToMathMLString', corpus12, tex => toMathMLString(parseToMathMLAst(tex, optsDisp)), 200, 900, verifyString),
  measureBatch('corpus12:parseToMathMLAst', corpus12, tex => parseToMathMLAst(tex, optsDisp), 200, 1200, verifyAst),
  measureBatch('corpus12:mathMLForOutput(native,raw)', corpusRawAsts, ast => mathMLForOutput(ast, optsNative), 300, 4000, verifyAst),
  measureBatch('corpus12:mathMLForOutput(native,alreadyLowered)', corpusLoweredAsts, ast => mathMLForOutput(ast, optsNative), 500, 15000, verifyAst),
  measureBatch('corpus12:mathMLAstToReact(native,raw)', corpusRawAsts, ast => mathMLAstToReact(ast, optsNative), 200, 2200, verifyReact),
  measureBatch('corpus12:mathMLAstToReact(mathjax,prelowered)', corpusLoweredAsts, ast => mathMLAstToReact(ast, optsMathJax), 300, 3500, verifyReact),
  measureBatch('corpus12:parseToReact(display)', corpus12, tex => parseToReact(tex, optsDisp), 200, 900, verifyReact),
  measureBatch('mixedLong:parseToMathMLAst', [mixedLongTex], tex => parseToMathMLAst(tex, optsDisp), 60, 300, verifyAst),
  measureBatch('mixedLong:mathMLForOutput(native,raw)', [mixedLongRawAst], ast => mathMLForOutput(ast, optsNative), 100, 1200, verifyAst),
  measureBatch('mixedLong:mathMLForOutput(native,alreadyLowered)', [mixedLongLoweredAst], ast => mathMLForOutput(ast, optsNative), 200, 6000, verifyAst),
  measureBatch('mixedLong:mathMLAstToReact(native,raw)', [mixedLongRawAst], ast => mathMLAstToReact(ast, optsNative), 80, 600, verifyReact),
  measureBatch('mixedLong:mathMLAstToReact(mathjax,prelowered)', [mixedLongLoweredAst], ast => mathMLAstToReact(ast, optsMathJax), 100, 1000, verifyReact),
  measureBatch('mixedLong:parseToReact(display)', [mixedLongTex], tex => parseToReact(tex, optsDisp), 60, 220, verifyReact),
];

process.stdout.write(JSON.stringify({ variant, node: process.version, corpusLoweredCount, results }) + '\n');
