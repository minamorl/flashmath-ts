import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMathMLParser, parseToMathMLAst, toMathMLString } from '../dist/index.js';
import { parseToReact } from '../dist/react.js';
import { reviveOptions } from '../conformance/options.mjs';

const cases = JSON.parse(readFileSync(new URL('./fixtures/streaming-cases.json', import.meta.url), 'utf8'));
const conformance = JSON.parse(readFileSync(new URL('../conformance/fixtures/mathjax-4.1.3.json', import.meta.url), 'utf8'));
const partial = { partial: true };
const children = (tex, options = partial) => parseToMathMLAst(tex, options).children;

function checkPrefix(tex, options) {
  const nodes = [parseToMathMLAst(tex, { ...options, partial: true, throwOnError: true })];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    assert.notEqual(node.kind, 'merror', JSON.stringify(tex));
    if (node.kind === 'mfrac' || node.kind === 'mroot' || node.kind === 'msub' || node.kind === 'msup' || node.kind === 'munder' || node.kind === 'mover') {
      assert.equal(node.children.length, 2, JSON.stringify(tex));
    }
    if (node.kind === 'msubsup' || node.kind === 'munderover') {
      assert.equal(node.children.length, 3, JSON.stringify(tex));
    }
    for (const child of node.children) nodes.push(child);
  }
}

for (const { name, tex, packages } of cases) {
  test(`partial TeX previews every UTF-16 prefix: ${name}`, () => {
    const options = { packages, throwOnError: true };
    for (let end = 0; end <= tex.length; end++) {
      assert.doesNotThrow(() => checkPrefix(tex.slice(0, end), options), JSON.stringify(tex.slice(0, end)));
    }

    for (const output of ['native', 'mathjax']) {
      const strict = { ...options, output };
      const preview = { ...strict, partial: true };
      const finished = parseToMathMLAst(tex, strict);
      const previewed = parseToMathMLAst(tex, preview);
      assert.deepEqual(previewed, finished);
      assert.equal(toMathMLString(previewed, strict), toMathMLString(finished, strict));
      assert.equal(
        renderToStaticMarkup(parseToReact(tex, preview)),
        renderToStaticMarkup(parseToReact(tex, strict)),
      );
    }
  });
}

test('partial fractions retain the preceding terms and both fraction slots', () => {
  for (const input of ['x+\\frac{a}', 'x+\\frac{a}{']) {
    const [x, plus, frac] = children(input);
    assert.equal(x.text, 'x');
    assert.equal(plus.text, '+');
    assert.equal(frac.kind, 'mfrac');
    assert.deepEqual(frac.children.map(node => [node.kind, node.text]), [['mi', 'a'], ['mrow', '']]);
    assert.deepEqual(frac.children[1].children, []);
    assert.match(renderToStaticMarkup(parseToReact(input, partial)), /<mfrac><mi>a<\/mi><mrow><\/mrow><\/mfrac>/);
  }
  const [frac] = children('\\frac{a}{b');
  assert.equal(frac.children[1].text, 'b');
  const [infix] = children('a+b\\over');
  assert.equal(infix.kind, 'mfrac');
  assert.deepEqual(infix.children[0].children.map(node => node.text), ['a', '+', 'b']);
  assert.equal(infix.children[1].kind, 'mrow');
});

test('partial environments, text, roots and scripts retain delivered content', () => {
  const [table] = children('\\begin{aligned} a&=b\\\\ c', { ...partial, packages: ['base', 'ams'], output: 'mathjax' });
  assert.equal(table.kind, 'mtable');
  assert.deepEqual(table.children.map(row => row.children[0].children[0].text), ['a', 'c']);
  const [fences] = children('\\left( x+y');
  assert.deepEqual(fences.children.map(node => node.text), ['(', 'x', '+', 'y', '']);
  const [root] = children('\\sqrt[3');
  assert.deepEqual(root.children.map(node => [node.kind, node.text]), [['mrow', ''], ['mn', '3']]);
  const [script] = children('a^');
  assert.equal(script.kind, 'msup');
  assert.deepEqual(script.children.map(node => [node.kind, node.text]), [['mi', 'a'], ['mrow', '']]);
  const [text] = children('\\text{abc');
  assert.deepEqual([text.kind, text.text], ['mtext', 'abc']);
  const [formatted] = children('\\text{abc', { ...partial, packages: ['base', 'textmacros'] });
  assert.deepEqual([formatted.kind, formatted.text], ['mtext', 'abc']);
  assert.equal(children('x+\uD835').map(node => node.text).join(''), 'x+');
  assert.equal(children('x+𝛼').at(-1).text, '𝛼');
});

test('only an unresolved trailing control-word prefix waits for more input', () => {
  assert.deepEqual(children('x+\\'), children('x+'));
  assert.deepEqual(children('x+\\fr'), children('x+'));
  assert.equal(children('x+\\frac').at(-1).kind, 'mfrac');
  assert.deepEqual(children('x+\\alpha'), children('x+\\alpha', {}));
  assert.deepEqual(children('\\newcommand{\\foobar}{a}x+\\foob').map(node => node.text), ['x', '+']);
  for (const tex of ['x+\\fr ', 'x+\\fr{x}', 'x+\\notacommand']) {
    assert.equal(children(tex)[0].kind, 'merror');
  }
  const options = { packages: ['base', 'noundefined'] };
  assert.deepEqual(children('x+\\fr', { ...options, partial: true }), children('x+\\fr', options));
});

test('partial char preserves zero-valued constants in every radix', () => {
  const options = { packages: ['base', 'unicode'], throwOnError: true };
  for (const tex of ['\\char 0', "\\char'0", '\\char"0']) {
    const strict = parseToMathMLAst(tex, options);
    assert.equal(strict.children[0]?.text, '\uFFFD', tex);
    const preview = parseToMathMLAst(tex, { ...options, ...partial });
    assert.equal(toMathMLString(preview), toMathMLString(strict), tex);
  }
});

test('partial char waits for the control symbol after a backtick and backslash', () => {
  const prefix = 'x\\char`\\';
  const tex = prefix + '3';
  for (const packages of [['base', 'unicode'], ['base', 'unicode', 'noundefined']]) {
    const options = { packages };
    const preview = { ...options, ...partial, throwOnError: true };
    assert.equal(children(prefix, options)[0].kind, 'merror');
    assert.deepEqual(children(prefix, preview), children('x', options));
    assert.equal(children(tex, preview).at(-1)?.text, '3');
    assert.deepEqual(children(tex, preview), children(tex, options));
  }
});

test('partial parsing preserves strict syntax errors and resource limits', () => {
  for (const tex of [
    'x+}', 'a^}', 'x&y', '\\left(x\\right q', '\\text{x $y}', '\\text{$\\frac{a}$}', '\\sqrt[a}]', 'x+\uD835+y',
    '\\newcommand{\\ratio}[2]{\\frac{#1}{#2}}\\ratio{a^}{b}',
    '\\newcommand{\\rad}[2][3]{\\sqrt[#1]{#2}}\\rad[a^]{y}',
    '\\sqrt[\\uproot{abc}3]{x}',
    '\\sqrt[\\uproot{2}\\uproot{3}3]{x}',
    '\\sqrt[\\uproot{abc}',
    '\\buildrel \\Delta x',
    '\\buildrel \\Delta \\ov ',
    '\\text{$\\root 3$}',
    'a\\right)',
    'a\\right ',
  ]) {
    assert.equal(children(tex)[0].kind, 'merror', JSON.stringify(tex));
  }
  const textOpts = { ...partial, packages: ['base', 'newcommand', 'textmacros'] };
  for (const tex of ['\\text{abc \\hspace}', '\\text{abc \\rule{}}', '\\text{\\textbf\\notacmd', '\\text{\\textbf$']) {
    assert.equal(children(tex, textOpts)[0].kind, 'merror', JSON.stringify(tex));
  }
  assert.equal(children('\\text{\\char"6}', { ...partial, packages: ['base', 'textmacros', 'unicode'] })[0].kind, 'merror');
  assert.equal(children('x+\\frac{a}{', {})[0].kind, 'merror');
  for (const options of [{ maxDepth: 1 }, { maxNodes: 2 }, { maxTokens: 2 }]) {
    assert.equal(children('\\frac{a}{', { ...partial, ...options })[0].kind, 'merror', JSON.stringify(options));
  }
  assert.equal(children('\\newcommand{\\cycle}{\\cycle}\\cycle', { ...partial, maxExpansions: 2 })[0].kind, 'merror');
});

test('partial macro expansion preserves incomplete arguments without synthetic closing braces', () => {
  const ratio = '\\newcommand{\\ratio}[2]{\\frac{#1}{#2}}';
  const [fracSup] = children(`${ratio}\\ratio{a^`);
  assert.equal(fracSup.kind, 'mfrac');
  assert.equal(fracSup.children[0].kind, 'msup');
  assert.equal(fracSup.children[0].children[0].text, 'a');
  assert.equal(fracSup.children[1].kind, 'mrow');

  const [nestedFrac] = children(`${ratio}\\ratio{\\frac{a}`);
  assert.equal(nestedFrac.kind, 'mfrac');
  assert.equal(nestedFrac.children[0].kind, 'mfrac');
  assert.equal(nestedFrac.children[0].children[0].text, 'a');
  assert.equal(nestedFrac.children[1].kind, 'mrow');

  const [fracLeft] = children(`${ratio}\\ratio{\\left(x+y`);
  assert.equal(fracLeft.kind, 'mfrac');
  assert.deepEqual(fracLeft.children[0].children.map(node => node.text), ['(', 'x', '+', 'y', '']);

  const [radSup] = children('\\newcommand{\\rad}[2][3]{\\sqrt[#1]{#2}}\\rad[a^');
  assert.equal(radSup.kind, 'mroot');
  assert.equal(radSup.children[0].kind, 'mrow');
  assert.equal(radSup.children[1].kind, 'msup');
  assert.equal(radSup.children[1].children[0].text, 'a');

  assert.doesNotThrow(() => checkPrefix('\\newcommand{\\foo}[1]{#1}\\foo{\\begin{al', { packages: ['base', 'newcommand', 'ams'] }));

  const [fracText] = children(`${ratio}\\ratio{\\text{abc $x+1`);
  assert.equal(fracText.kind, 'mfrac');
  assert.equal(fracText.children[0].children[0].text, 'abc\u00a0');
  assert.deepEqual(fracText.children[0].children[1].children.map(node => node.text), ['x', '+', '1']);

  assert.deepEqual(
    children('\\newcommand{\\addone}[1]{#1+1}\\addone\\alpha'),
    children('\\newcommand{\\addone}[1]{#1+1}\\addone\\alpha', {}),
  );
  assert.doesNotThrow(() => checkPrefix('\\newcommand{\\addone}[1]{#1+1}\\addone\\al'));
});

test('partial sqrt optional arguments preprocess uproot and leftroot while preserving incomplete tokens', () => {
  for (const prefix of [
    '\\sqrt[\\uproot',
    '\\sqrt[\\uproot{',
    '\\sqrt[\\uproot{2',
    '\\sqrt[\\uproot{2}',
    '\\sqrt[\\uproot{2}3',
    '\\sqrt[\\uproot{2}\\leftroo',
    '\\sqrt[\\uproot{2}\\leftroot{-',
    '\\sqrt[\\uproot{2}\\leftroot{-1}3',
    '\\sqrt[\\uproot-',
    '\\sqrt[\\uproot 2 3',
    '\\sqrt[\\uproot{2}\\al',
  ]) {
    assert.doesNotThrow(() => checkPrefix(prefix), prefix);
  }
  const [shifted] = children('\\sqrt[\\uproot{2}3');
  assert.equal(shifted.kind, 'mroot');
  assert.equal(shifted.children[0].kind, 'mrow');
  assert.equal(shifted.children[1].kind, 'mpadded');
  assert.equal(shifted.children[1].children[0].text, '3');
});

test('partial textmacros preserves incomplete bare tokens and preceding text on waiting commands', () => {
  const opts = { ...partial, packages: ['base', 'newcommand', 'textmacros'] };
  for (const prefix of [
    '\\text{\\textbf\\texti',
    '\\text{\\textbf\\',
    '\\text{\\textbf\\dag',
    '\\textbf\\dag',
    '\\text\\',
    '\\text{abc \\emp',
    '\\text{abc \\eqre',
  ]) {
    assert.doesNotThrow(() => checkPrefix(prefix, { packages: opts.packages }), prefix);
  }

  for (const prefix of ['\\text{abc \\rule{', '\\text{abc \\mmlToken{', '\\text{abc \\hspace', '\\text{abc \\hspace{1e']) {
    const [text] = children(prefix, opts);
    assert.deepEqual([text.kind, text.text], ['mtext', 'abc\u00a0'], prefix);
  }

  const [nested] = children('\\text{abc \\textbf{def \\hspace', opts);
  assert.deepEqual(nested.children.map(node => [node.kind, node.text]), [['mtext', 'abc\u00a0'], ['mtext', 'def\u00a0']]);

  const [macroText] = children('\\newcommand{\\hi}[1]{\\textbf{#1}}\\text{abc \\hi{def', opts);
  assert.deepEqual(macroText.children.map(node => [node.kind, node.text]), [['mtext', 'abc\u00a0'], ['mtext', 'def']]);
  assert.doesNotThrow(() => checkPrefix('\\newcommand{\\hi}[1]{\\textbf{#1}}\\text{abc \\hi{\\texti', { packages: opts.packages }));
});

test('partial style and color scopes inside left propagate incomplete and base/ams raw commands wait cleanly', () => {
  for (const [tex, opts] of [
    ['\\left( \\displaystyle x+y', partial],
    ['\\left( \\large x+y', partial],
    ['\\left( \\displaystyle \\large x+y', partial],
    ['\\left( \\color{red} x+y', { ...partial, packages: ['base', 'color'] }],
  ]) {
    const [fences] = children(tex, opts);
    assert.equal(fences.children[0].text, '(', tex);
    assert.equal(fences.children.at(-1).kind, 'mo', tex);
    assert.equal(fences.children.at(-1).text, '', tex);
    assert.equal(fences.children.at(-1).attributes.fence, 'true', tex);
  }

  for (const prefix of [
    '\\buildrel \\De',
    '\\buildrel \\Delta',
    '\\buildrel \\Delta \\',
    '\\buildrel \\Delta \\ov',
    '\\buildrel \\Delta \\over',
    '\\raise 2pt',
    '\\lower 2pt',
    '\\moveleft 2pt',
    '\\moveright 2pt',
    'a\\right',
    'a\\over b+\\over',
  ]) {
    assert.doesNotThrow(() => checkPrefix(prefix), prefix);
  }
  assert.deepEqual(children('a\\right').map(node => node.text), ['a']);
  const unicodeTextOpts = { ...partial, packages: ['base', 'textmacros', 'unicode'] };
  for (const prefix of ['\\text{a\\char', '\\text{a\\char"', '\\text{a\\char"6']) {
    const [text] = children(prefix, unicodeTextOpts);
    assert.deepEqual([text.kind, text.text], ['mtext', 'a'], prefix);
  }

  const amsOpts = { ...partial, packages: ['base', 'ams'], output: 'mathjax' };
  const [cfrac] = children('\\cfrac{1}{2', amsOpts);
  assert.equal(cfrac.kind, 'mfrac');
  assert.equal(cfrac.children.length, 2);
  const [xarrow] = children('\\xrightarrow[a^', amsOpts);
  assert.equal(xarrow.children[1].kind, 'munderover');
  const [mbox] = children('\\mbox{abc', amsOpts);
  assert.equal(mbox.text, 'abc');
  assert.doesNotThrow(() => checkPrefix('\\begin{CD}A', { packages: ['base', 'ams', 'amscd'] }));
});

test('parser sessions can preview without storing an incomplete macro definition', () => {
  const parser = createMathMLParser({ packages: ['base', 'newcommand', 'ams'] });
  assert.equal(parser.parse('\\frac{a}', partial).children[0].kind, 'mfrac');
  assert.equal(parser.parse('\\frac{a}').children[0].kind, 'merror');
  parser.parse('\\newcommand{\\hi}{x', partial);
  assert.equal(parser.parse('\\hi').children[0].kind, 'merror');
  parser.parse('\\newcommand{\\hi}\\al', partial);
  assert.equal(parser.parse('\\hi').children[0].kind, 'merror');
  parser.parse('\\newcommand{\\hi}{y}', partial);
  assert.equal(parser.parse('\\hi').children[0].text, 'y');

  parser.parse('\\let\\a=\\al', partial);
  assert.equal(parser.parse('\\a').children[0].kind, 'merror');
  parser.parse('\\let\\a=\\', partial);
  assert.equal(parser.parse('\\a').children[0].kind, 'merror');
  parser.parse('\\let\\a=\\le', partial);
  assert.equal(parser.parse('\\a').children[0].text, '≤');
  parser.parse('\\let\\b=\\alpha', partial);
  assert.equal(parser.parse('\\b').children[0].text, 'α');

  parser.parse('\\DeclareMathOperator{\\Tr}\\al', partial);
  assert.equal(parser.parse('\\Tr').children[0].kind, 'merror');
  parser.parse('\\DeclareMathOperator{\\Tr}{Tr', partial);
  assert.equal(parser.parse('\\Tr').children[0].kind, 'merror');
  parser.parse('\\DeclareMathOperator{\\Tr}{Tr}', partial);
  assert.equal(parser.parse('\\Tr').children[0].text, 'Tr');
});

test('every prefix of a long denominator parses and keeps its last received term', () => {
  const tex = 'x+\\frac{a}{' + 'b+'.repeat(512) + 'c}';
  for (let end = 0; end <= tex.length; end++) checkPrefix(tex.slice(0, end));
  const frac = children(tex.slice(0, -1)).at(-1);
  assert.equal(frac.children[1].children.length, 1025);
  assert.equal(frac.children[1].children.at(-1).text, 'c');
  assert.deepEqual(children(tex), children(tex, {}));
});

test('partial matches strict output on every non-error conformance fixture', (t) => {
  let checked = 0;
  for (const record of conformance.records) {
    if (!record.input || record.unsupported) continue;
    const { tex, ...input } = record.input;
    const options = reviveOptions(input);
    const strict = parseToMathMLAst(tex, options);
    if (strict.children.some(child => child.kind === 'merror')) continue;
    const preview = parseToMathMLAst(tex, { ...options, partial: true });
    assert.deepEqual(preview, strict, `${record.id}: ${JSON.stringify(tex)}`);
    checked++;
  }
  assert.ok(checked > 2500, `expected >2500 non-error fixtures, got ${checked}`);
  t.diagnostic(`checked ${checked} complete conformance fixtures`);
});

test('partial previews every UTF-16 prefix across base, newcommand, textmacros and ams conformance fixtures', (t) => {
  const targetGroups = new Set(['base', 'newcommand', 'textmacros', 'ams']);
  let checked = 0;
  for (const record of conformance.records) {
    if (!record.input || record.unsupported || !targetGroups.has(record.group)) continue;
    const { tex, ...input } = record.input;
    const options = reviveOptions(input);
    const strict = parseToMathMLAst(tex, options);
    if (strict.children.some(child => child.kind === 'merror')) continue;
    checked++;
    for (let end = 0; end <= tex.length; end++) {
      assert.doesNotThrow(
        () => checkPrefix(tex.slice(0, end), options),
        `${record.id} prefix=${JSON.stringify(tex.slice(0, end))}`,
      );
    }
  }
  assert.ok(checked > 1000, `expected >1000 core conformance fixtures, got ${checked}`);
  t.diagnostic(`checked every UTF-16 prefix of ${checked} core conformance fixtures`);
});
