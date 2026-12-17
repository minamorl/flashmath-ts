import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {cases as benchCases, chunksFor} from '../../bench/streaming/cases.mjs';
import {chromium} from '../fixtures/native-layout/node_modules/playwright/index.mjs';
import {replayStreaming} from '../fixtures/streaming/replay.mjs';

const fixtureDir = fileURLToPath(new URL('../fixtures/streaming', import.meta.url));
const adapterPath = join(fixtureDir, 'streaming-math.mjs');
const exampleFixture = JSON.parse(await readFile(join(fixtureDir, 'example.json'), 'utf8'));

async function runReplay(t, chunks, options = {}) {
  assert.ok(process.env.TMPDIR, 'TMPDIR required');
  const temp = await mkdtemp(join(process.env.TMPDIR, 'flashmath-streaming-public-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const trace = await replayStreaming({
    adapterPath,
    chunks,
    options,
    outputDir: join(temp, 'replay'),
  });
  assert.deepEqual(trace.consoleMessages, []);
  for (const update of trace.updates) {
    assert.equal(update.mathCount, 1, `step ${update.step}: expected 1 <math>`);
    assert.equal(update.merrorCount, 0, `step ${update.step}: expected 0 <merror>`);
  }
  return trace;
}

test('Chromium replay with StreamingMath adapter: example.json retains all committed DOM nodes and emits zero merror', {timeout: 30000}, async t => {
  const {chunks, options} = exampleFixture;
  const trace = await runReplay(t, chunks, {...options, doneOnStep: chunks.length});
  assert.equal(trace.updates.length, 5);

  // Pure extension steps (step 2: +y, step 3: +\frac{a}{, step 5: +c & done: true) have zero replacements/removals.
  for (const stepIdx of [1, 2, 4]) {
    const u = trace.updates[stepIdx];
    assert.equal(u.nodes.replaced, 0, `step ${u.step}: replaced=${u.nodes.replaced}`);
    assert.equal(u.nodes.removed, 0, `step ${u.step}: removed=${u.nodes.removed}`);
    assert.equal(u.nodes.retained, u.nodes.previous, `step ${u.step}: all previous nodes retained`);
  }

  // Step 4 closes \frac{a}{ -> b}: ONLY the uncommitted empty denominator <mrow> placeholder is replaced by <mi>b</mi>.
  // Every committed node (<math>, x, +, 1, +, y, +, <mfrac>, numerator <a>) stays retained.
  const step4 = trace.updates[3];
  assert.equal(step4.nodes.removed, 0, 'step 4: zero removals');
  assert.equal(step4.nodes.replaced, 1, 'step 4: only placeholder denominator replaced');
  const replacedGeom = step4.geometry.filter(g => g.match === 'replaced');
  assert.equal(replacedGeom.length, 1);
  assert.equal(replacedGeom[0].before.tag, 'mrow');
  assert.equal(replacedGeom[0].after.tag, 'mi');
  const retainedTags = step4.geometry.filter(g => g.match === 'retained').map(g => g.before.tag);
  assert.deepEqual(retainedTags, ['math', 'mi', 'mo', 'mn', 'mo', 'mi', 'mo', 'mfrac', 'mi']);

  console.log(
    `screen_run: Chromium ${trace.chromium} / React ${trace.react}; example.json 5 steps; merrors=0; ` +
    `replaced=${trace.updates.map(u => u.nodes.replaced).join(',')}; removed=${trace.updates.map(u => u.nodes.removed).join(',')}`,
  );
});

test('Chromium replay with StreamingMath adapter: Fragment forest growth, open denominator, and \\sin have zero replacements and zero removals', {timeout: 60000}, async t => {
  // 1) mixed-medium term chunks (16 terms = 31 top-level siblings, crossing Fragment boundaries 8->9, 16->17, 24->25) + finish.
  const mixedMedium = benchCases.find(c => c.id === 'mixed-medium');
  const mixedChunks = [...chunksFor(mixedMedium, 'term'), ''];
  const mixedTrace = await runReplay(t, mixedChunks, {display: true, doneOnStep: mixedChunks.length});
  for (let i = 1; i < mixedTrace.updates.length; i++) {
    const u = mixedTrace.updates[i];
    assert.equal(u.nodes.replaced, 0, `mixed-medium step ${u.step}: replaced=${u.nodes.replaced}`);
    assert.equal(u.nodes.removed, 0, `mixed-medium step ${u.step}: removed=${u.nodes.removed}`);
    assert.equal(u.nodes.retained, u.nodes.previous, `mixed-medium step ${u.step}: all previous nodes retained`);
  }

  // 2) Open denominator \frac{1}{a+b...} keeps <math>, <mfrac>, numerator 1, denominator <mrow>, and all committed terms retained.
  const denomChunks = [String.raw`\frac{1}{a+b`, '+c', String.raw`+\sqrt{d}`, String.raw`+\frac{e}{f}`, '+g}', ''];
  const denomTrace = await runReplay(t, denomChunks, {display: true, doneOnStep: denomChunks.length});
  for (let i = 1; i < denomTrace.updates.length; i++) {
    const u = denomTrace.updates[i];
    assert.equal(u.nodes.replaced, 0, `open-denom step ${u.step}: replaced=${u.nodes.replaced}`);
    assert.equal(u.nodes.removed, 0, `open-denom step ${u.step}: removed=${u.nodes.removed}`);
    assert.equal(u.nodes.retained, u.nodes.previous, `open-denom step ${u.step}: all previous nodes retained`);
  }

  // 3) Named operator \sin x keeps invisible function application <mo>⁡</mo> retained across chunks.
  const sinChunks = [String.raw`\sin x+a`, '+b', '+c', ''];
  const sinTrace = await runReplay(t, sinChunks, {doneOnStep: sinChunks.length});
  for (let i = 1; i < sinTrace.updates.length; i++) {
    const u = sinTrace.updates[i];
    assert.equal(u.nodes.replaced, 0, `sin step ${u.step}: replaced=${u.nodes.replaced}`);
    assert.equal(u.nodes.removed, 0, `sin step ${u.step}: removed=${u.nodes.removed}`);
    assert.equal(u.nodes.retained, u.nodes.previous, `sin step ${u.step}: all previous nodes retained`);
  }

  // 4) Promise A + Pass-2 fence keys live Chromium DOM verification:
  //    \left(a+b -> +\sqrt[ -> 3]{x}+c -> \right) -> +d
  //    Committed prefix (math, inner mrow, opening '(', a, +, b) stays retained on every step,
  //    and opening/closing fences keep 'fence:open'/'fence:close' keys across open->closed transitions
  //    (replaced=0,0,4,0,0: step 3 has 3 uncommitted mroot placeholders + 1 uncommitted empty closing <mo>
  //    moving from index 6 into Fragment f:1:8 as mrow grows from 7 to 9 children).
  const leftSqrtChunks = [String.raw`\left(a+b`, String.raw`+\sqrt[`, '3]{x}+c', String.raw`\right)`, '+d'];
  const leftSqrtTrace = await runReplay(t, leftSqrtChunks, {doneOnStep: leftSqrtChunks.length});
  for (let i = 1; i < leftSqrtTrace.updates.length; i++) {
    const u = leftSqrtTrace.updates[i];
    const retainedTags = u.geometry.filter(g => g.match === 'retained').map(g => g.before.tag);
    assert.deepEqual(
      retainedTags.slice(0, 6),
      ['math', 'mrow', 'mo', 'mi', 'mo', 'mi'],
      `left-sqrt step ${u.step}: committed prefix (math, mrow, '(', a, +, b) must stay retained`,
    );
    assert.equal(u.nodes.removed, 0, `left-sqrt step ${u.step}: zero removals`);
  }
  const leftSqrtReplacedCounts = leftSqrtTrace.updates.map(u => u.nodes.replaced);
  assert.deepEqual(leftSqrtReplacedCounts, [0, 0, 4, 0, 0], 'left-sqrt: zero fence replacements on steps 2, 4, 5');
  const leftSqrtReplaced = leftSqrtReplacedCounts.join(',');
  const leftSqrtRemoved = leftSqrtTrace.updates.map(u => u.nodes.removed).join(',');

  // 5) Review 3 Bug 4 / Review 4 Bug 4 live Chromium DOM verification:
  //    \mathinner{\left(a+b\right) -> } retains every DOM node (0 replaced, 0 removed).
  const mathinnerTrace = await runReplay(t, [String.raw`\mathinner{\left(a+b\right)`, '}'], {doneOnStep: 2});
  const mathinnerStep2 = mathinnerTrace.updates[1];
  const mathinnerRetainedEls = mathinnerStep2.geometry.filter(g => g.match === 'retained').map(g => g.before.tag);
  assert.deepEqual(mathinnerRetainedEls.slice(0, 2), ['math', 'mrow'], 'mathinner close retains <math> and <mrow>');
  assert.equal(mathinnerStep2.nodes.replaced, 0, 'mathinner close: zero DOM replacements');
  assert.equal(mathinnerStep2.nodes.removed, 0, 'mathinner close: zero DOM removals');
  assert.equal(mathinnerStep2.nodes.retained, mathinnerStep2.nodes.previous, 'mathinner close: all DOM nodes retained');

  console.log(
    `screen_run: Chromium ${mixedTrace.chromium} / React ${mixedTrace.react}; ` +
    `mixed-medium=${mixedChunks.length} steps (final nodes=${mixedTrace.updates.at(-1).nodes.current}, totalReplaced=0, totalRemoved=0); ` +
    `open-denom=${denomChunks.length} steps (totalReplaced=0, totalRemoved=0); ` +
    `sin=${sinChunks.length} steps (totalReplaced=0, totalRemoved=0); ` +
    `left-sqrt=${leftSqrtChunks.length} steps (committed prefix 6/6 retained every step, replaced=${leftSqrtReplaced}, removed=${leftSqrtRemoved}); ` +
    `mathinner-close retained=${mathinnerStep2.nodes.retained}/${mathinnerStep2.nodes.previous} (replaced=${mathinnerStep2.nodes.replaced}, removed=${mathinnerStep2.nodes.removed})`,
  );
});

test('Chromium live DOM parity: StreamingMath matches batch parseToReact on every update, finish, rewrite, and option change', {timeout: 60000}, async () => {
  const {outputFiles} = await build({
    stdin: {
      contents: `
        import {createElement} from 'react';
        import {flushSync} from 'react-dom';
        import {createRoot} from 'react-dom/client';
        import {StreamingMath, parseToReact} from '../../../dist/react.js';

        const streamHost = document.querySelector('#stream');
        const batchHost = document.querySelector('#batch');
        const streamRoot = createRoot(streamHost);
        const batchRoot = createRoot(batchHost);

        window.runDomStep = ({tex, done, options}) => {
          flushSync(() => {
            streamRoot.render(createElement(StreamingMath, {tex, done, options}));
            batchRoot.render(parseToReact(tex, done ? (options ?? {}) : {...(options ?? {}), partial: true}));
          });
          return {
            streamHtml: streamHost.innerHTML,
            batchHtml: batchHost.innerHTML,
            merrorCount: streamHost.querySelectorAll('math merror').length,
            mathCount: streamHost.querySelectorAll('math').length,
            mathEl: streamHost.querySelector('math'),
          };
        };
      `,
      resolveDir: fixtureDir,
    },
    bundle: true,
    minify: true,
    outfile: 'dom-parity.js',
    write: false,
    define: {'process.env.NODE_ENV': '"production"'},
  });
  const script = outputFiles.find(f => f.path.endsWith('.js')).text;

  const mixedShort = benchCases.find(c => c.id === 'mixed-short');
  const denomShort = benchCases.find(c => c.id === 'denominator-short');

  const scenarios = [
    {name: 'example', chunks: exampleFixture.chunks, options: exampleFixture.options},
    {name: 'open-denom', chunks: [String.raw`\frac{1}{a+b`, '+c', String.raw`+\sqrt{d}`, '+e}'], options: {display: true}},
    {name: 'mixed-short/token', chunks: chunksFor(mixedShort, 'token'), options: {display: true}},
    {name: 'denominator-short/token', chunks: chunksFor(denomShort, 'token'), options: {display: true}},
  ];

  const browser = await chromium.launch();
  const consoleMessages = [];
  const pageErrors = [];
  let totalSteps = 0;
  try {
    const page = await browser.newPage({viewport: {width: 900, height: 240}, offline: true});
    page.on('console', msg => consoleMessages.push({type: msg.type(), text: msg.text()}));
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.setContent('<!doctype html><meta charset="utf-8"><main id="stream"></main><section id="batch"></section>');
    await page.addScriptTag({content: script});

    for (const {name, chunks, options} of scenarios) {
      let prefix = '';
      for (let i = 0; i < chunks.length; i++) {
        prefix += chunks[i];
        const res = await page.evaluate(arg => {
          const r = window.runDomStep(arg);
          return {streamHtml: r.streamHtml, batchHtml: r.batchHtml, merrorCount: r.merrorCount, mathCount: r.mathCount};
        }, {tex: prefix, done: false, options});
        assert.equal(res.mathCount, 1, `${name} step ${i}: mathCount`);
        assert.equal(res.merrorCount, 0, `${name} step ${i}: merrorCount`);
        assert.equal(res.streamHtml, res.batchHtml, `${name} step ${i}: live DOM !== batch DOM for ${JSON.stringify(prefix)}`);
        totalSteps++;
      }
      // Final done: true check
      const doneRes = await page.evaluate(arg => {
        const r = window.runDomStep(arg);
        return {streamHtml: r.streamHtml, batchHtml: r.batchHtml, merrorCount: r.merrorCount, mathCount: r.mathCount};
      }, {tex: prefix, done: true, options});
      assert.equal(doneRes.mathCount, 1, `${name} finish: mathCount`);
      assert.equal(doneRes.merrorCount, 0, `${name} finish: merrorCount`);
      assert.equal(doneRes.streamHtml, doneRes.batchHtml, `${name} finish: live DOM !== batch DOM`);
      totalSteps++;
    }

    // Verify live DOM recreation rules in Chromium: non-prefix rewrite, truncation, options change.
    const transitionSteps = [
      {tex: 'x+1+y', done: false, options: {display: false}},
      {tex: 'x+2', done: false, options: {display: false}},
      {tex: 'x', done: false, options: {display: false}},
      {tex: String.raw`\mathbf{a}+b`, done: true, options: {display: true, output: 'native'}},
      {tex: String.raw`\mathbf{a}+b`, done: true, options: {display: true, output: 'mathjax'}},
      {tex: String.raw`\begin{aligned}a&=b\\c&=d\end{aligned}`, done: true, options: {display: true, packages: ['base', 'ams']}},
    ];
    for (const [idx, step] of transitionSteps.entries()) {
      const res = await page.evaluate(arg => {
        const r = window.runDomStep(arg);
        return {streamHtml: r.streamHtml, batchHtml: r.batchHtml, merrorCount: r.merrorCount, mathCount: r.mathCount};
      }, step);
      assert.equal(res.mathCount, 1, `transition ${idx}: mathCount`);
      assert.equal(res.merrorCount, 0, `transition ${idx}: merrorCount`);
      assert.equal(res.streamHtml, res.batchHtml, `transition ${idx}: live DOM !== batch DOM`);
      totalSteps++;
    }

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleMessages, []);
    console.log(`screen_run: Chromium ${browser.version()}; live DOM parity verified across ${totalSteps} updates (0 mismatches, 0 merrors, 0 console messages)`);
  } finally {
    await browser.close();
  }
});
