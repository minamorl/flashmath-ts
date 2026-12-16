import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMathMLParser, parseToMathMLAst, toMathMLString } from '../dist/index.js';
import { parseToReact } from '../dist/react.js';

const cases = JSON.parse(readFileSync(new URL('./fixtures/streaming-cases.json', import.meta.url), 'utf8'));
const partial = { partial: true };
const children = (tex, options = partial) => parseToMathMLAst(tex, options).children;

function checkPrefix(tex, options) {
  const nodes = [parseToMathMLAst(tex, { ...options, partial: true, throwOnError: true })];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    assert.notEqual(node.kind, 'merror', JSON.stringify(tex));
    if (node.kind === 'mfrac' || node.kind === 'mroot') {
      assert.equal(node.children.length, 2, JSON.stringify(tex));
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

test('partial parsing preserves strict syntax errors and resource limits', () => {
  for (const tex of ['x+}', 'a^}', 'x&y', '\\left(x\\right q', '\\text{x $y}', '\\text{$\\frac{a}$}', '\\sqrt[a}]', 'x+\uD835+y']) {
    assert.equal(children(tex)[0].kind, 'merror', JSON.stringify(tex));
  }
  assert.equal(children('x+\\frac{a}{', {})[0].kind, 'merror');
  for (const options of [{ maxDepth: 1 }, { maxNodes: 2 }, { maxTokens: 2 }]) {
    assert.equal(children('\\frac{a}{', { ...partial, ...options })[0].kind, 'merror', JSON.stringify(options));
  }
  assert.equal(children('\\newcommand{\\cycle}{\\cycle}\\cycle', { ...partial, maxExpansions: 2 })[0].kind, 'merror');
});

test('parser sessions can preview without storing an incomplete macro definition', () => {
  const parser = createMathMLParser();
  assert.equal(parser.parse('\\frac{a}', partial).children[0].kind, 'mfrac');
  assert.equal(parser.parse('\\frac{a}').children[0].kind, 'merror');
  parser.parse('\\newcommand{\\hi}{x', partial);
  assert.equal(parser.parse('\\hi').children[0].kind, 'merror');
  parser.parse('\\newcommand{\\hi}{y}', partial);
  assert.equal(parser.parse('\\hi').children[0].text, 'y');
});

test('every prefix of a long denominator parses and keeps its last received term', () => {
  const tex = 'x+\\frac{a}{' + 'b+'.repeat(512) + 'c}';
  for (let end = 0; end <= tex.length; end++) checkPrefix(tex.slice(0, end));
  const frac = children(tex.slice(0, -1)).at(-1);
  assert.equal(frac.children[1].children.length, 1025);
  assert.equal(frac.children[1].children.at(-1).text, 'c');
  assert.deepEqual(children(tex), children(tex, {}));
});
