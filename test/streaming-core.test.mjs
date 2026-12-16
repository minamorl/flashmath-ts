import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { register } from 'tsx/esm/api';
import { cases as benchCases, chunksFor } from '../bench/streaming/cases.mjs';
import incrementalAdapter from '../bench/streaming/incremental.mjs';
import { measureStream } from '../bench/streaming/meter.mjs';
import { reviveOptions } from '../conformance/options.mjs';
import { parseToMathMLAst as distParseToMathMLAst } from '../dist/index.js';
import { parseToReact as distParseToReact } from '../dist/react.js';

const tsx = register({ namespace: 'streaming-core-test' });
test.after(() => tsx.unregister());
const { ParseError, UnsupportedFeatureError } = await tsx.import('../src/ast.ts', import.meta.url);
const { createStreamParser } = await tsx.import('../src/stream.ts', import.meta.url);
const { createProjector } = await tsx.import('../src/stream-react.ts', import.meta.url);
const { parseToMathMLAst } = await tsx.import('../src/parser.ts', import.meta.url);
const { registeredPackages } = await tsx.import('../src/packages/registry.ts', import.meta.url);

const streamingCases = JSON.parse(
  readFileSync(new URL('./fixtures/streaming-cases.json', import.meta.url), 'utf8'),
);
const conformance = JSON.parse(
  readFileSync(new URL('../conformance/fixtures/mathjax-4.1.3.json', import.meta.url), 'utf8'),
);

const tokenWidths = [1, 3, 2, 1, 5, 2, 1, 4, 2, 1, 3];

function splitByPattern(text, widths) {
  if (!text.length) return [''];
  const chunks = [];
  for (let offset = 0; offset < text.length; ) {
    const width = widths[chunks.length % widths.length];
    chunks.push(text.slice(offset, offset + width));
    offset += width;
  }
  return chunks;
}

function splitRandom(text, seed) {
  if (!text.length) return [''];
  let state = seed >>> 0 || 1;
  const chunks = [];
  for (let offset = 0; offset < text.length; ) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const width = 1 + (state % 7);
    chunks.push(text.slice(offset, offset + width));
    offset += width;
  }
  return chunks;
}

function deepFreeze(root) {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!Object.isFrozen(n.attributes)) Object.freeze(n.attributes);
    if (!Object.isFrozen(n.children)) Object.freeze(n.children);
    if (!Object.isFrozen(n)) Object.freeze(n);
    for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
  }
  return root;
}

function assertAstStructurallyEqual(actual, expected, context) {
  const stack = [[actual, expected, 'root']];
  while (stack.length) {
    const [a, e, path] = stack.pop();
    assert.equal(a.kind, e.kind, `${context} ${path}.kind`);
    assert.equal(a.text, e.text, `${context} ${path}.text`);
    assert.equal(a.start, e.start, `${context} ${path}.start`);
    assert.deepEqual(a.attributes, e.attributes, `${context} ${path}.attributes`);
    assert.equal(a.children.length, e.children.length, `${context} ${path}.children.length`);
    for (let i = a.children.length - 1; i >= 0; i--) {
      stack.push([a.children[i], e.children[i], `${path}[${i}]`]);
    }
  }
}

function runBatch(tex, options) {
  try {
    return { ok: true, ast: parseToMathMLAst(tex, options) };
  } catch (error) {
    return { ok: false, error };
  }
}

function assertSameOutcome(actual, expected, context) {
  assert.equal(actual.ok, expected.ok, `${context}: ok mismatch (${actual.ok ? 'value' : actual.error?.message} vs ${expected.ok ? 'value' : expected.error?.message})`);
  if (actual.ok) {
    assertAstStructurallyEqual(actual.ast, expected.ast, context);
  } else {
    assert.equal(actual.error?.name, expected.error?.name, `${context}: error name`);
    assert.equal(actual.error?.message, expected.error?.message, `${context}: error message`);
    if (expected.error && 'position' in expected.error) {
      assert.equal(actual.error?.position, expected.error.position, `${context}: error position`);
    }
  }
}

function verifyStreamEquivalence(
  tex,
  options,
  chunks,
  label,
  { freeze = false, batchCache = null } = {},
) {
  let stream;
  let initError = null;
  try {
    stream = createStreamParser(options);
  } catch (error) {
    initError = error;
  }

  if (initError) {
    const expected = batchCache?.get('finish') ?? runBatch(tex, options);
    if (batchCache) batchCache.set('finish', expected);
    assertSameOutcome({ ok: false, error: initError }, expected, `${label} init`);
    return null;
  }

  let prefix = '';
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    prefix += chunk;
    let actual;
    try {
      const ast = stream.append(chunk);
      if (freeze) deepFreeze(ast);
      actual = { ok: true, ast };
    } catch (error) {
      actual = { ok: false, error };
    }
    let expected = batchCache?.get(prefix.length);
    if (!expected) {
      expected = runBatch(prefix, { ...options, partial: true });
      if (batchCache) batchCache.set(prefix.length, expected);
    }
    assertSameOutcome(actual, expected, `${label} step=${i} prefix=${JSON.stringify(prefix)}`);
  }

  let finalActual;
  try {
    const ast = stream.finish();
    if (freeze) deepFreeze(ast);
    finalActual = { ok: true, ast };
  } catch (error) {
    finalActual = { ok: false, error };
  }
  let finalExpected = batchCache?.get('finish');
  if (!finalExpected) {
    finalExpected = runBatch(prefix, options);
    if (batchCache) batchCache.set('finish', finalExpected);
  }
  assertSameOutcome(finalActual, finalExpected, `${label} finish`);
  return stream;
}

test('streaming-cases.json: full structural parity, immutability (frozen AST), and native/mathjax outputs', () => {
  for (let idx = 0; idx < streamingCases.length; idx++) {
    const { name, tex, packages } = streamingCases[idx];
    for (const output of ['native', 'mathjax']) {
      const options = { packages, output, throwOnError: true };
      const batchCache = new Map();
      verifyStreamEquivalence(tex, options, splitByPattern(tex, [1]), `${name}/${output}/1char`, { freeze: true, batchCache });
      verifyStreamEquivalence(tex, options, splitByPattern(tex, tokenWidths), `${name}/${output}/token`, { freeze: true, batchCache });
      verifyStreamEquivalence(tex, options, splitRandom(tex, 1000 + idx), `${name}/${output}/random`, { freeze: true, batchCache });
    }
  }
});

test('persistent AST identity (===) and immutability across append, scripts, \\over, \\left, and \\limits', () => {
  // 1) Appending siblings at top level preserves === on unchanged terms and operators.
  {
    const stream = createStreamParser();
    const v1 = deepFreeze(stream.append(String.raw`\frac{a+1}{2}+x`));
    const v2 = deepFreeze(stream.append(String.raw`+\sqrt{y^2+1}`));
    const v3 = deepFreeze(stream.append(String.raw`+z`));
    assert.notStrictEqual(v2, v1);
    assert.strictEqual(v2.children[0], v1.children[0], 'frac subtree stays ===');
    assert.strictEqual(v2.children[1], v1.children[1], 'plus operator stays ===');
    assert.strictEqual(v2.children[2], v1.children[2], 'x stays ===');
    assert.strictEqual(v3.children[0], v2.children[0]);
    assert.strictEqual(v3.children[1], v2.children[1]);
    assert.strictEqual(v3.children[2], v2.children[2]);
    assert.strictEqual(v3.children[3], v2.children[3], 'second plus stays === across postfix->infix');
    assert.strictEqual(v3.children[4], v2.children[4], 'sqrt subtree stays ===');
    const fin = deepFreeze(stream.finish());
    assert.strictEqual(fin.children[0], v3.children[0]);
    assert.strictEqual(fin.children[4], v3.children[4]);
  }

  // 2) Open denominator \frac{1}{...} preserves === for numerator and all prior denominator terms.
  {
    const stream = createStreamParser();
    const d1 = deepFreeze(stream.append(String.raw`\frac{1}{a+b`));
    const d2 = deepFreeze(stream.append(String.raw`+\sqrt{c}`));
    const d3 = deepFreeze(stream.append(String.raw`+d}`));
    const frac1 = d1.children[0];
    const frac2 = d2.children[0];
    const frac3 = d3.children[0];
    assert.strictEqual(frac2.children[0], frac1.children[0], 'numerator 1 stays ===');
    assert.strictEqual(frac3.children[0], frac2.children[0], 'numerator 1 stays === after close');
    assert.strictEqual(frac2.children[1].children[0], frac1.children[1].children[0], 'a stays ===');
    assert.strictEqual(frac2.children[1].children[1], frac1.children[1].children[1], '+ stays ===');
    assert.strictEqual(frac2.children[1].children[2], frac1.children[1].children[2], 'b stays ===');
    assert.strictEqual(frac3.children[1].children[4], frac2.children[1].children[4], 'sqrt(c) stays ===');
    const fin = deepFreeze(stream.finish());
    assert.strictEqual(fin.children[0], frac3, 'closed frac stays === on finish()');
  }

  // 3) Infix \over moves already-parsed terms to numerator without re-parsing them and keeps ===!
  {
    const stream = createStreamParser();
    const p1 = deepFreeze(stream.append(String.raw`\frac{x}{2}+y+z`));
    const p2 = deepFreeze(stream.append(String.raw`\over `));
    const p3 = deepFreeze(stream.append(String.raw`w+1`));
    const numRow2 = p2.children[0].children[0];
    assert.equal(p2.children[0].kind, 'mfrac');
    assert.strictEqual(numRow2.children[0], p1.children[0], 'prefix frac reused === inside \\over numerator');
    assert.strictEqual(numRow2.children[1], p1.children[1], '+ reused === inside \\over numerator');
    assert.strictEqual(numRow2.children[2], p1.children[2], 'y reused === inside \\over numerator');
    assert.ok(stream.stats.last.rereadChars <= 6, `\\over rereadChars=${stream.stats.last.rereadChars}`);
    assert.strictEqual(p3.children[0].children[0].children[0], p1.children[0]);
    assertAstStructurallyEqual(stream.finish(), parseToMathMLAst(String.raw`\frac{x}{2}+y+z\over w+1`), 'over finish');
  }

  // 4) Open \left( ... preserves === for interior terms until \right).
  {
    const stream = createStreamParser();
    const l1 = deepFreeze(stream.append(String.raw`\left(\frac{a}{b}+c`));
    const l2 = deepFreeze(stream.append(String.raw`+d\right)`));
    assert.strictEqual(l2.children[0].children[1], l1.children[0].children[1], 'frac inside \\left stays ===');
    assert.strictEqual(l2.children[0].children[2], l1.children[0].children[2], '+ inside \\left stays ===');
    assert.strictEqual(l2.children[0].children[3], l1.children[0].children[3], 'c inside \\left stays ===');
  }

  // 5) Retroactive \limits / \nolimits, prime+sup, and \goodbreak do not mutate frozen prior ASTs.
  for (const [label, chunks] of [
    ['limits', [String.raw`\sum`, String.raw`\limits_0^1`]],
    ['limits-after-script', [String.raw`\int_0^1`, String.raw`\limits`]],
    ['nolimits', [String.raw`\sum_0^1`, String.raw`\nolimits`]],
    ['prime-sup', ['x', "'", '^2']],
    ['double-prime', ['x', "'", "'", "'"]],
    ['goodbreak', ['a+', String.raw`\goodbreak`, 'b']],
    ['sin-funcapp', [String.raw`\sin `, 'x', '+a', '+b']],
  ]) {
    verifyStreamEquivalence(chunks.join(''), {}, chunks, `retroactive/${label}`, { freeze: true });
  }

  // 6) Quantified AST node reuse (===) on mixed-long and denominator-long with frozen trees.
  for (const caseId of ['mixed-long', 'denominator-long']) {
    const fixture = benchCases.find(c => c.id === caseId);
    const chunks = chunksFor(fixture, 'token');
    const sp = createStreamParser();
    let prevRefs = new Set();
    let totalNew = 0;
    let totalReused = 0;
    let lastStepReused = 0;
    let lastStepTotal = 0;
    for (const chunk of chunks) {
      const ast = deepFreeze(sp.append(chunk));
      const curRefs = new Set();
      const stack = [ast];
      while (stack.length) {
        const n = stack.pop();
        curRefs.add(n);
        for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
      }
      let reused = 0;
      for (const ref of curRefs) if (prevRefs.has(ref)) reused++;
      totalReused += reused;
      totalNew += curRefs.size - reused;
      lastStepReused = reused;
      lastStepTotal = curRefs.size;
      prevRefs = curRefs;
    }
    assert.ok(lastStepReused / lastStepTotal > 0.95, `${caseId}: final step AST reuse ratio ${(lastStepReused / lastStepTotal).toFixed(4)} <= 0.95`);
    assert.ok(totalNew / chunks.length < 10, `${caseId}: avg new MathMLNode refs/update ${(totalNew / chunks.length).toFixed(2)} >= 10`);
    assert.ok(totalReused > totalNew * 20, `${caseId}: expected totalReused (${totalReused}) >> totalNew (${totalNew})`);
  }
});

test('rollback & session state restoration: macros, let, begingroup, color, unicode, bbm, setoptions, require, verb, texhtml', () => {
  const cases = [
    ['def-incremental', String.raw`\def\foo#1{\frac{#1}{2}}x+\foo{a+b}`, {}],
    ['newcommand-opt', String.raw`\newcommand{\rad}[2][3]{\sqrt[#1]{#2}}\rad[4]{x}+\rad{y}`, {}],
    ['let-control-prefix', String.raw`\let\a=\alpha\let\b=\leftarrow\a+\b`, {}],
    ['control-word-extension', String.raw`x+\le+y+\left(a\right)+z+\in+w+\int_0^1 t\,dt`, {}],
    ['begingroup-rollback', String.raw`\def\x{a}\begingroup\def\x{b}\x\endgroup+\x`, { packages: ['base', 'newcommand', 'begingroup'] }],
    ['color-definecolor', String.raw`\definecolor{myred}{RGB}{200,0,0}\color{myred}x+y`, { packages: ['base', 'color'] }],
    ['unicode-char-backtick', 'x+\\char`\\3+\\unicode[Times]{x221E}', { packages: ['base', 'unicode'] }],
    ['bbm-mathversion', String.raw`\mathbbm{R}+\mathversion{bold}\mathbbm{R}`, { packages: ['base', 'bbm'] }],
    ['require-pkg', String.raw`\require{color}\textcolor{red}{x+y}`, { packages: ['base', 'require'] }],
    ['setoptions-digits', String.raw`\setOptions{digits=/\d+/}123+x`, { packages: ['base', 'setoptions'] }],
    ['verb-delimiter', String.raw`a+\verb|x+y|+b`, { packages: ['base', 'verb'] }],
    ['texhtml-inline', String.raw`a+<tex-html><b>hi</b></tex-html>+b`, { packages: ['base', 'texhtml'], texOptions: { allowTexHTML: true } }],
    ['number-thousands', String.raw`1{,}234+1{,}2345+1.5+.25+x`, {}],
    ['number-pattern-custom', String.raw`12,34+56`, { numberPattern: /\d+(?:,\d+)?/y }],
    ['identifier-pattern-custom', String.raw`\mathrm{ab12}+x`, { identifierPattern: /[a-z]+\d*/y }],
    ['comment-spanning-chunks', "a+b%comment here\n+c", {}],
    ['relations-merging', String.raw`a===b+\color{red}=c==d`, { packages: ['base', 'color'] }],
    ['linebreak-star-dim', String.raw`\begin{aligned}a&=b\\*[2pt]c&=d\end{aligned}`, { packages: ['base', 'ams'] }],
    ['prior-session', String.raw`\myop(x)+\ref{e1}`, { packages: ['base', 'newcommand', 'ams'], prior: [{ tex: String.raw`\def\myop{\operatorname{Tr}}\begin{equation}\label{e1}a=b\end{equation}`, display: true }] }],
    ['ams-top-tag', String.raw`a+b\tag{1}`, { packages: ['base', 'ams'], display: true }],
    ['bussproofs', String.raw`\begin{prooftree}\AxiomC{A}\UnaryInfC{B}\end{prooftree}+x`, { packages: ['base', 'bussproofs'] }],
    ['amscd', String.raw`\minCDarrowwidth{3em}\begin{CD}A @>f>> B\end{CD}+x`, { packages: ['base', 'ams', 'amscd'] }],
  ];

  for (const [name, tex, options] of cases) {
    verifyStreamEquivalence(tex, options, splitByPattern(tex, [1]), `session/${name}/1char`, { freeze: true });
    verifyStreamEquivalence(tex, options, splitByPattern(tex, tokenWidths), `session/${name}/token`, { freeze: true });
  }
});

test('error parity (throwOnError true/false, scan precedence, limits, invalid types, noerrors, noundefined)', () => {
  // Invalid input / option types
  assert.throws(() => createStreamParser({ output: 'invalid' }), TypeError);
  assert.throws(() => createStreamParser().append(123), TypeError);
  assert.throws(() => createStreamParser({ mode: 'invalid' }), UnsupportedFeatureError);

  const errorCases = [
    ['extra-close-brace', 'x+}+y', {}],
    ['scan-error-after-parse-error', 'x+}\u0001+y', {}],
    ['bad-control-char', 'x+\\\u0001+y', {}],
    ['trailing-high-surrogate', 'x+\uD835', {}],
    ['broken-surrogate-middle', 'x+\uD835+y', {}],
    ['double-exp', 'a^b^c', {}],
    ['double-sub', 'a_b_c', {}],
    ['unclosed-frac-finish', String.raw`\frac{a}{b`, {}],
    ['unfinished-ctrl-finish', String.raw`x+\fr`, {}],
    ['undefined-ctrl-space', String.raw`x+\fr +y`, {}],
    ['undefined-with-noundefined', String.raw`x+\fr +y`, { packages: ['base', 'noundefined'] }],
    ['noerrors-formatter', 'x+}+y', { packages: ['base', 'noerrors'] }],
    ['max-tokens', 'a+b+c+d+e', { maxTokens: 4 }],
    ['max-tokens-extendable', String.raw`a+\frac +b`, { maxTokens: 3 }],
    ['max-nodes', String.raw`\frac{a}{b+c+d}`, { maxNodes: 4 }],
    ['max-nodes-funcapp', String.raw`\sin x+\cos y`, { maxNodes: 5 }],
    ['max-expansions', String.raw`\def\c{\c}\c`, { maxExpansions: 3 }],
    ['max-depth', '{{{a}}}', { maxDepth: 2 }],
    ['unclosed-verb', String.raw`\verb|abc`, { packages: ['base', 'verb'] }],
    ['unclosed-custom-env', String.raw`\newenvironment{e}{(}{)}\begin{e}x`, {}],
    ['misplaced-amp', 'x&y', {}],
    ['extra-right', String.raw`a\right)`, {}],
  ];

  for (const [name, tex, opts] of errorCases) {
    for (const throwOnError of [false, true]) {
      const options = { ...opts, throwOnError };
      verifyStreamEquivalence(tex, options, splitByPattern(tex, [1]), `err/${name}/throw=${throwOnError}/1char`);
      verifyStreamEquivalence(tex, options, splitByPattern(tex, tokenWidths), `err/${name}/throw=${throwOnError}/token`);
    }
  }

  // Verify ParseError instance identity directly on throwOnError: true.
  const sp = createStreamParser({ throwOnError: true });
  assert.throws(() => sp.append('x+}'), ParseError);
  assert.throws(() => sp.finish(), ParseError);
});

test('bench/streaming/cases.mjs: differential parity across 1char, token, term, random + work scaling O(1)', (t) => {
  const scalingReport = [];

  for (let idx = 0; idx < benchCases.length; idx++) {
    const fixture = benchCases[idx];
    const tex = fixture.parts.join('');
    const batchCache = new Map();

    for (const chunker of ['1char', 'token', 'term', 'random']) {
      const chunks = chunker === 'random' ? splitRandom(tex, 5000 + idx) : chunksFor(fixture, chunker);
      const stream = verifyStreamEquivalence(tex, {}, chunks, `bench/${fixture.id}/${chunker}`, { batchCache });
      const avgReread = stream.stats.totalRereadChars / stream.stats.updates;
      const avgNodes = stream.stats.totalCreatedNodes / stream.stats.updates;
      scalingReport.push({
        caseId: fixture.id,
        family: fixture.family,
        size: fixture.size,
        chunker,
        inputLength: tex.length,
        updates: stream.stats.updates,
        avgRereadChars: Number(avgReread.toFixed(2)),
        maxRereadChars: stream.stats.maxRereadChars,
        avgCreatedNodes: Number(avgNodes.toFixed(2)),
        maxCreatedNodes: stream.stats.maxCreatedNodes,
      });
    }
  }

  // Assert work bound: for mixed and denominator, per-update rereadChars does NOT grow with prefix length!
  for (const family of ['mixed', 'denominator']) {
    for (const chunker of ['1char', 'token']) {
      const shortRow = scalingReport.find(r => r.family === family && r.size === 'short' && r.chunker === chunker);
      const medRow = scalingReport.find(r => r.family === family && r.size === 'medium' && r.chunker === chunker);
      const longRow = scalingReport.find(r => r.family === family && r.size === 'long' && r.chunker === chunker);
      assert.ok(longRow.inputLength > shortRow.inputLength * 10, `${family}/${chunker}: long should be >10x short`);
      assert.ok(longRow.avgRereadChars <= 10, `${family}/${chunker}: long avgRereadChars=${longRow.avgRereadChars} (expected O(1) <= 10)`);
      assert.ok(longRow.avgRereadChars <= shortRow.avgRereadChars * 1.5 + 1, `${family}/${chunker}: avgRereadChars grew (${shortRow.avgRereadChars} -> ${medRow.avgRereadChars} -> ${longRow.avgRereadChars})`);
      assert.ok(longRow.avgCreatedNodes <= shortRow.avgCreatedNodes * 1.5 + 2, `${family}/${chunker}: avgCreatedNodes grew (${shortRow.avgCreatedNodes} -> ${longRow.avgCreatedNodes})`);
    }
  }

  t.diagnostic(JSON.stringify(scalingReport));
});

test('work scaling diagnostics on special structures (outer \\over, open \\begin{aligned}, open macro arg, open \\text)', (t) => {
  const mkTerms = n => Array.from({ length: n }, (_, i) => (i ? '+' : '') + `x_${i}^2`).join('');
  const special = [];
  for (const n of [4, 16, 64]) {
    const body = mkTerms(n);
    const probes = [
      ['outer-over', `${body}\\over 2`, {}],
      ['open-aligned', `\\begin{aligned}${Array.from({ length: n }, (_, i) => `a_${i}&=b_${i}`).join('\\\\')}\\end{aligned}`, { packages: ['base', 'ams'] }],
      ['open-macro-arg', `\\def\\wrap#1{\\frac{#1}{2}}\\wrap{${body}}`, {}],
      ['open-text', `\\text{${'word '.repeat(n)}}`, {}],
    ];
    for (const [kind, tex, options] of probes) {
      const chunks = splitByPattern(tex, tokenWidths);
      const sp = createStreamParser(options);
      for (const c of chunks) sp.append(c);
      const fin = sp.finish();
      assertAstStructurallyEqual(fin, parseToMathMLAst(tex, options), `${kind}-${n}`);
      special.push({
        kind,
        n,
        inputLength: tex.length,
        updates: sp.stats.updates,
        avgRereadChars: Number((sp.stats.totalRereadChars / sp.stats.updates).toFixed(2)),
        maxRereadChars: sp.stats.maxRereadChars,
        avgCreatedNodes: Number((sp.stats.totalCreatedNodes / sp.stats.updates).toFixed(2)),
      });
    }
  }
  // Outer \over must NOT grow with prefix length!
  const overShort = special.find(r => r.kind === 'outer-over' && r.n === 4);
  const overLong = special.find(r => r.kind === 'outer-over' && r.n === 64);
  assert.ok(overLong.avgRereadChars <= 6, `outer-over long avgRereadChars=${overLong.avgRereadChars}`);
  assert.ok(overLong.maxRereadChars <= 10, `outer-over long maxRereadChars=${overLong.maxRereadChars}`);
  assert.ok(overShort.avgRereadChars <= 6);
  t.diagnostic(JSON.stringify(special));
});

test('bench/streaming/incremental.mjs adapter: zero merrors, high React reuse, and exact SSR parity', () => {
  for (const fixture of benchCases) {
    const chunks = chunksFor(fixture, 'token');
    const rows = [...measureStream(incrementalAdapter, fixture, chunks)];
    assert.equal(rows.length, chunks.length, fixture.id);
    assert.ok(rows.every(r => r.merrors === 0), `${fixture.id}: expected zero merrors`);
    assert.ok(rows.at(-1).reusedElements > 0, `${fixture.id}: expected React element reuse`);

    // Spot-check SSR parity on every step of short cases and final step of all cases.
    const session = incrementalAdapter.create(fixture);
    let prefix = '';
    for (let i = 0; i < chunks.length; i++) {
      prefix += chunks[i];
      const { element } = session.update(chunks[i]);
      if (fixture.size === 'short' || i === chunks.length - 1) {
        const expected = distParseToReact(prefix, { partial: true });
        assert.equal(
          renderToStaticMarkup(element),
          renderToStaticMarkup(expected),
          `${fixture.id} step=${i} SSR parity`,
        );
      }
    }
  }
});

test('differential parity across all 2,635 conformance fixtures (1char, token, random)', (t) => {
  const executable = conformance.records.filter(r => r.input && !r.unsupported);
  assert.equal(executable.length, 2635);

  let checkedFixtures = 0;
  let totalSteps = 0;
  for (let idx = 0; idx < executable.length; idx++) {
    const record = executable[idx];
    const { tex, ...rawInput } = record.input;
    const options = reviveOptions(rawInput);

    // Check 1char, token, and random chunkings on EVERY conformance fixture.
    const oneChar = splitByPattern(tex, [1]);
    const tokenChunks = splitByPattern(tex, tokenWidths);
    const randChunks = splitRandom(tex, 100000 + idx);
    const batchCache = new Map();

    verifyStreamEquivalence(tex, options, oneChar, `${record.id}/1char`, { batchCache });
    verifyStreamEquivalence(tex, options, tokenChunks, `${record.id}/token`, { batchCache });
    verifyStreamEquivalence(tex, options, randChunks, `${record.id}/random`, { batchCache });

    checkedFixtures++;
    totalSteps += oneChar.length + tokenChunks.length + randChunks.length;
  }

  assert.equal(checkedFixtures, 2635);
  t.diagnostic(`verified all ${checkedFixtures} conformance fixtures across 3 chunkings (${totalSteps} total append steps + ${checkedFixtures * 3} finish checks)`);
});

test('default path parseToMathMLAst and parseToReact remain identical to dist build', () => {
  const samples = [
    String.raw`x+\frac{a_i+1}{2}+\sqrt{x_i^2+1}+\int_0^1 t^2\,dt+\left(\frac{u}{v}\right)^2+\mathbf{v}\cdot\mathbf{w}+\sum_{k=1}^{n} k^2`,
    String.raw`a+b\over c`,
    String.raw`\sum\limits_{i=1}^n x_i'^{2}`,
    String.raw`\sin x + \cos y = 0`,
  ];
  for (const tex of samples) {
    assert.deepEqual(parseToMathMLAst(tex), distParseToMathMLAst(tex));
    const proj = createProjector();
    const sp = createStreamParser({ output: 'mathjax' });
    sp.append(tex);
    assert.equal(
      renderToStaticMarkup(proj.project(sp.finish())),
      renderToStaticMarkup(distParseToReact(tex)),
    );
  }
});

test('review gap 1: setoptions rollback (dynamic \\require, non-snapshottable frame, prior) and tagSide lowering', async (t) => {
  const allowSetOptions = { require: { allow: { setoptions: true } } };

  await t.test('1a-i: dynamic \\require{setoptions} + \\setOptions in rolled-back speculative tail', () => {
    const options = { packages: ['base', 'newcommand', 'require'], texOptions: allowSetOptions };
    const chunks = [
      String.raw`\def\f{\require{setoptions}\setOptions{digits=/[0-9]+/}}\def\fo{1.5}\f`,
      'o',
    ];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'gap1/dynamic-require-tail-digits', { freeze: true });
  });

  await t.test('1a-ii: dynamic \\require{setoptions} + \\setOptions inside non-snapshottable frame (\\begin{aligned})', () => {
    const options = { packages: ['base', 'ams', 'require'], texOptions: allowSetOptions };
    const chunks = [
      String.raw`\begin{aligned}1.5&\require{setoptions}\setOptions{digits=/[0-9]+/}`,
      String.raw`x\end{aligned}`,
    ];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'gap1/dynamic-require-aligned-digits', { freeze: true });
  });

  await t.test('1a-iii: dynamic \\require{setoptions} rolling back maxMacros and texOptions[ams]', () => {
    const options = {
      packages: ['base', 'newcommand', 'ams', 'require'],
      texOptions: { ...allowSetOptions, ams: { multlineIndent: '1em' } },
    };
    const chunks = [
      String.raw`\def\a{x}\def\f{\require{setoptions}\setOptions{maxMacros=1}\setOptions[ams]{multlineIndent=3em}}\def\fo{\a+\a+\a}\f`,
      String.raw`o+\begin{multline}a\\b\end{multline}`,
    ];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'gap1/dynamic-require-tail-maxmacros-texoptions', { freeze: true });
  });

  await t.test('1b: prior loads \\require{setoptions}, then rolled-back \\setOptions in speculative tail', () => {
    const options = {
      packages: ['base', 'newcommand', 'require'],
      texOptions: allowSetOptions,
      prior: [{ tex: String.raw`\require{setoptions}` }],
    };
    const chunks = [
      String.raw`\def\f{\setOptions{digits=/[0-9]+/}}\def\fo{1.5}\f`,
      'o',
    ];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'gap1/prior-require-setoptions-rollback', { freeze: true });
  });

  await t.test('1c-i: \\setOptions{tagSide=left} after equation updates native output lowering (direct, \\require, prior)', () => {
    const tex = String.raw`\begin{equation}x=1\end{equation}\setOptions{tagSide=left}`;
    const opts = { packages: ['base', 'ams', 'setoptions'], display: true, tags: 'ams' };
    verifyStreamEquivalence(tex, opts, splitByPattern(tex, tokenWidths), 'gap1/setoptions-tagside-left', { freeze: true });

    const reqTex = String.raw`\begin{equation}x=1\end{equation}\require{setoptions}\setOptions{tagSide=left}`;
    const reqOpts = { packages: ['base', 'ams', 'require'], display: true, tags: 'ams', texOptions: allowSetOptions };
    verifyStreamEquivalence(reqTex, reqOpts, splitByPattern(reqTex, tokenWidths), 'gap1/require-setoptions-tagside-left', { freeze: true });

    const priorTex = String.raw`\begin{equation}x=1\end{equation}`;
    const priorOpts = {
      packages: ['base', 'ams', 'require'],
      display: true,
      tags: 'ams',
      texOptions: allowSetOptions,
      prior: [{ tex: String.raw`\require{setoptions}\setOptions{tagSide=left}` }],
    };
    verifyStreamEquivalence(priorTex, priorOpts, splitByPattern(priorTex, tokenWidths), 'gap1/prior-setoptions-tagside-left', { freeze: true });
  });

  await t.test('1c-ii: rolled-back \\setOptions{tagSide=left} reverts native lowering back to right', () => {
    const options = { packages: ['base', 'newcommand', 'ams', 'require'], display: true, tags: 'ams', texOptions: allowSetOptions };
    const chunks = [
      String.raw`\begin{equation}x=1\end{equation}\def\f{\require{setoptions}\setOptions{tagSide=left}}\def\fo{+y}\f`,
      'o',
    ];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'gap1/rollback-tagside-left-to-right', { freeze: true });
  });

  await t.test('1d (sibling): \\setOptions{maxNodes=...} and \\setOptions{display=false} before permanent parse error', () => {
    const maxOpts = { packages: ['base', 'setoptions'], display: true, maxNodes: 100 };
    verifyStreamEquivalence(String.raw`\setOptions{maxNodes=3}a+b+c+d`, maxOpts, [String.raw`\setOptions{maxNodes=3}a+b+c`, '+d'], 'gap1/setoptions-maxnodes');

    const dispOpts = { packages: ['base', 'setoptions'], display: true };
    verifyStreamEquivalence(String.raw`\setOptions{display=false}x+}y`, dispOpts, [String.raw`\setOptions{display=false}x+}`, 'y'], 'gap1/setoptions-display-permanent-error');
  });
});

test('review gap 2: scan error after committed \\require{noerrors} (or prior \\require{noerrors}) uses baseConfiguration', async (t) => {
  await t.test('2a: committed \\require{noerrors} followed by U+0001', () => {
    const options = { packages: ['base', 'require'] };
    const chunks = [String.raw`\require{noerrors}x+`, '\u0001'];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'gap2/scan-error-after-require-noerrors');
  });

  await t.test('2b: committed \\require{noerrors} + permanent parse error, then later U+0001', () => {
    const options = { packages: ['base', 'require'] };
    const chunks = [String.raw`\require{noerrors}x+}`, 'z', '\u0001'];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'gap2/scan-error-after-noerrors-permanent-parse-error');
  });

  await t.test('2c (sibling): prior loads \\require{noerrors}, then U+0001 vs parse error', () => {
    const options = {
      packages: ['base', 'require'],
      prior: [{ tex: String.raw`\require{noerrors}` }],
    };
    verifyStreamEquivalence('\u0001', options, ['\u0001'], 'gap2/prior-noerrors-then-scan-error');
    verifyStreamEquivalence('x+\u0001', options, ['x+', '\u0001'], 'gap2/prior-noerrors-valid-then-scan-error');
    verifyStreamEquivalence('x+}', options, ['x+', '}'], 'gap2/prior-noerrors-then-parse-error');
  });
});

test('review gap 3: prior exceptions precede scan errors on invalid chunks (append & finish)', async (t) => {
  await t.test('3a: strict error in prior under throwOnError: true precedes U+0001', () => {
    const options = { prior: [{ tex: 'x+}' }], throwOnError: true };
    verifyStreamEquivalence('\u0001', options, ['\u0001'], 'gap3/prior-strict-error-before-scan-error');
  });

  await t.test('3b (sibling): unclosed prior succeeds in partial append, throws prior error on finish even with U+0001', () => {
    const options = { prior: [{ tex: String.raw`\frac{1}{` }], throwOnError: true };
    verifyStreamEquivalence('\u0001', options, ['\u0001'], 'gap3/prior-unclosed-append-vs-finish');
    verifyStreamEquivalence('a+b', options, ['a', '+b'], 'gap3/prior-unclosed-valid-tex-finish');
  });

  await t.test('3c (sibling): unclosed labeled equation in prior with throwOnError: false differs between partial and finish', () => {
    const options = {
      packages: ['base', 'ams'],
      display: true,
      tags: 'ams',
      prior: [{ tex: String.raw`\begin{equation}\label{e1}a=1` }],
    };
    verifyStreamEquivalence(String.raw`\ref{e1}`, options, [String.raw`\ref{e`, '1}'], 'gap3/prior-unclosed-label-partial-vs-finish');
  });
});

test('review round-1 gap 1: \\setOptions{output=...} in main TeX, prior, speculative tail, and bogus value', async (t) => {
  await t.test('r1-1a: main TeX switches native -> mathjax', () => {
    const options = { packages: ['base', 'setoptions'], output: 'native' };
    const chunks = [String.raw`\setOptions{output=mathjax}`, String.raw`\mathbf{x}`];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'r1-gap1/native-to-mathjax', { freeze: true });
  });

  await t.test('r1-1b: main TeX switches mathjax -> native', () => {
    const options = { packages: ['base', 'setoptions'], output: 'mathjax' };
    const chunks = [String.raw`\setOptions{output=native}`, String.raw`\mathbf{x}`];
    verifyStreamEquivalence(chunks.join(''), options, chunks, 'r1-gap1/mathjax-to-native', { freeze: true });
  });

  await t.test('r1-1c: prior or rolled-back speculative tail mutates output', () => {
    const priorOpts = {
      packages: ['base', 'setoptions'],
      output: 'native',
      prior: [{ tex: String.raw`\setOptions{output=mathjax}` }],
    };
    verifyStreamEquivalence(String.raw`\mathbf{x}`, priorOpts, [String.raw`\mathbf{x}`], 'r1-gap1/prior-output-mathjax', { freeze: true });

    const tailOpts = { packages: ['base', 'newcommand', 'setoptions'], output: 'native' };
    const tailChunks = [
      String.raw`\mathbf{a}\def\f{\setOptions{output=mathjax}}\def\fo{+b}\f`,
      'o',
    ];
    verifyStreamEquivalence(tailChunks.join(''), tailOpts, tailChunks, 'r1-gap1/tail-output-rollback', { freeze: true });
  });

  await t.test('r1-1d: invalid output=bogus throws TypeError matching batch', () => {
    const mainOpts = { packages: ['base', 'setoptions'], output: 'native' };
    verifyStreamEquivalence(String.raw`\setOptions{output=bogus}x`, mainOpts, [String.raw`\setOptions{output=bogus}x`], 'r1-gap1/main-output-bogus');

    const priorOpts = {
      packages: ['base', 'setoptions'],
      output: 'native',
      prior: [{ tex: String.raw`\setOptions{output=bogus}` }],
    };
    verifyStreamEquivalence('x', priorOpts, ['x'], 'r1-gap1/prior-output-bogus');
  });
});

test('review round-1 gap 2: silent partial-only branch in prior (\\let\\a=\\f at EOF) uses strict prior on finish()', async (t) => {
  await t.test('r1-2a: no error in either priorPartial or priorStrict (\\a and y+\\a)', () => {
    const options = {
      packages: ['base', 'newcommand'],
      prior: [{ tex: String.raw`\def\foo{1}\def\a{x}\let\a=\f` }],
    };
    verifyStreamEquivalence(String.raw`\a`, options, [String.raw`\a`], 'r1-gap2/silent-prior-let-a');
    verifyStreamEquivalence(String.raw`y+\a`, options, ['y+', String.raw`\a`], 'r1-gap2/silent-prior-let-y-a');
  });

  await t.test('r1-2b: permanentParseError recorded under priorPartial does not leak into finish()', () => {
    const options = {
      packages: ['base', 'newcommand'],
      prior: [{ tex: String.raw`\def\foo{1}\let\a=\f` }],
    };
    verifyStreamEquivalence(String.raw`\a x`, options, [String.raw`\a `, 'x'], 'r1-gap2/silent-prior-permanent-error');
  });

  await t.test('r1-2c: throwOnError: true throws strict prior error on finish()', () => {
    const options = {
      packages: ['base', 'newcommand'],
      prior: [{ tex: String.raw`\def\foo{1}\let\a=\f` }],
      throwOnError: true,
    };
    verifyStreamEquivalence(String.raw`\a`, options, [String.raw`\a`], 'r1-gap2/silent-prior-throw');
  });
});

test('review round-1 gap 3: finish() respects options.partial: true', async (t) => {
  await t.test('r1-3a: fast path unclosed \\frac{1}{ with partial: true', () => {
    const options = { partial: true };
    verifyStreamEquivalence(String.raw`\frac{1}{`, options, [String.raw`\frac{1}{`], 'r1-gap3/partial-true-unclosed-frac', { freeze: true });
    verifyStreamEquivalence('x+\uD835', options, ['x+', '\uD835'], 'r1-gap3/partial-true-trailing-surrogate', { freeze: true });
  });

  await t.test('r1-3b: fallback path (prior) with partial: true', () => {
    const options = { partial: true, prior: [{ tex: String.raw`\def\a{x}` }] };
    verifyStreamEquivalence(String.raw`\frac{\a}{`, options, [String.raw`\frac{\a}{`], 'r1-gap3/partial-true-prior', { freeze: true });
    verifyStreamEquivalence('', options, [], 'r1-gap3/partial-true-prior-empty', { freeze: true });
    verifyStreamEquivalence('', { partial: true }, [], 'r1-gap3/partial-true-fast-empty', { freeze: true });
  });

  await t.test('r1-4 (structural gate): fallback path preserves === subtree identity and fast path handles initializer errors', () => {
    // Fallback path (`prior`) preserves === identity for unchanged subtrees without mutating frozen ASTs.
    const sp = createStreamParser({ prior: [{ tex: String.raw`\def\a{x}` }] });
    const v1 = deepFreeze(sp.append(String.raw`\a + y`));
    const v2 = deepFreeze(sp.append(' + z'));
    const v3 = deepFreeze(sp.finish());
    assert.strictEqual(v2.children[0], v1.children[0], 'unchanged prefix child 0 reused on fallback path');
    assert.strictEqual(v2.children[1], v1.children[1], 'unchanged prefix child 1 reused on fallback path');
    assert.strictEqual(v2.children[2], v1.children[2], 'unchanged prefix child 2 reused on fallback path');
    assert.strictEqual(v3, v2, 'identical finish AST reused by === on fallback path');

    // Fast path: invalid XML char in options.macros or configmacros environments matches batch error & scan precedence.
    verifyStreamEquivalence('x+1', { macros: { bad: '\u0001' } }, ['x', '+1'], 'r1-4/fast-bad-macro-error');
    verifyStreamEquivalence('x+\u0002', { macros: { bad: '\u0001' } }, ['x+', '\u0002'], 'r1-4/fast-bad-macro-scan-precedence');
    verifyStreamEquivalence('x+1', { packages: ['base', 'configmacros'], texOptions: { environments: { badenv: ['\u0001', ''] } } }, ['x', '+1'], 'r1-4/fast-configmacros-env-error');
  });
});

test('review round-2 gap 1: non-letter trailing control symbols wait like unfinishedControl', async (t) => {
  await t.test('r2-1a: physics and braket \\@ trailing prefix (append, finish, throwOnError)', () => {
    for (const pkg of ['physics', 'braket']) {
      const opts = { packages: ['base', pkg] };
      verifyStreamEquivalence(String.raw`\@x`, opts, [String.raw`\@`, 'x'], `r2-gap1/${pkg}-at-2chunk`);
      verifyStreamEquivalence(String.raw`\@`, opts, [String.raw`\@`], `r2-gap1/${pkg}-at-1chunk`);
      verifyStreamEquivalence(
        String.raw`\@x`,
        { ...opts, throwOnError: true },
        [String.raw`\@`, 'x'],
        `r2-gap1/${pkg}-at-throw`,
      );
    }
  });

  await t.test('r2-1b: \\left\\@ delimiter position under physics', () => {
    const opts = { packages: ['base', 'physics'] };
    verifyStreamEquivalence(
      String.raw`\left\@x\right)`,
      opts,
      [String.raw`\left\@`, String.raw`x\right)`],
      'r2-gap1/left-at-physics',
    );
  });

  await t.test('r2-1c: user non-letter macro name prefix (\\newcommand and options.macros)', () => {
    const ncOpts = { packages: ['base', 'newcommand'] };
    verifyStreamEquivalence(
      String.raw`\newcommand{?a}{x}\?+y`,
      ncOpts,
      [String.raw`\newcommand{?a}{x}\?`, '+y'],
      'r2-gap1/newcommand-nonletter-2chunk',
    );
    verifyStreamEquivalence(
      String.raw`\newcommand{?a}{x}\?`,
      ncOpts,
      [String.raw`\newcommand{?a}{x}\?`],
      'r2-gap1/newcommand-nonletter-1chunk',
    );
    const macroOpts = { macros: { '?a': 'x' } };
    verifyStreamEquivalence(String.raw`\?`, macroOpts, [String.raw`\?`], 'r2-gap1/options-macro-nonletter-1chunk');
    verifyStreamEquivalence(String.raw`\?+y`, macroOpts, [String.raw`\?`, '+y'], 'r2-gap1/options-macro-nonletter-2chunk');
  });
});

test('review round-2 gap 2: SeqCache does not cache op lookahead across mutable committedLimit node', async (t) => {
  await t.test('r2-2a: chunked \\sin + space + script (^, _, prime)', () => {
    const opts = { packages: ['base'] };
    verifyStreamEquivalence(String.raw`a + \sin \, ^2`, opts, [String.raw`a + \sin \, `, '^2'], 'r2-gap2/sin-thinspace-sup', { freeze: true });
    verifyStreamEquivalence(String.raw`a + \sin \quad ^2`, opts, [String.raw`a + \sin \quad `, '^2'], 'r2-gap2/sin-quad-sup', { freeze: true });
    verifyStreamEquivalence(String.raw`a + \sin \hspace{1em} _1`, opts, [String.raw`a + \sin \hspace{1em} `, '_1'], 'r2-gap2/sin-hspace-sub', { freeze: true });
    verifyStreamEquivalence(String.raw`a + \sin \; '`, opts, [String.raw`a + \sin \; `, "'"], 'r2-gap2/sin-thickspace-prime', { freeze: true });
  });

  await t.test('r2-2b: 1-char streaming a + \\sin \\, ^2', () => {
    const tex = String.raw`a + \sin \, ^2`;
    verifyStreamEquivalence(tex, { packages: ['base'] }, [...tex], 'r2-gap2/sin-thinspace-sup-1char', { freeze: true });
  });
});

test('review round-2 gap 3: relation merging preserves children on decorated relation nodes (empheq)', async (t) => {
  await t.test('r2-3a: empheq equation* with adjacent == (1chunk, 2chunk, 1char)', () => {
    const opts = { packages: ['base', 'ams', 'empheq'] };
    const tex = String.raw`\begin{empheq}[left=\empheqlbrace]{equation*}==\end{empheq}`;
    verifyStreamEquivalence(tex, opts, [tex], 'r2-gap3/empheq-rel-1chunk', { freeze: true });
    verifyStreamEquivalence(
      tex,
      opts,
      [String.raw`\begin{empheq}[left=\empheqlbrace]{equation*}=`, String.raw`=\end{empheq}`],
      'r2-gap3/empheq-rel-2chunk',
      { freeze: true },
    );
    verifyStreamEquivalence(tex, opts, [...tex], 'r2-gap3/empheq-rel-1char', { freeze: true });
  });
});

test('review round-3 gap 1: Parser.tagText partial inner-parse does not poison strict finish()', async (t) => {
  await t.test('r3-1a: unclosed \\left or environment inside \\tag{...} in equation/align (1chunk, 1char, throwOnError)', () => {
    const tex1 = String.raw`\begin{equation}\tag{$\left(a$}\end{equation}`;
    const opts = { packages: ['base', 'ams'] };
    verifyStreamEquivalence(tex1, opts, [tex1], 'r3-gap1/tag-left-1chunk', { freeze: true });
    verifyStreamEquivalence(tex1, opts, [...tex1], 'r3-gap1/tag-left-1char', { freeze: true });
    verifyStreamEquivalence(tex1, { ...opts, throwOnError: true }, [tex1], 'r3-gap1/tag-left-throw');
    const tex2 = String.raw`\begin{align}\tag{$\begin{matrix}a$}x&=1\end{align}`;
    verifyStreamEquivalence(tex2, opts, [tex2], 'r3-gap1/tag-matrix-align', { freeze: true });
  });

  await t.test('r3-1b: tagformat ref callback with unclosed \\left inside \\eqref', () => {
    const opts = {
      packages: ['base', 'ams', 'tagformat'],
      texOptions: { tagformat: { ref: () => String.raw`$\left(a$` } },
    };
    verifyStreamEquivalence(String.raw`\eqref{x}y`, opts, [String.raw`\eqref{x}y`], 'r3-gap1/tagformat-eqref-1chunk', { freeze: true });
    verifyStreamEquivalence(String.raw`\eqref{x}y`, opts, [String.raw`\eqref{x}`, 'y'], 'r3-gap1/tagformat-eqref-2chunk', { freeze: true });
  });
});

test('review round-3 gap 2: committed macro tokens resolve live p.source for \\verb and <tex-html>', async (t) => {
  await t.test('r3-2a: \\def\\v{\\verb|a}x then \\v| (2chunk, 3chunk, 1char, throwOnError)', () => {
    const opts = { packages: ['base', 'newcommand', 'verb'] };
    const tex = String.raw`\def\v{\verb|a}x\v|`;
    verifyStreamEquivalence(tex, opts, [String.raw`\def\v{\verb|a}x`, String.raw`\v|`], 'r3-gap2/macro-verb-2chunk', { freeze: true });
    verifyStreamEquivalence(tex, opts, [String.raw`\def\v{\verb|a}x`, String.raw`\v`, '|'], 'r3-gap2/macro-verb-3chunk', { freeze: true });
    verifyStreamEquivalence(tex, opts, [...tex], 'r3-gap2/macro-verb-1char', { freeze: true });
    verifyStreamEquivalence(tex, { ...opts, throwOnError: true }, [String.raw`\def\v{\verb|a}x`, String.raw`\v|`], 'r3-gap2/macro-verb-throw');
  });

  await t.test('r3-2b: \\def\\h{<tex-html>a}x then \\h</tex-html> (2chunk, 3chunk, 1char, throwOnError)', () => {
    const opts = { packages: ['base', 'newcommand', 'texhtml'], texOptions: { allowTexHTML: true } };
    const tex = String.raw`\def\h{<tex-html>a}x\h</tex-html>`;
    verifyStreamEquivalence(tex, opts, [String.raw`\def\h{<tex-html>a}x`, String.raw`\h</tex-html>`], 'r3-gap2/macro-texhtml-2chunk', { freeze: true });
    verifyStreamEquivalence(tex, opts, [String.raw`\def\h{<tex-html>a}x`, String.raw`\h</tex-ht`, 'ml>'], 'r3-gap2/macro-texhtml-3chunk', { freeze: true });
    verifyStreamEquivalence(tex, opts, [...tex], 'r3-gap2/macro-texhtml-1char', { freeze: true });
    verifyStreamEquivalence(tex, { ...opts, throwOnError: true }, [String.raw`\def\h{<tex-html>a}x`, String.raw`\h</tex-html>`], 'r3-gap2/macro-texhtml-throw');
  });

  await t.test('r3-2c (guard): configured options.macros \\verb still searches its own macro source, not p.source', () => {
    const opts = { packages: ['base', 'verb'], macros: { v: String.raw`\verb|a` } };
    verifyStreamEquivalence(String.raw`x+\v|`, opts, ['x+', String.raw`\v|`], 'r3-gap2/configured-macro-verb-isolation');
  });
});

test('review round-3 gap 3: Stream.consumed partial-peek inflation does not poison strict finish() under maxTokens', async (t) => {
  await t.test('r3-3a: macro single-token args under tight maxTokens (base+newcommand)', () => {
    const tex = String.raw`\def\f#1{#1}\f a\f b\f c`;
    verifyStreamEquivalence(tex, { maxTokens: 17 }, [tex], 'r3-gap3/macro-maxtokens-17', { freeze: true });
    verifyStreamEquivalence(tex, { maxTokens: 17, throwOnError: true }, [tex], 'r3-gap3/macro-maxtokens-17-throw');
  });

  await t.test('r3-3b: ams \\genfrac under tight maxTokens', () => {
    const chunks = [String.raw`\genfrac(]0012+`, 'x'];
    verifyStreamEquivalence(chunks.join(''), { packages: ['base', 'ams'], maxTokens: 11 }, chunks, 'r3-gap3/genfrac-maxtokens-11', { freeze: true });
  });

  await t.test('r3-3c: begingroup \\def under tight maxTokens', () => {
    const chunks = [String.raw`\def\a{x}a+`, String.raw`b+\a`];
    verifyStreamEquivalence(chunks.join(''), { packages: ['base', 'newcommand', 'begingroup'], maxTokens: 10 }, chunks, 'r3-gap3/begingroup-maxtokens-10', { freeze: true });
  });

  await t.test('r3-3d (fuzz-found): unclosed brace takeGroup() miss marks touchedEOF so Token limit exceeded is not latched before } arrives', () => {
    const tex = String.raw`\goodbreak  \genfrac(]0012+x \genfrac(]0012+x \! \begin{aligned}`;
    verifyStreamEquivalence(tex, { packages: ['base', 'ams'], maxTokens: 35 }, [...tex], 'r3-gap3/takegroup-unclosed-maxtokens-35', { freeze: true });
    verifyStreamEquivalence(tex, { packages: ['base', 'ams'], maxTokens: 41 }, [...tex], 'r3-gap3/takegroup-unclosed-maxtokens-41', { freeze: true });
  });
});

test('review round-4 gap 1: non-macro token retention (\\sqrt[...] optional arg) resolves live p.source for \\verb and <tex-html>', async (t) => {
  await t.test('r4-1a: \\sqrt[\\verb|]{ + }| without macros (2chunk, 1char, throwOnError, backslash delim, later \\def)', () => {
    const opts = { packages: ['base', 'verb'] };
    const tex = String.raw`\sqrt[\verb|]{}|`;
    verifyStreamEquivalence(tex, opts, [String.raw`\sqrt[\verb|]{`, '}|'], 'r4-gap1/sqrt-verb-2chunk', { freeze: true });
    verifyStreamEquivalence(tex, opts, [...tex], 'r4-gap1/sqrt-verb-1char', { freeze: true });
    verifyStreamEquivalence(tex, { ...opts, throwOnError: true }, [String.raw`\sqrt[\verb|]{`, '}|'], 'r4-gap1/sqrt-verb-throw');
    verifyStreamEquivalence(
      String.raw`\sqrt[\verb\a]{x}\b`,
      opts,
      [String.raw`\sqrt[\verb\a]{x`, String.raw`}\b`],
      'r4-gap1/sqrt-verb-backslash-delim',
      { freeze: true },
    );
    verifyStreamEquivalence(
      String.raw`\sqrt[\verb|a]{x\def\z{1}}|`,
      { packages: ['base', 'newcommand', 'verb'] },
      [String.raw`\sqrt[\verb|a]{x`, String.raw`\def\z{1}}|`],
      'r4-gap1/sqrt-verb-later-def',
      { freeze: true },
    );
  });

  await t.test('r4-1b: \\sqrt[<tex-html>]{ + }</tex-html> without macros (2chunk, 1char, throwOnError)', () => {
    const opts = { packages: ['base', 'texhtml'], texOptions: { allowTexHTML: true } };
    const tex = String.raw`\sqrt[<tex-html>]{}</tex-html>`;
    verifyStreamEquivalence(tex, opts, [String.raw`\sqrt[<tex-html>]{`, '}</tex-html>'], 'r4-gap1/sqrt-texhtml-2chunk', { freeze: true });
    verifyStreamEquivalence(tex, opts, [...tex], 'r4-gap1/sqrt-texhtml-1char', { freeze: true });
    verifyStreamEquivalence(tex, { ...opts, throwOnError: true }, [String.raw`\sqrt[<tex-html>]{`, '}</tex-html>'], 'r4-gap1/sqrt-texhtml-throw');
  });
});

// ---------------------------------------------------------------------------
// Seeded property fuzzer across all fast-path packages, registered names
// (including non-letter names), scripts/primes, spacing, relations, delimiters,
// environments, macros, braces, and random chunk boundaries.
// Controlled via env FUZZ_SEEDS / FUZZ_PER_SEED for extended hunts; defaults to
// a fast deterministic subset (~1-2s) during routine unit test runs.
// ---------------------------------------------------------------------------
const FALLBACK_PACKAGE_NAMES = new Set(['setoptions', 'require', 'autoload']);
const FAST_PATH_PACKAGES = registeredPackages.filter((p) => !FALLBACK_PACKAGE_NAMES.has(p.name));
const PACKAGE_BY_NAME = new Map(FAST_PATH_PACKAGES.map((p) => [p.name, p]));
const OPTIONAL_FAST_PACKAGE_NAMES = FAST_PATH_PACKAGES.map((p) => p.name).filter((n) => n !== 'base');

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function pickInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function generateFuzzCase(seed, caseIndex) {
  const rng = makeRng(((seed * 2654435761) ^ (caseIndex * 2246822519)) >>> 0);

  // Choose random fast-path package subset (always including base).
  const pkgSet = new Set(['base']);
  const extraCount = pickInt(rng, 1, 6);
  for (let i = 0; i < extraCount; i++) {
    pkgSet.add(pick(rng, OPTIONAL_FAST_PACKAGE_NAMES));
  }
  if (rng() < 0.55) pkgSet.add('newcommand');
  if (rng() < 0.45) pkgSet.add('ams');
  const packages = [...pkgSet];

  // Introspect registered command names (letter & non-letter) from active packages.
  const letterCmds = [];
  const nonLetterCmds = [];
  const nonLetterPrefixes = [];
  const envNames = [];
  for (const name of packages) {
    const pkg = PACKAGE_BY_NAME.get(name);
    if (!pkg) continue;
    for (const cmd of Object.keys(pkg.commands ?? {})) {
      if (/^[a-zA-Z]+$/.test(cmd)) letterCmds.push(cmd);
      else if (cmd.length > 0) {
        nonLetterCmds.push(cmd);
        if (cmd.length > 1) nonLetterPrefixes.push(cmd[0]);
      }
    }
    for (const env of Object.keys(pkg.environments ?? {})) envNames.push(env);
  }

  // Random options (strictly fast-path: no prior, no setoptions/require/autoload).
  const options = {
    packages,
    display: rng() < 0.5,
    output: rng() < 0.3 ? 'mathjax' : 'native',
  };
  if (rng() < 0.2) options.throwOnError = true;
  if (rng() < 0.12) options.partial = true;
  if (rng() < 0.3) {
    const tagChoices = pkgSet.has('ams')
      ? ['none', 'all', 'ams']
      : pkgSet.has('cases')
        ? ['none', 'all', 'cases']
        : ['none', 'all'];
    options.tags = pick(rng, tagChoices);
  }
  if (rng() < 0.25) options.tagSide = 'left';
  if (rng() < 0.15) options.decimalSeparator = ',';
  if (rng() < 0.12) options.maxTokens = pickInt(rng, 6, 48);
  if (rng() < 0.12) options.maxNodes = pickInt(rng, 6, 64);
  if (rng() < 0.08) options.numberPattern = pick(rng, [/[0-9]+(?:\.[0-9]+)?/, /[0-9]+(?:,[0-9]+)?/]);
  if (rng() < 0.08) options.identifierPattern = /[a-zA-Z]+/;
  if (rng() < 0.25) {
    options.macros = {
      '?a': 'x',
      '@z': 'y',
      foo: '1',
      fo: '2',
      pair: ['{#1+#2}', 2],
      ...(pkgSet.has('verb') && rng() < 0.4 ? { cfgv: String.raw`\verb|a` } : {}),
    };
  }
  if (pkgSet.has('texhtml') && rng() < 0.7) {
    options.texOptions = { ...(options.texOptions ?? {}), allowTexHTML: true };
  }
  if (pkgSet.has('tagformat') && rng() < 0.5) {
    const tfMode = pickInt(rng, 0, 2);
    options.texOptions = {
      ...(options.texOptions ?? {}),
      tagformat:
        tfMode === 0
          ? { tag: (n) => `[$\\alpha_{${n}}$]`, ref: (t) => `($\\beta ${t}$)` }
          : tfMode === 1
            ? { tag: (n) => `(${n})`, ref: () => String.raw`$\left(a$` }
            : { tag: () => String.raw`$\begin{matrix}a$`, ref: (t) => `[${t}]` },
    };
  }
  if (pkgSet.has('configmacros') && rng() < 0.4) {
    options.texOptions = {
      ...(options.texOptions ?? {}),
      macros: { cfgm: 'z', '!c': 'w' },
      environments: { cfge: ['\\left(', '\\right)'] },
    };
  }

  const validBiased = caseIndex % 2 === 0;
  const spaces = [String.raw`\,`, String.raw`\;`, String.raw`\:`, String.raw`\!`, String.raw`\ `, String.raw`\quad`, String.raw`\qquad`, String.raw`\hspace{1em}`, String.raw`\mspace{2mu}`, String.raw`\textstyle\,`];
  const ops = [String.raw`\sin`, String.raw`\cos`, String.raw`\lim`, String.raw`\sum`, String.raw`\int`, String.raw`\log`, String.raw`\det`];
  const rels = ['=', '<', '>', String.raw`\le`, String.raw`\ge`, String.raw`\neq`, String.raw`\equiv`, String.raw`\sim`, String.raw`\mathrel{=}`, '==', '<='];
  const validScripts = ['^2', '_1', "'", "''", '^2_1', '_1^2', String.raw`^\alpha`, String.raw`^{\frac{1}{2}}`];
  const scripts = validBiased ? validScripts : [...validScripts, '^'];
  const atoms = ['x', 'y', '1', '2.5', 'a+b', '{}', String.raw`\alpha`, String.raw`\beta`, '\uD835\uDD4F'];
  const validLeftDelims = ['(', '[', String.raw`\{`, '|', '.', String.raw`\langle`];
  const leftDelims = validBiased ? validLeftDelims : [...validLeftDelims, String.raw`\@`, String.raw`\?`];
  const rightDelims = [')', ']', String.raw`\}`, '|', '.', String.raw`\rangle`];

  const fragmentCount = validBiased ? pickInt(rng, 5, 14) : pickInt(rng, 3, 10);
  const parts = [];
  for (let i = 0; i < fragmentCount; i++) {
    const roll = rng();
    if (roll < 0.16) {
      // Operator + spacing + optional script/prime (stresses SeqCache & funcApp lookahead),
      // both top-level and nested inside \frac / { } / \sqrt.
      const op = pick(rng, ops);
      const sp = rng() < 0.7 ? pick(rng, spaces) : '';
      const sc = rng() < 0.75 ? pick(rng, scripts) : '';
      const expr = `${op} ${sp}${sc}`;
      if (rng() < 0.25) parts.push(`\\frac{1}{a+${expr}+b}`);
      else if (rng() < 0.2) parts.push(`{a+${expr}}`);
      else parts.push(expr);
    } else if (roll < 0.28) {
      // Relation / adjacent relations / colored & styled relations / scripted relations.
      const r1 = pick(rng, rels);
      const r2 = rng() < 0.55 ? pick(rng, rels) : '';
      const sc = rng() < 0.25 ? pick(rng, validScripts) : '';
      if (pkgSet.has('color') && rng() < 0.4) {
        parts.push(`{\\color{red}${r1}}${r2}${sc}`);
      } else if (rng() < 0.25) {
        parts.push(`${r1}\\mathrel{${r2 || '='}}${sc}`);
      } else {
        parts.push(`${r1}${r2}${sc}`);
      }
    } else if (roll < (validBiased ? 0.34 : 0.42)) {
      // Registered package command (including non-letter commands & truncated prefixes).
      if (!validBiased && nonLetterPrefixes.length && rng() < 0.35) {
        parts.push('\\' + pick(rng, nonLetterPrefixes));
      } else if (nonLetterCmds.length && rng() < 0.3) {
        const c = pick(rng, nonLetterCmds);
        parts.push('\\' + (c.length === 1 ? c : c[0]));
      } else if (letterCmds.length) {
        const c = pick(rng, letterCmds);
        const cut = !validBiased && rng() < 0.3 && c.length > 2 ? c.slice(0, pickInt(rng, 1, c.length - 1)) : c;
        parts.push(rng() < 0.5 ? `\\${cut}{x}` : `\\${cut} `);
      }
    } else if (roll < 0.47) {
      // \left ... \middle ... \right delimiters.
      const l = pick(rng, leftDelims);
      const r = pick(rng, rightDelims);
      const body = pick(rng, atoms) + (rng() < 0.35 ? String.raw`\middle|` + pick(rng, atoms) : '');
      parts.push(validBiased || rng() < 0.85 ? `\\left${l}${body}\\right${r}` : `\\left${l}${body}`);
    } else if (roll < 0.60) {
      // Braces, infix fractions (both braced and top-level), \frac, \sqrt, style/color scopes.
      const choice = pickInt(rng, 0, validBiased ? 8 : 9);
      if (choice === 0) parts.push(`{${pick(rng, atoms)}+${pick(rng, atoms)}}`);
      else if (choice === 1) parts.push(`{${pick(rng, atoms)}\\over ${pick(rng, atoms)}}`);
      else if (choice === 2) parts.push(`{${pick(rng, atoms)}\\atop ${pick(rng, atoms)}}`);
      else if (choice === 3) parts.push(`{${pick(rng, atoms)}\\choose ${pick(rng, atoms)}}`);
      else if (choice === 4) parts.push(`\\frac{${pick(rng, atoms)}}{${pick(rng, atoms)}}`);
      else if (choice === 5) parts.push(rng() < 0.5 ? `\\sqrt[3]{${pick(rng, atoms)}}` : `\\sqrt{${pick(rng, atoms)}}`);
      else if (choice === 6) parts.push(`${pick(rng, [String.raw`\displaystyle`, String.raw`\textstyle`, String.raw`\scriptstyle`])} ${pick(rng, atoms)}`);
      else if (choice === 7) parts.push(pkgSet.has('color') ? `\\color{red} ${pick(rng, atoms)}` : `\\frac{1}{${pick(rng, atoms)}+${pick(rng, atoms)}\\over ${pick(rng, atoms)}}`);
      else if (choice === 8) parts.push(`\\frac{1}{${pick(rng, atoms)}+${pick(rng, atoms)}}`);
      else parts.push(rng() < 0.5 ? `{${pick(rng, atoms)}` : `${pick(rng, atoms)}}`);
    } else if (roll < 0.74) {
      // Macro definition, \let, \begingroup, and rollback-prone speculative tails WITH observers
      // (chunker intentionally splits between `\f` and `o` so `\f` executes and then rolls back!).
      const rollbackPool = [
        String.raw`\def\f{x+1}\def\fo{y}\fo+z`,
        String.raw`\def\f#1{#1}\f a\f b\f c`,
        String.raw`\def\f{1}\let\a=\f\a`,
        String.raw`\def\f{\displaystyle}\def\fo{y}\fo+\sum_0^1 x`,
        String.raw`\def\f{a\over b}\def\fo{y}\fo+c`,
        String.raw`\def\f{\hsize 5em}\def\fo{y}\fo+x`,
        String.raw`\def\f{\goodbreak}\def\fo{y}\fo+x`,
        String.raw`\def\f{\nonscript}\def\fo{y}\fo\,x`,
        String.raw`\def\f{\def\zz{9}}\def\fo{y}\fo+\zz`,
        String.raw`\def\f{\newcolumntype{C}{c}}\def\fo{y}\fo\begin{array}{C}a\end{array}`,
        String.raw`\sum\def\f{\limits}\def\fo{}\fo_0^1`,
        String.raw`x\def\f{^2}\def\fo{}\fo^3`,
        String.raw`\gdef\gg{3}\gg`,
        String.raw`\def\tw#1#2{#1+#2}\tw{a}{b}`,
      ];
      if (pkgSet.has('verb') && pkgSet.has('newcommand')) {
        rollbackPool.push(
          String.raw`\def\v{\verb|a}x\v|`,
          String.raw`\def\v{\verb|a}\def\w{\v}y\w|`,
          String.raw`\let\p=|\verb\p a|`,
        );
        if (options.macros?.cfgv) rollbackPool.push(String.raw`x+\cfgv|`);
      }
      if (pkgSet.has('texhtml') && pkgSet.has('newcommand')) {
        rollbackPool.push(
          String.raw`\def\h{<tex-html>a}x\h</tex-html>`,
          String.raw`\def\h{<tex-html><b>a</b>}x\h</tex-html>`,
        );
      }
      if (pkgSet.has('ams')) {
        rollbackPool.push(
          String.raw`\def\f{\tag{1}}\def\fo{y}\fo\tag{2}`,
          String.raw`\def\f{\notag}\def\fo{y}\fo+x`,
          String.raw`\def\f{\begin{equation}\label{rl1}a=1\end{equation}}\def\fo{y}\fo\begin{equation}b=2\end{equation}\ref{rl1}`,
          String.raw`\def\f{\DeclareMathOperator{\myop}{op}}\def\fo{y}\fo\myop x`,
          String.raw`\genfrac(]0012+x`,
        );
      }
      if (pkgSet.has('color')) {
        rollbackPool.push(
          String.raw`\def\f{\definecolor{rc}{RGB}{9,8,7}\color{rc}}\def\fo{y}\fo+\color{rc}x`,
          String.raw`\def\f{\color{red}}\def\fo{y}\fo+x`,
        );
      }
      if (pkgSet.has('mathtools')) {
        rollbackPool.push(
          String.raw`\def\f{\mathtoolsset{use-unicode=true}}\def\fo{y}\fo+\coloneqq x`,
          String.raw`\def\f{\newtagform{tf}{[}{]}\usetagform{tf}}\def\fo{y}\fo\begin{equation}x=1\end{equation}`,
          String.raw`\def\f{\DeclarePairedDelimiter{\myabs}{\lvert}{\rvert}}\def\fo{y}\fo\myabs{x}`,
        );
      }
      if (pkgSet.has('amscd')) {
        rollbackPool.push(String.raw`\def\f{\minCDarrowwidth 5em}\def\fo{y}\fo\begin{CD}A @>f>> B\end{CD}`);
      }
      if (pkgSet.has('unicode')) {
        rollbackPool.push(String.raw`\def\f{\unicode[Times]{x41}}\def\fo{y}\fo\unicode{x41}`);
      }
      if (pkgSet.has('begingroup')) {
        rollbackPool.push(
          String.raw`\begingroup\def\f{9}\f\endgroup`,
          String.raw`\def\f{\begingroup\def\z{1}}\def\fo{y}\fo\endgroup`,
        );
      }
      if (pkgSet.has('newcommand')) {
        rollbackPool.push(String.raw`\def\f{\newenvironment{mye}{(}{)}}\def\fo{y}\fo\begin{mye}x\end{mye}`);
        if (!validBiased) rollbackPool.push(String.raw`\newcommand{?a}{x}\?`);
      }
      if (options.macros) rollbackPool.push(String.raw`\foo+\fo`);
      parts.push(pick(rng, rollbackPool));
    } else if (roll < 0.85) {
      // Environments (ams, empheq, cases, mathtools, amscd, bussproofs, colortbl, array).
      const envPool = [
        String.raw`\begin{array}{cc}a&b\\c&d\end{array}`,
      ];
      if (pkgSet.has('ams')) {
        envPool.push(
          String.raw`\begin{aligned}a&=b\\c&=d\end{aligned}`,
          String.raw`\begin{matrix}a&b\\c&d\end{matrix}`,
          String.raw`\begin{equation*}a==b\end{equation*}`,
          String.raw`\begin{cases}1&x>0\\0&x\le 0\end{cases}`,
          String.raw`\begin{gather*}a\\b\end{gather*}`,
          String.raw`\begin{multline*}a+b\\c+d\end{multline*}`,
        );
        if (i === 0) {
          envPool.push(
            String.raw`\begin{equation}\label{e1}x=1\end{equation}\ref{e1}`,
            String.raw`\begin{equation}\tag{$\alpha+1$}x=1\end{equation}`,
            String.raw`\begin{equation}\tag{$\left(a$}x=1\end{equation}`,
            String.raw`\begin{align}\tag{$\begin{matrix}a$}x&=1\end{align}`,
            String.raw`\eqref{e1}+y`,
          );
        }
      }
      if (pkgSet.has('empheq') && pkgSet.has('ams')) {
        envPool.push(
          String.raw`\begin{empheq}[left=\empheqlbrace]{equation*}==\end{empheq}`,
          String.raw`\begin{empheq}[left=\empheqlbrace]{equation*}a==b\end{empheq}`,
          String.raw`\begin{empheq}[left=\empheqlbrace]{equation*}=\color{red}=\end{empheq}`,
          String.raw`\begin{empheq}[right=\empheqrbrack]{align*}a&=b\\c&=d\end{empheq}`,
        );
      }
      if (pkgSet.has('cases') && pkgSet.has('ams')) {
        envPool.push(String.raw`\begin{subnumcases}{f(x)=}1&x>0\\0&x\le 0\end{subnumcases}`);
      }
      if (pkgSet.has('colortbl') && pkgSet.has('color')) {
        envPool.push(String.raw`\begin{array}{cc}\rowcolor{red}a&b\\c&\cellcolor{blue}d\end{array}`);
      }
      if (pkgSet.has('amscd')) envPool.push(String.raw`\begin{CD}A @>f>> B\end{CD}`);
      if (pkgSet.has('bussproofs')) envPool.push(String.raw`\begin{prooftree}\AxiomC{$A$}\UnaryInfC{$B$}\end{prooftree}`);
      if (!validBiased && envNames.length && rng() < 0.2) {
        const e = pick(rng, envNames);
        envPool.push(`\\begin{${e}}x\\end{${e}}`);
      }
      const chosen = pick(rng, envPool);
      parts.push(validBiased || rng() < 0.85 ? chosen : chosen.slice(0, Math.max(8, Math.floor(chosen.length * 0.6))));
    } else if (roll < (validBiased ? 0.98 : 0.92)) {
      // Package-specific & subtle constructs.
      const specials = [
        String.raw`\sum\limits_0^1 x`,
        String.raw`\int\nolimits_a^b f`,
        String.raw`\not=`,
        String.raw`\buildrel a\over b`,
        String.raw`\smash[t]{x}`,
        String.raw`\nonscript\,`,
        String.raw`\text{hi $x+1$}`,
        pick(rng, atoms) + pick(rng, validScripts),
      ];
      if (!validBiased) specials.push(String.raw`\limits`, String.raw`\nolimits`, String.raw`\hsize 5em `, String.raw`\goodbreak `);
      if (pkgSet.has('ams')) specials.push(String.raw`\operatorname{op} `, String.raw`\xrightarrow[a]{b}`, String.raw`\sideset{_a^b}{_c^d}\sum`);
      if (pkgSet.has('color')) specials.push(String.raw`{\definecolor{c1}{RGB}{1,2,3}\color{c1}x}`, String.raw`\textcolor{red}{x}`);
      if (pkgSet.has('physics')) specials.push(String.raw`\qty(x+1)`, String.raw`\dv{f}{x}`, String.raw`\bra{x}\ket{y}`, String.raw`\sin(x)`);
      if (pkgSet.has('braket')) specials.push(String.raw`\braket{x|y}`, String.raw`\set{x|y}`, String.raw`\Ket{a}`);
      if (pkgSet.has('mhchem')) specials.push(String.raw`\ce{H2O -> H+ + OH-}`);
      if (pkgSet.has('verb')) {
        specials.push(
          String.raw`\verb|a+b|`,
          String.raw`\verb*+a b+`,
          String.raw`\sqrt[\verb|]{x}|`,
          String.raw`\sqrt[\verb|a]{x+y}|`,
          String.raw`\sqrt[\verb\a]{x}\b`,
          String.raw`\root \verb|a \of {x}|`,
        );
        if (pkgSet.has('ams')) specials.push(String.raw`\xrightarrow[\verb|a]{b}|`);
      }
      if (pkgSet.has('unicode')) specials.push(String.raw`\unicode{x41}`, String.raw`\char"41`);
      if (pkgSet.has('texhtml')) {
        specials.push(
          '<tex-html><span>x</span></tex-html>',
          String.raw`\sqrt[<tex-html>]{x}</tex-html>`,
          String.raw`\sqrt[<tex-html><b>a</b>]{x+y}</tex-html>`,
          String.raw`\root <tex-html>a \of {x}</tex-html>`,
        );
        if (pkgSet.has('ams')) specials.push(String.raw`\xrightarrow[<tex-html>a]{b}</tex-html>`);
      }
      if (pkgSet.has('textmacros')) specials.push(String.raw`\text{ab \textbf{cd} $x^2$}`);
      if (pkgSet.has('mathtools')) specials.push(String.raw`\coloneqq `, String.raw`\cramped{x^2}`, String.raw`\mathclap{abc}`, String.raw`\splitfrac{a}{b}`);
      if (pkgSet.has('bbm')) specials.push(String.raw`\mathbbm{R}`);
      if (pkgSet.has('bboldx')) specials.push(String.raw`\mathbb{R}`);
      if (pkgSet.has('dsfont')) specials.push(String.raw`\mathds{1}`);
      if (pkgSet.has('upgreek')) specials.push(String.raw`\upalpha`);
      if (pkgSet.has('gensymb')) specials.push(String.raw`90\degree`);
      if (pkgSet.has('cancel')) specials.push(String.raw`\cancel{x+1}`);
      if (pkgSet.has('bbox')) specials.push(String.raw`\bbox[2pt]{x}`);
      if (pkgSet.has('enclose')) specials.push(String.raw`\enclose{box}{x}`);
      if (pkgSet.has('units')) specials.push(String.raw`\nicefrac{1}{2}`, String.raw`\unit[3]{m}`);
      if (pkgSet.has('boldsymbol')) specials.push(String.raw`\boldsymbol{x+1}`);
      if (pkgSet.has('extpfeil')) specials.push(String.raw`\xtwoheadrightarrow[a]{b}`);
      if (pkgSet.has('centernot')) specials.push(String.raw`\centernot\longrightarrow`);
      if (pkgSet.has('action')) specials.push(String.raw`\mathtip{x}{y}`);
      if (pkgSet.has('html')) specials.push(String.raw`\href{https://example.com}{x}`);
      parts.push(pick(rng, specials));
    } else {
      // Edge tokens: comments, bare backslash, lone surrogate, invalid XML char, script on empty.
      parts.push(
        validBiased
          ? pick(rng, ['%c\n', '\uD835\uDD4F', '+'])
          : pick(rng, ['%c\n', '%eof', '\\', '\uD835', '\uD835\uDD4F', '\u0001', '^2', '_1', "'", '+']),
      );
    }
  }

  const tex = parts.join(rng() < 0.5 ? '' : ' ');

  // Random chunking: mix of 1-char, narrow random, wider random, and adversarial cuts.
  let chunks;
  const chunkMode = rng();
  if (chunkMode < 0.25 && tex.length <= 45) {
    chunks = [...tex];
  } else if (chunkMode < 0.65) {
    chunks = [];
    for (let off = 0; off < tex.length; ) {
      const w = pickInt(rng, 1, chunkMode < 0.45 ? 3 : 8);
      chunks.push(tex.slice(off, off + w));
      off += w;
    }
  } else {
    // Cut specifically at tricky token/syntax boundaries (including mid-control-word `\f|o` rollbacks).
    chunks = [];
    let off = 0;
    while (off < tex.length) {
      let next = Math.min(tex.length, off + pickInt(rng, 1, 9));
      for (let k = off + 1; k < next; k++) {
        const ch = tex[k];
        if (
          ch === '^' || ch === '_' || ch === "'" || ch === '\\' || ch === '{' || ch === '}' || ch === '=' ||
          (ch === 'o' && k >= 2 && tex[k - 2] === '\\' && tex[k - 1] === 'f')
        ) {
          if (rng() < 0.7) { next = k; break; }
        }
      }
      chunks.push(tex.slice(off, next));
      off = next;
    }
  }
  if (!chunks.length) chunks = [''];

  return { tex, options, chunks };
}

test('seeded property fuzzer: random fast-path packages, registered commands, and TeX constructs match batch at every chunk', (t) => {
  const numSeeds = Number(process.env.FUZZ_SEEDS ?? 5);
  const perSeed = Number(process.env.FUZZ_PER_SEED ?? 30);
  const baseSeed = Number(process.env.FUZZ_BASE_SEED ?? 20261217);
  let totalCases = 0;
  let totalAppendChecks = 0;
  let totalFinishChecks = 0;

  for (let s = 0; s < numSeeds; s++) {
    const seed = baseSeed + s;
    for (let c = 0; c < perSeed; c++) {
      const { tex, options, chunks } = generateFuzzCase(seed, c);
      verifyStreamEquivalence(
        tex,
        options,
        chunks,
        `fuzz(seed=${seed},case=${c},pkgs=${options.packages.join(',')})`,
        { freeze: true },
      );
      totalCases++;
      totalAppendChecks += chunks.length;
      totalFinishChecks++;
    }
  }

  t.diagnostic(
    JSON.stringify({
      seeds: numSeeds,
      baseSeed,
      perSeed,
      totalCases,
      totalAppendChecks,
      totalFinishChecks,
      totalCheckpoints: totalAppendChecks + totalFinishChecks,
    }),
  );
});

test('exhaustive fast-path command & environment sweep: every registered command (letter & non-letter) and environment across all 40 fast-path packages', (t) => {
  let commandChecks = 0;
  let envChecks = 0;
  let appendChecks = 0;
  for (const pkg of FAST_PATH_PACKAGES) {
    const packages = pkg.name === 'base' ? ['base'] : ['base', pkg.name];
    const rollbackPackages = [...new Set(['base', 'newcommand', pkg.name])];
    const opts = {
      packages,
      ...(pkg.name === 'texhtml' ? { texOptions: { allowTexHTML: true } } : {}),
    };
    const rollbackOpts = {
      packages: rollbackPackages,
      ...(pkg.name === 'texhtml' ? { texOptions: { allowTexHTML: true } } : {}),
    };
    const seenPrefixes = new Set();
    for (const cmd of Object.keys(pkg.commands ?? {})) {
      const token = /^[a-zA-Z]+$/.test(cmd) ? `\\${cmd}` : `\\${cmd[0]}`;
      const key = `${pkg.name}:${token}`;
      if (seenPrefixes.has(key)) continue;
      seenPrefixes.add(key);
      // 1. Cut right after the command token so any EOF/unfinishedControl bug surfaces immediately.
      const chunks1 = [`x+${token}`, '^2+y'];
      verifyStreamEquivalence(chunks1.join(''), opts, chunks1, `cmd-sweep-eof/${pkg.name}/${cmd}`);
      // 2. Commit the command after `\sin` + space, then attach a script so any SeqCache/lastNode bug surfaces.
      const chunks2 = [`a+\\sin ${token} `, '^2+y'];
      verifyStreamEquivalence(chunks2.join(''), opts, chunks2, `cmd-sweep-commit/${pkg.name}/${cmd}`);
      // 3. Commit the command with 1-arg `{x}` after `\sin`, then attach a script.
      const chunks3 = [`a+\\sin ${token}{x} `, '^2+y'];
      verifyStreamEquivalence(chunks3.join(''), opts, chunks3, `cmd-sweep-arg1/${pkg.name}/${cmd}`);
      // 4. Commit the command after `=` + space, then follow with `=` so any relation-merge bug surfaces.
      const chunks4 = [`a=${token} `, '=b'];
      verifyStreamEquivalence(chunks4.join(''), opts, chunks4, `cmd-sweep-rel/${pkg.name}/${cmd}`);
      // 5. Execute the command inside a rolled-back speculative tail (`\f` -> `\fo`), then observe after rollback.
      const chunks5 = [`a+\\def\\f{${token}{x}}\\def\\fo{b}\\f`, `o+${token}{x}+c`];
      verifyStreamEquivalence(chunks5.join(''), rollbackOpts, chunks5, `cmd-sweep-rollback/${pkg.name}/${cmd}`);
      commandChecks++;
      appendChecks += chunks1.length + chunks2.length + chunks3.length + chunks4.length + chunks5.length;
    }
    for (const env of Object.keys(pkg.environments ?? {})) {
      const envPkgs = [...new Set(['base', 'ams', 'newcommand', pkg.name])];
      const envOpts = { packages: envPkgs, display: true, tags: 'ams' };
      const c1 = [`a+\\begin{${env}}x&y`, `\\\\z&w\\end{${env}}+b`];
      verifyStreamEquivalence(c1.join(''), envOpts, c1, `env-sweep-split/${pkg.name}/${env}`);
      const c2 = [`a+\\def\\f{\\begin{${env}}x\\end{${env}}}\\def\\fo{b}\\f`, `o+\\begin{${env}}y\\end{${env}}`];
      verifyStreamEquivalence(c2.join(''), envOpts, c2, `env-sweep-rollback/${pkg.name}/${env}`);
      envChecks++;
      appendChecks += c1.length + c2.length;
    }
  }
  t.diagnostic(JSON.stringify({ fastPathPackages: FAST_PATH_PACKAGES.length, commandChecks, envChecks, appendChecks }));
});
