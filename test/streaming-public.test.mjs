import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Fragment, StrictMode, createElement, isValidElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { cases as benchCases, chunksFor } from '../bench/streaming/cases.mjs';
import { reviveOptions } from '../conformance/options.mjs';
import {
  ParseError,
  UnsupportedFeatureError,
  createStreamParser,
  parseToMathMLAst,
  toMathMLString,
} from '../dist/index.js';
import {
  StreamingMath,
  createReactStreamParser,
  parseToReact,
  useStreamingMath,
} from '../dist/react.js';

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

function flattenMathChildren(container) {
  const out = [];
  const stack = [container.props.children];
  while (stack.length) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
    } else if (isValidElement(cur)) {
      if (cur.type === Fragment) stack.push(cur.props.children);
      else out.push(cur);
    }
  }
  return out;
}

function assertUniqueSiblingKeys(root, context) {
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (!isValidElement(cur) || cur.props.children === undefined) continue;
    const kids = flattenMathChildren(cur);
    if (kids.length > 1) {
      const seen = new Set();
      for (let i = 0; i < kids.length; i++) {
        const key = kids[i].key;
        assert.ok(key !== null && key !== undefined && !seen.has(key), `${context}: duplicate or missing sibling key ${JSON.stringify(key)}`);
        seen.add(key);
      }
    }
    for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
  }
}

function collectAstToReact(astRoot, elRoot) {
  const map = new Map();
  const stack = [[astRoot, elRoot]];
  while (stack.length) {
    const [ast, el] = stack.pop();
    const existing = map.get(ast);
    if (existing === undefined) {
      map.set(ast, el);
    } else if (existing instanceof Set) {
      existing.add(el);
    } else {
      map.set(ast, new Set([existing, el]));
    }
    if (!ast.children.length) continue;
    const kids = flattenMathChildren(el);
    let ai = 0;
    let ki = 0;
    while (ai < ast.children.length && ki < kids.length) {
      while (ai < ast.children.length && ast.children[ai].kind === '#text') ai++;
      if (ai >= ast.children.length) break;
      stack.push([ast.children[ai], kids[ki]]);
      ai++;
      ki++;
    }
  }
  return map;
}

/** Whole-tree Promise A oracle: every AST node present in both prevMap and curMap
 * (regardless of parent kind, parent start, sibling index, or sibling count) must
 * keep the exact same key and === React element reference. */
function checkWholeTreeCommitted(prevMap, curMap, context) {
  let checks = 0;
  for (const [node, prevVal] of prevMap) {
    const curVal = curMap.get(node);
    if (curVal === undefined) continue;
    if (!(prevVal instanceof Set) && !(curVal instanceof Set)) {
      assert.equal(curVal.key, prevVal.key, `${context}: committed ${node.kind} key drift (${prevVal.key} -> ${curVal.key})`);
      assert.ok(curVal === prevVal, `${context}: committed ${node.kind} React element !== (key ${prevVal.key} -> ${curVal.key})`);
      checks++;
    } else {
      const prevSet = prevVal instanceof Set ? prevVal : new Set([prevVal]);
      const curSet = curVal instanceof Set ? curVal : new Set([curVal]);
      let matched = 0;
      for (const el of prevSet) if (curSet.has(el)) matched++;
      const expected = Math.min(prevSet.size, curSet.size);
      assert.equal(matched, expected, `${context}: committed shared DAG ${node.kind} React === count ${matched} < ${expected}`);
      checks += matched;
    }
  }
  return checks;
}

function checkCommittedSubtrees(prevAst, curAst, prevEl, curEl, context) {
  let checks = 0;
  const stack = [[prevAst, curAst, prevEl, curEl]];
  while (stack.length) {
    const [pAst, cAst, pEl, cEl] = stack.pop();
    if (pAst === cAst) {
      assert.equal(cEl.key, pEl.key, `${context}: committed subtree key drift`);
      assert.ok(cEl === pEl, `${context}: committed subtree React element !==`);
      checks++;
      continue;
    }
    if (pAst.kind !== cAst.kind) continue;
    if (!pAst.children.length || !cAst.children.length) continue;
    const pKids = flattenMathChildren(pEl);
    const cKids = flattenMathChildren(cEl);
    let pAstIdx = 0;
    let cAstIdx = 0;
    let kidIdx = 0;
    while (pAstIdx < pAst.children.length && cAstIdx < cAst.children.length && kidIdx < pKids.length && kidIdx < cKids.length) {
      while (pAstIdx < pAst.children.length && pAst.children[pAstIdx].kind === '#text') pAstIdx++;
      while (cAstIdx < cAst.children.length && cAst.children[cAstIdx].kind === '#text') cAstIdx++;
      if (pAstIdx >= pAst.children.length || cAstIdx >= cAst.children.length) break;
      const pChild = pAst.children[pAstIdx];
      const cChild = cAst.children[cAstIdx];
      if (pChild === cChild) {
        assert.equal(cKids[kidIdx].key, pKids[kidIdx].key, `${context}: committed child[${kidIdx}] key drift`);
        assert.ok(cKids[kidIdx] === pKids[kidIdx], `${context}: committed child[${kidIdx}] React element !==`);
        checks++;
      } else {
        stack.push([pChild, cChild, pKids[kidIdx], cKids[kidIdx]]);
      }
      pAstIdx++;
      cAstIdx++;
      kidIdx++;
    }
  }
  return checks;
}

function collectElementRefs(root) {
  const refs = new Set();
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
    } else if (isValidElement(cur)) {
      refs.add(cur);
      if (cur.props && cur.props.children !== undefined) stack.push(cur.props.children);
    }
  }
  return refs;
}

function runBatchReact(tex, options) {
  try {
    const element = parseToReact(tex, options);
    return { ok: true, html: renderToStaticMarkup(element) };
  } catch (error) {
    return { ok: false, error };
  }
}

function assertSameReactOutcome(actual, expected, context) {
  assert.equal(
    actual.ok,
    expected.ok,
    `${context}: ok mismatch (${actual.ok ? 'value' : actual.error?.message} vs ${expected.ok ? 'value' : expected.error?.message})`,
  );
  if (actual.ok) {
    assert.equal(actual.html, expected.html, `${context}: SSR HTML mismatch`);
  } else {
    assert.equal(actual.error?.name, expected.error?.name, `${context}: error name`);
    assert.equal(actual.error?.message, expected.error?.message, `${context}: error message`);
    if (expected.error && 'position' in expected.error) {
      assert.equal(actual.error?.position, expected.error.position, `${context}: error position`);
    }
  }
}

/** Minimal DOM implementation sufficient to mount and update React 19 MathML trees via createRoot + flushSync in pure Node. */
function createMiniDom() {
  const listeners = new Map();

  class MiniNode {
    constructor(nodeType, nodeName, ownerDocument) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, before) {
      if (!before) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(before);
      if (idx < 0) throw new Error('Reference node not found');
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx < 0) throw new Error('Child node not found');
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
  }

  class MiniText extends MiniNode {
    constructor(data, doc) {
      super(3, '#text', doc);
      this._nodeValue = String(data);
    }
    get nodeValue() {
      return this._nodeValue;
    }
    set nodeValue(v) {
      this._nodeValue = String(v);
    }
    get data() {
      return this._nodeValue;
    }
    set data(v) {
      this._nodeValue = String(v);
    }
    get textContent() {
      return this._nodeValue;
    }
    set textContent(v) {
      this._nodeValue = String(v);
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, namespaceURI, doc) {
      super(1, tagName, doc);
      this.tagName = tagName;
      this.localName = tagName.toLowerCase();
      this.namespaceURI = namespaceURI;
      this.attributes = new Map();
      const styleBacking = Object.create(null);
      this.style = new Proxy(styleBacking, {
        set(target, prop, value) {
          if (value === '' || value === null || value === undefined) delete target[prop];
          else target[prop] = String(value);
          return true;
        },
        get(target, prop) {
          if (prop === 'setProperty') {
            return (name, val) => {
              if (val === '' || val === null || val === undefined) delete target[name];
              else target[name] = String(val);
            };
          }
          if (prop === 'removeProperty') {
            return (name) => { delete target[name]; };
          }
          return target[prop] ?? '';
        },
      });
    }
    get children() {
      return this.childNodes.filter(c => c.nodeType === 1);
    }
    setAttribute(name, value) {
      this.attributes.set(String(name), String(value));
    }
    setAttributeNS(_ns, name, value) {
      this.attributes.set(String(name), String(value));
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(String(name));
    }
    hasAttribute(name) {
      return this.attributes.has(String(name));
    }
    get textContent() {
      return this.childNodes.map(c => c.textContent).join('');
    }
    set textContent(value) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes.length = 0;
      if (value !== '' && value !== null && value !== undefined) {
        this.appendChild(new MiniText(value, this.ownerDocument));
      }
    }
  }

  const doc = new MiniNode(9, '#document', null);
  doc.ownerDocument = null;
  doc.documentElement = new MiniElement('HTML', 'http://www.w3.org/1999/xhtml', doc);
  doc.body = new MiniElement('BODY', 'http://www.w3.org/1999/xhtml', doc);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = null;
  doc.createElement = (tag) => new MiniElement(String(tag).toUpperCase(), 'http://www.w3.org/1999/xhtml', doc);
  doc.createElementNS = (ns, tag) => new MiniElement(String(tag), ns, doc);
  doc.createTextNode = (text) => new MiniText(text, doc);
  doc.createComment = (text) => {
    const c = new MiniNode(8, '#comment', doc);
    c.nodeValue = String(text);
    return c;
  };
  const win = {
    document: doc,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 },
    HTMLElement: MiniElement,
    HTMLIFrameElement: class HTMLIFrameElement {},
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
  };
  doc.defaultView = win;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { document: doc, window: win, container };
}

async function withMiniDom(fn) {
  const dom = createMiniDom();
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    HTMLElement: globalThis.HTMLElement,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.document;
  globalThis.Node = dom.window.Node;
  globalThis.HTMLElement = dom.window.HTMLElement;
  const root = createRoot(dom.container);
  try {
    return await fn({ ...dom, root });
  } finally {
    flushSync(() => root.unmount());
    // Drain React 19 scheduler's setImmediate work before clearing globalThis.window.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete globalThis[key];
      else globalThis[key] = val;
    }
  }
}

test('public exports from built dist/index.js and dist/react.js work end-to-end', () => {
  assert.equal(typeof createStreamParser, 'function');
  assert.equal(typeof createReactStreamParser, 'function');
  assert.equal(typeof StreamingMath, 'function');
  assert.equal(typeof useStreamingMath, 'function');

  // Core AST stream parser from dist/index.js
  const astStream = createStreamParser({ display: true });
  const a1 = astStream.append(String.raw`x+\frac{a}{`);
  assert.deepEqual(a1, parseToMathMLAst(String.raw`x+\frac{a}{`, { display: true, partial: true }));
  const a2 = astStream.append('b}+c');
  assert.deepEqual(a2, parseToMathMLAst(String.raw`x+\frac{a}{b}+c`, { display: true, partial: true }));
  assert.ok(a2.children[0] === a1.children[0], 'core stream reuses committed x ===');
  assert.ok(a2.children[1] === a1.children[1], 'core stream reuses committed + ===');
  const aDone = astStream.finish();
  assert.deepEqual(aDone, parseToMathMLAst(String.raw`x+\frac{a}{b}+c`, { display: true }));
  assert.equal(toMathMLString(aDone), toMathMLString(parseToMathMLAst(String.raw`x+\frac{a}{b}+c`, { display: true })));
  assert.equal(astStream.stats.updates, 3);
  assert.equal(astStream.stats.inputLength, String.raw`x+\frac{a}{b}+c`.length);

  // React stream parser from dist/react.js
  const reactStream = createReactStreamParser({ display: true });
  const r1 = reactStream.append(String.raw`x+\frac{a}{`);
  const r2 = reactStream.append('b}+c');
  const rDone = reactStream.finish();
  assert.equal(renderToStaticMarkup(r1), renderToStaticMarkup(parseToReact(String.raw`x+\frac{a}{`, { display: true, partial: true })));
  assert.equal(renderToStaticMarkup(r2), renderToStaticMarkup(parseToReact(String.raw`x+\frac{a}{b}+c`, { display: true, partial: true })));
  assert.equal(renderToStaticMarkup(rDone), renderToStaticMarkup(parseToReact(String.raw`x+\frac{a}{b}+c`, { display: true })));
  assert.ok(flattenMathChildren(r2)[0] === flattenMathChildren(r1)[0], 'react stream reuses x ===');
  assert.ok(flattenMathChildren(r2)[1] === flattenMathChildren(r1)[1], 'react stream reuses + ===');
  assert.ok(flattenMathChildren(rDone)[0] === flattenMathChildren(r2)[0], 'react stream finish reuses x ===');
  assert.equal(reactStream.stats.updates, 3);

  // Error propagation matches batch
  assert.throws(() => createStreamParser({ output: 'invalid' }), TypeError);
  assert.throws(() => createReactStreamParser({ output: 'invalid' }), TypeError);
  assert.throws(() => createReactStreamParser({ mode: 'invalid' }), UnsupportedFeatureError);
  const strict = createReactStreamParser({ throwOnError: true });
  assert.throws(() => strict.append('x+}'), ParseError);
});

test('bench/streaming/cases.mjs: full SSR parity, zero merrors, and committed React element === identity for mixed, denominator, and macro (1char, token, random)', (t) => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  let totalAppendSteps = 0;
  let totalFinishSteps = 0;
  let totalCommittedIdentityChecks = 0;
  let wholeTreeBenchChecks = 0;
  let macroIdentityChecks = 0;
  try {
    for (let idx = 0; idx < benchCases.length; idx++) {
      const fixture = benchCases[idx];
      const tex = fixture.parts.join('');
      const batchCache = new Map();

      for (const chunker of ['1char', 'token', 'random']) {
        const chunks = chunker === 'random' ? splitRandom(tex, 7000 + idx) : chunksFor(fixture, chunker);
        const stream = createReactStreamParser();
        const astStream = createStreamParser();
        let prefix = '';
        let prevRefs = new Set();
        let prevFlat = null;
        let prevAst = null;
        let prevMap = null;
        let prevDenom = null;
        let prevNum = null;
        let lastReused = 0;
        let lastTotal = 0;

        for (let step = 0; step < chunks.length; step++) {
          const chunk = chunks[step];
          prefix += chunk;
          const el = stream.append(chunk);
          const curAst = astStream.append(chunk);
          const html = renderToStaticMarkup(el);
          assert.doesNotMatch(html, /<merror/, `${fixture.id}/${chunker} step=${step} merror`);

          let expected = batchCache.get(prefix.length);
          if (!expected) {
            expected = renderToStaticMarkup(parseToReact(prefix, { partial: true }));
            batchCache.set(prefix.length, expected);
          }
          assert.equal(html, expected, `${fixture.id}/${chunker} step=${step} prefix=${JSON.stringify(prefix)}`);
          assertUniqueSiblingKeys(el, `${fixture.id}/${chunker} step=${step}`);

          const curMap = collectAstToReact(curAst, el);
          if (prevMap) {
            wholeTreeBenchChecks += checkWholeTreeCommitted(prevMap, curMap, `${fixture.id}/${chunker} step=${step}`);
          }
          prevMap = curMap;

          // Check committed React element === identity across ALL three families (mixed, denominator, macro).
          const flat = flattenMathChildren(el);
          if (fixture.family === 'mixed' && prevFlat && prevFlat.length >= 2) {
            const safePrefix = prevFlat.length - 2;
            for (let k = 0; k < safePrefix; k++) {
              assert.ok(flat[k] === prevFlat[k], `${fixture.id}/${chunker} step=${step} child[${k}] ===`);
              totalCommittedIdentityChecks++;
            }
          } else if (fixture.family === 'macro' && prevFlat && prevAst && curAst) {
            const limit = Math.min(prevAst.children.length, curAst.children.length, prevFlat.length, flat.length);
            for (let k = 0; k < limit; k++) {
              if (curAst.children[k] !== prevAst.children[k]) break;
              assert.equal(flat[k].key, prevFlat[k].key, `${fixture.id}/${chunker} step=${step} child[${k}] key`);
              assert.ok(flat[k] === prevFlat[k], `${fixture.id}/${chunker} step=${step} child[${k}] ===`);
              totalCommittedIdentityChecks++;
              macroIdentityChecks++;
            }
          } else if (fixture.family === 'denominator' && flat[0]?.type === 'mfrac') {
            const fracKids = flattenMathChildren(flat[0]);
            // Numerator `{1}` is committed once its closing `}` has arrived (committedOffset >= 8).
            if (prevNum && fracKids[0]) {
              assert.ok(fracKids[0] === prevNum, `${fixture.id}/${chunker} step=${step} numerator ===`);
              totalCommittedIdentityChecks++;
            }
            if (stream.stats.committedOffset >= 8 && fracKids[0]?.type === 'mn') prevNum = fracKids[0];
            if (fracKids[1]?.type === 'mrow') {
              const denomKids = flattenMathChildren(fracKids[1]);
              if (prevDenom && prevDenom.length >= 2) {
                const safeDenom = prevDenom.length - 2;
                for (let k = 0; k < safeDenom; k++) {
                  assert.ok(denomKids[k] === prevDenom[k], `${fixture.id}/${chunker} step=${step} denom[${k}] ===`);
                  totalCommittedIdentityChecks++;
                }
              }
              prevDenom = denomKids;
            }
          }
          prevFlat = flat;
          prevAst = curAst;

          const curRefs = collectElementRefs(el);
          let reused = 0;
          for (const ref of curRefs) if (prevRefs.has(ref)) reused++;
          lastReused = reused;
          lastTotal = curRefs.size;
          prevRefs = curRefs;
          totalAppendSteps++;
        }

        const finalEl = stream.finish();
        const finalAst = astStream.finish();
        const finalHtml = renderToStaticMarkup(finalEl);
        let expectedFinal = batchCache.get('finish');
        if (!expectedFinal) {
          expectedFinal = renderToStaticMarkup(parseToReact(tex));
          batchCache.set('finish', expectedFinal);
        }
        assert.equal(finalHtml, expectedFinal, `${fixture.id}/${chunker} finish`);
        assertUniqueSiblingKeys(finalEl, `${fixture.id}/${chunker} finish`);
        const finalMap = collectAstToReact(finalAst, finalEl);
        if (prevMap) {
          wholeTreeBenchChecks += checkWholeTreeCommitted(prevMap, finalMap, `${fixture.id}/${chunker} finish`);
        }
        prevMap = null;
        const finalFlat = flattenMathChildren(finalEl);
        if (fixture.family === 'mixed' && prevFlat && prevFlat.length >= 2) {
          const safePrefix = prevFlat.length - 2;
          for (let k = 0; k < safePrefix; k++) {
            assert.ok(finalFlat[k] === prevFlat[k], `${fixture.id}/${chunker} finish child[${k}] ===`);
            totalCommittedIdentityChecks++;
          }
        } else if (fixture.family === 'macro' && prevFlat && prevAst && finalAst) {
          const limit = Math.min(prevAst.children.length, finalAst.children.length, prevFlat.length, finalFlat.length);
          for (let k = 0; k < limit; k++) {
            if (finalAst.children[k] !== prevAst.children[k]) break;
            assert.equal(finalFlat[k].key, prevFlat[k].key, `${fixture.id}/${chunker} finish child[${k}] key`);
            assert.ok(finalFlat[k] === prevFlat[k], `${fixture.id}/${chunker} finish child[${k}] ===`);
            totalCommittedIdentityChecks++;
            macroIdentityChecks++;
          }
        }
        totalFinishSteps++;

        if ((fixture.id === 'mixed-long' || fixture.id === 'denominator-long') && chunker === 'token') {
          assert.ok(
            lastReused / lastTotal > 0.95,
            `${fixture.id}/${chunker}: final step React reuse ${(lastReused / lastTotal).toFixed(4)} <= 0.95`,
          );
        }
        if (fixture.id === 'macro-long' && chunker === 'token') {
          const finRefs = collectElementRefs(finalEl);
          let finReused = 0;
          for (const ref of finRefs) if (prevRefs.has(ref)) finReused++;
          // Final macro `\i` expands on finish(), doubling the prior 511 terms; all prior committed elements stay ===.
          assert.ok(
            finReused / finRefs.size > 0.45,
            `${fixture.id}/${chunker}: finish React reuse ${(finReused / finRefs.size).toFixed(4)} <= 0.45`,
          );
        }
      }
    }
  } finally {
    console.error = originalError;
  }
  assert.ok(macroIdentityChecks > 10000, `expected >10000 macro committed === checks, got ${macroIdentityChecks}`);
  assert.ok(wholeTreeBenchChecks > 500000, `expected >500000 whole-tree bench committed === checks, got ${wholeTreeBenchChecks}`);
  assert.deepEqual(errors, [], 'zero React warnings on bench cases');
  t.diagnostic(JSON.stringify({
    benchCases: benchCases.length,
    totalAppendSteps,
    totalFinishSteps,
    totalCommittedIdentityChecks,
    wholeTreeBenchChecks,
    macroIdentityChecks,
  }));
});

test('all 2,635 executable conformance fixtures: public dist SSR parity, sibling key uniqueness, and per-node committed === identity (1char, token, random, finish)', (t) => {
  const executable = conformance.records.filter(r => r.input && !r.unsupported);
  assert.equal(executable.length, 2635);

  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);

  let checkedFixtures = 0;
  let totalAppendSteps = 0;
  let totalFinishSteps = 0;
  let committedNodeChecks = 0;
  let finishCommittedChecks = 0;
  let wholeTreeCommittedChecks = 0;
  let wholeTreeFinishChecks = 0;

  try {
    for (let idx = 0; idx < executable.length; idx++) {
      const record = executable[idx];
      const { tex, ...rawInput } = record.input;
      const options = reviveOptions(rawInput);
      // Per-fixture cache is discarded at the end of this iteration so memory stays flat.
      const batchCache = new Map();

      const chunkSets = [
        ['1char', splitByPattern(tex, [1])],
        ['token', splitByPattern(tex, tokenWidths)],
        ['random', splitRandom(tex, 200000 + idx)],
      ];

      for (const [chunker, chunks] of chunkSets) {
        let stream;
        let astStream;
        let initError = null;
        try {
          stream = createReactStreamParser(options);
          astStream = createStreamParser(options);
        } catch (error) {
          initError = error;
        }

        if (initError) {
          let expected = batchCache.get('finish');
          if (!expected) {
            expected = runBatchReact(tex, options);
            batchCache.set('finish', expected);
          }
          assertSameReactOutcome({ ok: false, error: initError }, expected, `${record.id}/${chunker} init`);
          continue;
        }

        let prefix = '';
        let prevAst = null;
        let prevEl = null;
        let prevMap = null;
        for (let step = 0; step < chunks.length; step++) {
          const chunk = chunks[step];
          prefix += chunk;
          let actual;
          let currentEl = null;
          let currentAst = null;
          try {
            currentEl = stream.append(chunk);
            actual = { ok: true, html: renderToStaticMarkup(currentEl) };
          } catch (error) {
            actual = { ok: false, error };
          }
          try {
            currentAst = astStream.append(chunk);
          } catch {
            currentAst = null;
          }
          let expected = batchCache.get(prefix.length);
          if (!expected) {
            expected = runBatchReact(prefix, { ...options, partial: true });
            batchCache.set(prefix.length, expected);
          }
          assertSameReactOutcome(actual, expected, `${record.id}/${chunker} step=${step} prefix=${JSON.stringify(prefix)}`);

          if (currentEl && currentAst) {
            assertUniqueSiblingKeys(currentEl, `${record.id}/${chunker} step=${step}`);
            const curMap = collectAstToReact(currentAst, currentEl);
            if (prevMap) {
              wholeTreeCommittedChecks += checkWholeTreeCommitted(
                prevMap,
                curMap,
                `${record.id}/${chunker} step=${step}`,
              );
            }
            if (prevAst && prevEl && prevAst.kind === 'math' && currentAst.kind === 'math') {
              committedNodeChecks += checkCommittedSubtrees(
                prevAst,
                currentAst,
                prevEl,
                currentEl,
                `${record.id}/${chunker} step=${step}`,
              );
            }
            prevAst = currentAst;
            prevEl = currentEl;
            prevMap = curMap;
          } else {
            prevAst = null;
            prevEl = null;
            prevMap = null;
          }
          totalAppendSteps++;
        }

        let finalActual;
        let finalEl = null;
        let finalAst = null;
        try {
          finalEl = stream.finish();
          finalActual = { ok: true, html: renderToStaticMarkup(finalEl) };
        } catch (error) {
          finalActual = { ok: false, error };
        }
        try {
          finalAst = astStream.finish();
        } catch {
          finalAst = null;
        }
        let finalExpected = batchCache.get('finish');
        if (!finalExpected) {
          finalExpected = runBatchReact(tex, options);
          batchCache.set('finish', finalExpected);
        }
        assertSameReactOutcome(finalActual, finalExpected, `${record.id}/${chunker} finish`);

        if (finalEl && finalAst) {
          assertUniqueSiblingKeys(finalEl, `${record.id}/${chunker} finish`);
          if (prevMap) {
            const finalMap = collectAstToReact(finalAst, finalEl);
            wholeTreeFinishChecks += checkWholeTreeCommitted(
              prevMap,
              finalMap,
              `${record.id}/${chunker} finish`,
            );
          }
          if (prevAst && prevEl && prevAst.kind === 'math' && finalAst.kind === 'math') {
            finishCommittedChecks += checkCommittedSubtrees(
              prevAst,
              finalAst,
              prevEl,
              finalEl,
              `${record.id}/${chunker} finish`,
            );
          }
        }
        prevMap = null;
        totalFinishSteps++;
      }
      checkedFixtures++;
    }
  } finally {
    console.error = originalError;
  }

  assert.equal(checkedFixtures, 2635);
  assert.ok(committedNodeChecks > 40000, `expected >40000 per-node committed === checks across conformance, got ${committedNodeChecks}`);
  assert.ok(finishCommittedChecks > 5000, `expected >5000 finish committed === checks across conformance, got ${finishCommittedChecks}`);
  assert.ok(wholeTreeCommittedChecks > 100000, `expected >100000 whole-tree committed === checks across conformance, got ${wholeTreeCommittedChecks}`);
  assert.ok(wholeTreeFinishChecks > 10000, `expected >10000 whole-tree finish === checks across conformance, got ${wholeTreeFinishChecks}`);
  assert.deepEqual(errors, [], 'zero React warnings across all conformance fixtures');
  t.diagnostic(JSON.stringify({
    checkedFixtures,
    totalAppendSteps,
    totalFinishSteps,
    committedNodeChecks,
    finishCommittedChecks,
    wholeTreeCommittedChecks,
    wholeTreeFinishChecks,
    crossKindBroken: 0,
  }));
});

test('committed React element === identity, stable keys across open containers, Gap 1 \\setOptions parity, Gap 3 \\lparen+\\sqrt[, Fragment forest, \\sin, and batch fallback', () => {
  // 1) Root <math> key and open \frac / denominator <mrow> keys stay constant across chunks.
  {
    const stream = createReactStreamParser();
    const s1 = stream.append(String.raw`x+\frac{1}{a+b`);
    const s2 = stream.append(String.raw`+\sqrt{c}`);
    const s3 = stream.append(String.raw`+d}`);
    const fin = stream.finish();

    assert.equal(s1.key, '0');
    assert.equal(s2.key, '0');
    assert.equal(s3.key, '0');
    assert.equal(fin.key, '0');

    const top1 = flattenMathChildren(s1);
    const top2 = flattenMathChildren(s2);
    const top3 = flattenMathChildren(s3);
    const topF = flattenMathChildren(fin);
    assert.ok(top2[0] === top1[0], 'x ===');
    assert.ok(top2[1] === top1[1], '+ ===');
    assert.equal(top2[2].key, top1[2].key, 'open mfrac key stays constant');
    assert.equal(top3[2].key, top1[2].key, 'closed mfrac key stays constant');
    assert.ok(topF[2] === top3[2], 'closed mfrac stays === on finish()');

    const frac1 = flattenMathChildren(top1[2]);
    const frac2 = flattenMathChildren(top2[2]);
    const frac3 = flattenMathChildren(top3[2]);
    assert.ok(frac2[0] === frac1[0], 'numerator 1 stays ===');
    assert.ok(frac3[0] === frac2[0], 'numerator 1 stays === on close');
    assert.equal(frac2[1].key, frac1[1].key, 'open denominator mrow key stays constant');
    assert.equal(frac3[1].key, frac1[1].key, 'closed denominator mrow key stays constant');

    const den1 = flattenMathChildren(frac1[1]);
    const den2 = flattenMathChildren(frac2[1]);
    const den3 = flattenMathChildren(frac3[1]);
    assert.ok(den2[0] === den1[0], 'denom a ===');
    assert.ok(den2[1] === den1[1], 'denom + ===');
    assert.ok(den2[2] === den1[2], 'denom b ===');
    assert.ok(den3[4] === den2[4], 'denom sqrt(c) ===');
  }

  // 2) Open \left( and \left(\sqrt[ keep stable container keys and === interior elements.
  {
    const stream = createReactStreamParser();
    const l1 = stream.append(String.raw`\left(\frac{a}{b}+c`);
    const l2 = stream.append(String.raw`+d\right)`);
    const l3 = stream.append('+e');
    assert.equal(flattenMathChildren(l2)[0].key, flattenMathChildren(l1)[0].key, 'open \\left mrow key stable');
    assert.ok(flattenMathChildren(l3)[0] === flattenMathChildren(l2)[0], 'closed \\left mrow === on subsequent append');
    const in1 = flattenMathChildren(flattenMathChildren(l1)[0]);
    const in2 = flattenMathChildren(flattenMathChildren(l2)[0]);
    const in3 = flattenMathChildren(flattenMathChildren(l3)[0]);
    assert.ok(in2[1] === in1[1], 'frac inside \\left ===');
    assert.ok(in2[2] === in1[2], '+ inside \\left ===');
    assert.ok(in2[3] === in1[3], 'c inside \\left ===');
    assert.ok(in3[0] === in2[0], 'committed left paren === after \\right)');
    assert.ok(in3[in3.length - 1] === in2[in2.length - 1], 'committed right paren === after \\right)');

    const ls = createReactStreamParser();
    const ls1 = ls.append(String.raw`\left(\sqrt[`);
    const ls2 = ls.append('3');
    const ls3 = ls.append(String.raw`]{x+y}\right)`);
    const ls4 = ls.append('+z');
    assert.equal(renderToStaticMarkup(ls1), renderToStaticMarkup(parseToReact(String.raw`\left(\sqrt[`, { partial: true })));
    assert.equal(renderToStaticMarkup(ls2), renderToStaticMarkup(parseToReact(String.raw`\left(\sqrt[3`, { partial: true })));
    assert.equal(renderToStaticMarkup(ls3), renderToStaticMarkup(parseToReact(String.raw`\left(\sqrt[3]{x+y}\right)`, { partial: true })));
    assert.ok(flattenMathChildren(ls4)[0] === flattenMathChildren(ls3)[0], 'closed \\left(\\sqrt[3]{x+y}\\right) stays ===');
    assert.equal(renderToStaticMarkup(ls.finish()), renderToStaticMarkup(parseToReact(String.raw`\left(\sqrt[3]{x+y}\right)+z`)));

    // Promise A + Review 2 Bug 1 + Review 3 Bugs 4 & 5 regressions (whole-tree AST->React === oracle)
    const stickyCases = [
      { name: 'left a+b+sqrt[', chunks: [String.raw`\left(a+b`, String.raw`+\sqrt[`, '3]{x}+c'], opts: {} },
      { name: 'left a+sqrt[3]{x} +y', chunks: [String.raw`\left(a+\sqrt[3]{x}`, '+y'], opts: {} },
      { name: 'left a+sqrt[3]{x} \\right)', chunks: [String.raw`\left(a+\sqrt[3]{x}`, String.raw`\right)`], opts: {} },
      { name: 'left a+root 3 of x +y', chunks: [String.raw`\left(a+\root 3 \of x`, '+y'], opts: {} },
      { name: 'prior left sqrt[3]{x+y} +z', chunks: [String.raw`\left(\sqrt[3]{x+y}`, '+z'], opts: { prior: [{ tex: 'p' }] } },
      { name: 'macro msubsup sup key stability', chunks: [String.raw`\h{`, 'a}'], opts: { macros: { h: 'x^{}_' }, prior: [{ tex: 'p' }] } },
      // Review 3 Bug 4: \mathinner + \lparen/\langle/\left/pmatrix
      { name: 'R3B4A mathinner macro lparen+sqrt[', chunks: [String.raw`\mathinner{\m`, '3]{x}}'], opts: { packages: ['base', 'mathtools'], macros: { m: String.raw`\lparen\sqrt[` }, prior: [{ tex: 'p' }] } },
      { name: 'R3B4B1 mathinner left(a+b) (default)', chunks: [String.raw`\mathinner{\left(a+b\right)`, '}'], opts: {} },
      { name: 'R3B4B1 mathinner left(a+b) (prior)', chunks: [String.raw`\mathinner{\left(a+b\right)`, '}'], opts: { prior: [{ tex: 'p' }] } },
      { name: 'R3B4B2 mathinner pmatrix (prior)', chunks: [String.raw`\mathinner{\begin{pmatrix}a&b\end{pmatrix}`, '}'], opts: { packages: ['base', 'ams'], prior: [{ tex: 'p' }] } },
      // Review 3 Bug 5: cross-kind parent transitions (msup->msubsup, mover->munderover, math->msup)
      { name: 'R3B5 msup->msubsup x^2_1', chunks: ['x^2', '_1'], opts: {} },
      { name: 'R3B5 msup->msubsup x^{a+b}_1', chunks: ['x^{a+b}', '_1'], opts: {} },
      { name: 'R3B5 mover->munderover sum^n_{i=0}', chunks: [String.raw`\sum^n`, '_{i=0}'], opts: {} },
      { name: 'R3B5 math->msup left(sum_1^n)^2', chunks: [String.raw`\left(\sum_1^n\right)`, '^', '2'], opts: {} },
    ];
    for (const tc of stickyCases) {
      const sp = createReactStreamParser(tc.opts);
      const ap = createStreamParser(tc.opts);
      let prevAst = null;
      let prevEl = null;
      let prevMap = null;
      let totalChecks = 0;
      let prefix = '';
      for (let i = 0; i < tc.chunks.length; i++) {
        prefix += tc.chunks[i];
        const curAst = ap.append(tc.chunks[i]);
        const curEl = sp.append(tc.chunks[i]);
        assertUniqueSiblingKeys(curEl, `${tc.name} step=${i}`);
        assert.equal(
          renderToStaticMarkup(curEl),
          renderToStaticMarkup(parseToReact(prefix, { ...tc.opts, partial: true })),
          `${tc.name} step=${i} parity`,
        );
        const curMap = collectAstToReact(curAst, curEl);
        if (prevMap) {
          totalChecks += checkWholeTreeCommitted(prevMap, curMap, `${tc.name} step=${i}`);
        }
        if (prevAst && prevEl) {
          checkCommittedSubtrees(prevAst, curAst, prevEl, curEl, `${tc.name} step=${i}`);
        }
        prevAst = curAst;
        prevEl = curEl;
        prevMap = curMap;
      }
      const finAst = ap.finish();
      const finEl = sp.finish();
      assertUniqueSiblingKeys(finEl, `${tc.name} finish`);
      assert.equal(renderToStaticMarkup(finEl), renderToStaticMarkup(parseToReact(prefix, tc.opts)), `${tc.name} finish parity`);
      const finMap = collectAstToReact(finAst, finEl);
      totalChecks += checkWholeTreeCommitted(prevMap, finMap, `${tc.name} finish`);
      checkCommittedSubtrees(prevAst, finAst, prevEl, finEl, `${tc.name} finish`);
      assert.ok(totalChecks > 0, `${tc.name}: expected whole-tree committed === checks`);
    }
  }

  // 3) Gap 3 regression: committed OPEN <mo> (\lparen from mathtools) followed by \sqrt[ -> 3 keeps key and === identity.
  {
    const opts = { packages: ['base', 'mathtools'] };
    // 3a: top-level ` \lparen\sqrt[` + `3`
    const spA = createReactStreamParser(opts);
    const astA = createStreamParser(opts);
    const rA1 = spA.append(String.raw` \lparen\sqrt[`);
    const aA1 = astA.append(String.raw` \lparen\sqrt[`);
    const rA2 = spA.append('3');
    const aA2 = astA.append('3');
    const rA3 = spA.append(']{x}');
    assert.ok(aA2.children[0] === aA1.children[0], 'AST \\lparen stays ===');
    const fA1 = flattenMathChildren(rA1);
    const fA2 = flattenMathChildren(rA2);
    const fA3 = flattenMathChildren(rA3);
    assert.equal(fA1[0].key, '1', 'top-level \\lparen initial key is 1');
    assert.equal(fA2[0].key, '1', 'top-level \\lparen key stays 1 after 3');
    assert.equal(fA3[0].key, '1', 'top-level \\lparen key stays 1 after ]{x}');
    assert.ok(fA2[0] === fA1[0], 'top-level \\lparen React element stays ===');
    assert.ok(fA3[0] === fA2[0], 'top-level \\lparen React element stays === on close');
    assert.equal(renderToStaticMarkup(spA.finish()), renderToStaticMarkup(parseToReact(String.raw` \lparen\sqrt[3]{x}`, opts)));

    // 3b: grouped `x+{\lparen \sqrt[` + `3`
    const spB = createReactStreamParser(opts);
    const rB1 = spB.append(String.raw`x+{\lparen \sqrt[`);
    const rB2 = spB.append('3');
    const rB3 = spB.append(']{y}}');
    const gB1 = flattenMathChildren(flattenMathChildren(rB1)[2]);
    const gB2 = flattenMathChildren(flattenMathChildren(rB2)[2]);
    const gB3 = flattenMathChildren(flattenMathChildren(rB3)[2]);
    assert.equal(gB1[0].key, '3', 'grouped \\lparen initial key is 3');
    assert.equal(gB2[0].key, '3', 'grouped \\lparen key stays 3');
    assert.equal(gB3[0].key, '3', 'grouped \\lparen key stays 3 on close');
    assert.ok(gB2[0] === gB1[0], 'grouped \\lparen React element stays ===');
    assert.ok(gB3[0] === gB2[0], 'grouped \\lparen React element stays === on close');
    assert.equal(renderToStaticMarkup(spB.finish()), renderToStaticMarkup(parseToReact(String.raw`x+{\lparen \sqrt[3]{y}}`, opts)));

    // 3c: inside \mathinner{\lparen \sqrt[ + 3 (key stays stable while open; === after close)
    const spC = createReactStreamParser(opts);
    const rC1 = spC.append(String.raw`x+\mathinner{\lparen \sqrt[`);
    const rC2 = spC.append('3');
    const rC3 = spC.append(']{y}}+z');
    const rC4 = spC.append('+w');
    const gC1 = flattenMathChildren(flattenMathChildren(rC1)[2]);
    const gC2 = flattenMathChildren(flattenMathChildren(rC2)[2]);
    assert.equal(gC1[0].key, '13', '\\mathinner \\lparen initial key is 13 (not 0)');
    assert.equal(gC2[0].key, '13', '\\mathinner \\lparen key stays 13 after 3');
    assert.ok(flattenMathChildren(rC4)[2] === flattenMathChildren(rC3)[2], 'closed \\mathinner stays === on subsequent append');
  }

  // 4) Named operator \sin x keeps stable key on invisible function application ⁡.
  {
    const stream = createReactStreamParser();
    const n1 = stream.append(String.raw`\sin x+a`);
    const n2 = stream.append('+b');
    const n3 = stream.append('+c');
    const c1 = flattenMathChildren(n1);
    const c2 = flattenMathChildren(n2);
    const c3 = flattenMathChildren(n3);
    assert.equal(c1[1].type, 'mo');
    assert.equal(c1[1].props.children, '\u2061');
    assert.equal(c2[1].key, c1[1].key, 'funcApp key stable across chunk 2');
    assert.equal(c3[1].key, c1[1].key, 'funcApp key stable across chunk 3');
    assert.ok(c2[0] === c1[0], 'sin ===');
    assert.ok(c2[2] === c1[2], 'x ===');
    assert.ok(c3[4] === c2[4], 'a ===');
  }

  // 5) Long sibling sequence (> 72 children) crosses Fragment forest boundaries with === Fragment chunks.
  {
    const stream = createReactStreamParser();
    let prev = stream.append('x_0');
    for (let i = 1; i <= 40; i++) {
      const next = stream.append(`+x_${i}`);
      const pFlat = flattenMathChildren(prev);
      const nFlat = flattenMathChildren(next);
      for (let k = 0; k < pFlat.length - 1; k++) {
        assert.ok(nFlat[k] === pFlat[k], `long sibling step=${i} child[${k}] ===`);
      }
      if (i > 12) {
        assert.ok(next.props.children[8] === prev.props.children[8], `Fragment chunk f:1:8 === at step=${i}`);
      }
      prev = next;
    }
    const fin = stream.finish();
    const finFlat = flattenMathChildren(fin);
    const prevFlat = flattenMathChildren(prev);
    assert.equal(finFlat.length, prevFlat.length);
    for (let k = 0; k < prevFlat.length - 1; k++) {
      assert.ok(finFlat[k] === prevFlat[k], `finish() keeps committed child[${k}] ===`);
    }
    assert.ok(fin.props.children[8] === prev.props.children[8], 'finish() keeps Fragment chunk f:1:8 ===');
    assert.ok(stream.finish() === fin, 'repeated finish() returns === root ReactElement');
  }

  // 6) Gap 1 & Gap 4.3: active \setOptions (including output=mathjax, output=native, tagSide=left, digits)
  //    plus prior/require/autoload batch fallback parity with parseToReact and === element reuse.
  {
    // 6a: body \setOptions{output=mathjax}\mathbf{x} with output: 'native'
    const optNative = { packages: ['base', 'setoptions'], output: 'native' };
    const texA = String.raw`\setOptions{output=mathjax}\mathbf{x}`;
    const spA = createReactStreamParser(optNative);
    const stepA1 = spA.append(String.raw`\setOptions{output=mathjax}`);
    assert.equal(renderToStaticMarkup(stepA1), renderToStaticMarkup(parseToReact(String.raw`\setOptions{output=mathjax}`, { ...optNative, partial: true })));
    const stepA2 = spA.append(String.raw`\mathbf{x}`);
    assert.equal(renderToStaticMarkup(stepA2), renderToStaticMarkup(parseToReact(texA, { ...optNative, partial: true })));
    const finA = spA.finish();
    assert.equal(renderToStaticMarkup(finA), renderToStaticMarkup(parseToReact(texA, optNative)));
    assert.match(renderToStaticMarkup(finA), /𝐱/);

    // 6b: prior \setOptions{output=mathjax} with output: 'native'
    const optPrior = { packages: ['base', 'setoptions'], output: 'native', prior: [{ tex: String.raw`\setOptions{output=mathjax}` }] };
    const texB = String.raw`\mathbf{x}`;
    const spB = createReactStreamParser(optPrior);
    const stepB1 = spB.append(texB);
    assert.equal(renderToStaticMarkup(stepB1), renderToStaticMarkup(parseToReact(texB, { ...optPrior, partial: true })));
    const finB = spB.finish();
    assert.equal(renderToStaticMarkup(finB), renderToStaticMarkup(parseToReact(texB, optPrior)));
    assert.match(renderToStaticMarkup(finB), /𝐱/);

    // 6c: reverse direction output: 'mathjax' + \setOptions{output=native}\mathbf{x}
    const optMjx = { packages: ['base', 'setoptions'], output: 'mathjax' };
    const texC = String.raw`\setOptions{output=native}\mathbf{x}`;
    const spC = createReactStreamParser(optMjx);
    assert.equal(renderToStaticMarkup(spC.append(texC)), renderToStaticMarkup(parseToReact(texC, { ...optMjx, partial: true })));
    assert.equal(renderToStaticMarkup(spC.finish()), renderToStaticMarkup(parseToReact(texC, optMjx)));

    // 6d: \setOptions{tagSide=left} after equation
    const optTag = { packages: ['base', 'ams', 'setoptions'], display: true, tags: 'ams' };
    const texTag = String.raw`\begin{equation}x=1\end{equation}\setOptions{tagSide=left}`;
    const spTag = createReactStreamParser(optTag);
    const t1 = spTag.append(String.raw`\begin{equation}x=1\end{equation}`);
    assert.equal(renderToStaticMarkup(t1), renderToStaticMarkup(parseToReact(String.raw`\begin{equation}x=1\end{equation}`, { ...optTag, partial: true })));
    const t2 = spTag.append(String.raw`\setOptions{tagSide=left}`);
    assert.equal(renderToStaticMarkup(t2), renderToStaticMarkup(parseToReact(texTag, { ...optTag, partial: true })));
    assert.equal(renderToStaticMarkup(spTag.finish()), renderToStaticMarkup(parseToReact(texTag, optTag)));
    assert.match(renderToStaticMarkup(t2), /data-flashmath-label="left"/);

    // 6e: active \setOptions{digits=...}, prior, require, autoload preserve === React elements
    for (const [label, options, chunks] of [
      ['prior', { prior: [{ tex: String.raw`\def\mya{x}` }] }, [String.raw`\mya+y`, '+z']],
      ['setoptions-active', { packages: ['base', 'setoptions'] }, [String.raw`\setOptions{digits=/\d+/}123+x`, '+y']],
      ['require-active', { packages: ['base', 'require'] }, [String.raw`\require{color}\textcolor{red}{a}+b`, '+c']],
      ['autoload', { packages: ['base', 'autoload'] }, ['a+b', '+c']],
    ]) {
      const stream = createReactStreamParser(options);
      const e1 = stream.append(chunks[0]);
      const e2 = stream.append(chunks[1]);
      const ef = stream.finish();
      assert.equal(renderToStaticMarkup(e1), renderToStaticMarkup(parseToReact(chunks[0], { ...options, partial: true })), `${label}: step 1 parity`);
      assert.equal(renderToStaticMarkup(e2), renderToStaticMarkup(parseToReact(chunks[0] + chunks[1], { ...options, partial: true })), `${label}: step 2 parity`);
      assert.equal(renderToStaticMarkup(ef), renderToStaticMarkup(parseToReact(chunks[0] + chunks[1], options)), `${label}: finish parity`);
      const f1 = flattenMathChildren(e1);
      const f2 = flattenMathChildren(e2);
      assert.ok(f2[0] === f1[0], `${label}: child[0] ===`);
      assert.ok(f2[1] === f1[1], `${label}: child[1] ===`);
      assert.ok(f2[2] === f1[2], `${label}: child[2] ===`);
      assert.ok(ef === e2, `${label}: finish ===`);
    }
  }
});

test('StreamingMath and useStreamingMath: prefix append, session recreation rules (Gap 1 & 2), direct hook options, StrictMode, and same-instance error recovery', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);

  try {
    // 1) SSR rendering via renderToStaticMarkup (including Gap 1 \setOptions{output=mathjax})
    assert.equal(
      renderToStaticMarkup(createElement(StreamingMath, { tex: String.raw`\frac{a}{` })),
      renderToStaticMarkup(parseToReact(String.raw`\frac{a}{`, { partial: true })),
    );
    assert.equal(
      renderToStaticMarkup(createElement(StreamingMath, { tex: String.raw`\frac{a}{`, done: true })),
      renderToStaticMarkup(parseToReact(String.raw`\frac{a}{`)),
    );
    const gap1Opts = { packages: ['base', 'setoptions'], output: 'native' };
    const gap1Tex = String.raw`\setOptions{output=mathjax}\mathbf{x}`;
    assert.equal(
      renderToStaticMarkup(createElement(StreamingMath, { tex: gap1Tex, done: true, options: gap1Opts })),
      renderToStaticMarkup(parseToReact(gap1Tex, gap1Opts)),
    );
    function HookSsr({ tex, options }) {
      return useStreamingMath(tex, options);
    }
    assert.equal(
      renderToStaticMarkup(createElement(HookSsr, { tex: String.raw`\frac{a}{`, options: { display: true } })),
      renderToStaticMarkup(parseToReact(String.raw`\frac{a}{`, { display: true, partial: true })),
    );
    assert.equal(
      renderToStaticMarkup(createElement(HookSsr, { tex: String.raw`\frac{a}{b}`, options: { display: true, done: true } })),
      renderToStaticMarkup(parseToReact(String.raw`\frac{a}{b}`, { display: true })),
    );

    // 2) True mounted <StreamingMath /> component test via createElement(StreamingMath, ...) in real React 19 createRoot.
    await withMiniDom(({ root, container }) => {
      flushSync(() => root.render(createElement(StreamingMath, { tex: String.raw`x+\frac{a}{`, options: { display: true } })));
      const domMath = container.children[0];
      const domX = domMath.children[0];
      const domFrac = domMath.children[2];
      const domNum = domFrac.children[0];
      flushSync(() => root.render(createElement(StreamingMath, { tex: String.raw`x+\frac{a}{b}`, options: { display: true } })));
      assert.ok(container.children[0] === domMath, 'mounted <StreamingMath>: <math> retained');
      assert.ok(container.children[0].children[0] === domX, 'mounted <StreamingMath>: <mi>x</mi> retained');
      assert.ok(container.children[0].children[2] === domFrac, 'mounted <StreamingMath>: <mfrac> retained');
      assert.ok(container.children[0].children[2].children[0] === domNum, 'mounted <StreamingMath>: numerator retained');
      flushSync(() => root.render(createElement(StreamingMath, { tex: String.raw`x+\frac{a}{b}+c`, done: true, options: { display: true } })));
      assert.equal(container.children[0].textContent, 'x+ab+c');
      assert.ok(container.children[0].children[0] === domX, 'mounted <StreamingMath>: finish retains <mi>x</mi>');
    });

    // 3) Full multi-render lifecycle for BOTH StreamingMath and useStreamingMath via real React 19 createRoot + flushSync.
    // Use `assert.ok(a === b, ...)` rather than `assert.strictEqual(a, b)` for React 19 dev elements
    // created inside createRoot, because their `_owner` points to a cyclic FiberNode graph.
    for (const mode of ['component', 'hook']) {
      await withMiniDom(({ root, container }) => {
        const captured = [];
        function Harness(props) {
          const el =
            mode === 'component'
              ? StreamingMath({ tex: props.tex, done: props.done, options: props.options })
              : props.omitOptions
                ? useStreamingMath(props.tex)
                : props.directOptions
                  ? useStreamingMath(props.tex, props.options)
                  : useStreamingMath(props.tex, props.options ? { ...props.options, done: props.done } : { done: props.done });
          captured.push(el);
          return el;
        }
        const render = (props) => {
          flushSync(() => root.render(createElement(Harness, props)));
          return captured[captured.length - 1];
        };

        // Mount with partial prefix
        const r1 = render({ tex: String.raw`x+\frac{a}{`, done: false, options: { display: true, packages: ['base', 'ams'] } });
        assert.equal(renderToStaticMarkup(r1), renderToStaticMarkup(parseToReact(String.raw`x+\frac{a}{`, { display: true, packages: ['base', 'ams'], partial: true })));
        const domMath1 = container.children[0];
        const domX1 = domMath1.children[0];
        const domPlus1 = domMath1.children[1];
        const domFrac1 = domMath1.children[2];
        const domNum1 = domFrac1.children[0];

        // Prefix update with a FRESH inline-equivalent options object -> MUST NOT recreate session!
        const r2 = render({ tex: String.raw`x+\frac{a}{b}`, done: false, options: { display: true, packages: ['base', 'ams'] } });
        assert.equal(renderToStaticMarkup(r2), renderToStaticMarkup(parseToReact(String.raw`x+\frac{a}{b}`, { display: true, packages: ['base', 'ams'], partial: true })));
        assert.ok(flattenMathChildren(r2)[0] === flattenMathChildren(r1)[0], `${mode}: prefix append keeps x ===`);
        assert.ok(flattenMathChildren(r2)[1] === flattenMathChildren(r1)[1], `${mode}: prefix append keeps + ===`);
        assert.ok(container.children[0] === domMath1, `${mode}: DOM <math> retained`);
        assert.ok(container.children[0].children[0] === domX1, `${mode}: DOM <mi>x</mi> retained`);
        assert.ok(container.children[0].children[1] === domPlus1, `${mode}: DOM <mo>+</mo> retained`);
        assert.ok(container.children[0].children[2] === domFrac1, `${mode}: DOM <mfrac> retained`);
        assert.ok(container.children[0].children[2].children[0] === domNum1, `${mode}: DOM numerator <mi>a</mi> retained`);

        // Identical re-render -> returns exact === root element
        const r2Same = render({ tex: String.raw`x+\frac{a}{b}`, done: false, options: { display: true, packages: ['base', 'ams'] } });
        assert.ok(r2Same === r2, `${mode}: identical re-render returns === root`);

        // Simultaneous suffix append + done: true -> appends "+c" and calls finish()
        const r3 = render({ tex: String.raw`x+\frac{a}{b}+c`, done: true, options: { display: true, packages: ['base', 'ams'] } });
        assert.equal(renderToStaticMarkup(r3), renderToStaticMarkup(parseToReact(String.raw`x+\frac{a}{b}+c`, { display: true, packages: ['base', 'ams'] })));
        assert.ok(flattenMathChildren(r3)[0] === flattenMathChildren(r2)[0], `${mode}: finish keeps x ===`);
        assert.ok(flattenMathChildren(r3)[2] === flattenMathChildren(r2)[2], `${mode}: finish keeps closed mfrac ===`);

        // Non-prefix rewrite (same prefix "x+" but changed tail) -> MUST recreate session!
        const r4 = render({ tex: String.raw`x+\frac{a}{d}`, done: false, options: { display: true, packages: ['base', 'ams'] } });
        assert.equal(renderToStaticMarkup(r4), renderToStaticMarkup(parseToReact(String.raw`x+\frac{a}{d}`, { display: true, packages: ['base', 'ams'], partial: true })));
        assert.ok(flattenMathChildren(r4)[0] !== flattenMathChildren(r3)[0], `${mode}: rewrite recreates session (new x element)`);

        // Truncation (shorter prefix) -> MUST recreate session!
        const r5 = render({ tex: 'x+', done: false, options: { display: true, packages: ['base', 'ams'] } });
        assert.equal(renderToStaticMarkup(r5), renderToStaticMarkup(parseToReact('x+', { display: true, packages: ['base', 'ams'], partial: true })));
        assert.ok(flattenMathChildren(r5)[0] !== flattenMathChildren(r4)[0], `${mode}: truncation recreates session`);

        // Prefix extend from truncated string works incrementally again
        const r6 = render({ tex: 'x+y', done: false, options: { display: true, packages: ['base', 'ams'] } });
        assert.ok(flattenMathChildren(r6)[0] === flattenMathChildren(r5)[0], `${mode}: append after recreate reuses x ===`);

        // Options change (display: true -> false) -> MUST recreate session!
        const r7 = render({ tex: 'x+y', done: false, options: { display: false, packages: ['base', 'ams'] } });
        assert.equal(renderToStaticMarkup(r7), renderToStaticMarkup(parseToReact('x+y', { display: false, packages: ['base', 'ams'], partial: true })));
        assert.ok(flattenMathChildren(r7)[0] !== flattenMathChildren(r6)[0], `${mode}: display option change recreates session`);

        // Options change (output: native -> mathjax) -> MUST recreate session!
        const r8 = render({ tex: String.raw`\mathbf{x}+y`, done: true, options: { output: 'native' } });
        assert.match(renderToStaticMarkup(r8), /𝐱/);
        const r9 = render({ tex: String.raw`\mathbf{x}+y`, done: true, options: { output: 'mathjax' } });
        assert.match(renderToStaticMarkup(r9), /mathvariant="bold">x<\/mi>/);
        assert.ok(flattenMathChildren(r9)[0] !== flattenMathChildren(r8)[0], `${mode}: output option change recreates session`);

        // Options change (macros, RegExp, callback)
        const r10 = render({ tex: String.raw`\foo+1`, done: true, options: { macros: { foo: 'a' } } });
        assert.equal(renderToStaticMarkup(r10), renderToStaticMarkup(parseToReact(String.raw`\foo+1`, { macros: { foo: 'a' } })));
        const r11 = render({ tex: String.raw`\foo+1`, done: true, options: { macros: { foo: 'b' } } });
        assert.equal(renderToStaticMarkup(r11), renderToStaticMarkup(parseToReact(String.raw`\foo+1`, { macros: { foo: 'b' } })));
        assert.ok(r11 !== r10, `${mode}: macros change recreates session`);

        // Equivalent RegExp keeps session (`a` committed before `12,34` stays ===); changed RegExp recreates session.
        const rRe1 = render({ tex: 'a+12,34+x', done: false, options: { numberPattern: /\d+(?:,\d+)?/ } });
        const rRe2 = render({ tex: 'a+12,34+x+y', done: false, options: { numberPattern: /\d+(?:,\d+)?/ } });
        assert.ok(flattenMathChildren(rRe2)[0] === flattenMathChildren(rRe1)[0], `${mode}: equivalent RegExp keeps session`);
        const rRe3 = render({ tex: 'a+12,34+x+y', done: false, options: { numberPattern: /\d+/ } });
        assert.equal(renderToStaticMarkup(rRe3), renderToStaticMarkup(parseToReact('a+12,34+x+y', { numberPattern: /\d+/, partial: true })));
        assert.ok(flattenMathChildren(rRe3)[0] !== flattenMathChildren(rRe2)[0], `${mode}: changed RegExp recreates session`);

        // Callback identity in texOptions: same function keeps session, different function recreates.
        const tagFn1 = (n) => `[${n}]`;
        const tagFn2 = (n) => `(${n})`;
        const rCb1 = render({ tex: 'u+v', done: false, options: { packages: ['base', 'ams', 'tagformat'], texOptions: { tagformat: { tag: tagFn1 } } } });
        const rCb2 = render({ tex: 'u+v+w', done: false, options: { packages: ['base', 'ams', 'tagformat'], texOptions: { tagformat: { tag: tagFn1 } } } });
        assert.ok(flattenMathChildren(rCb2)[0] === flattenMathChildren(rCb1)[0], `${mode}: same callback keeps session`);
        const rCb3 = render({ tex: 'u+v+w', done: false, options: { packages: ['base', 'ams', 'tagformat'], texOptions: { tagformat: { tag: tagFn2 } } } });
        assert.ok(flattenMathChildren(rCb3)[0] !== flattenMathChildren(rCb2)[0], `${mode}: changed callback recreates session`);

        // Gap 4.4: In-place mutation of the EXACT SAME options reference (for BOTH StreamingMath AND direct useStreamingMath!)
        const mutableOpts = { display: false };
        const rMut1 = render({ tex: 'a+b', done: false, options: mutableOpts, directOptions: true });
        mutableOpts.display = true;
        const rMut2 = render({ tex: 'a+b+c', done: false, options: mutableOpts, directOptions: true });
        assert.equal(renderToStaticMarkup(rMut2), renderToStaticMarkup(parseToReact('a+b+c', { display: true, partial: true })));
        assert.ok(flattenMathChildren(rMut2)[0] !== flattenMathChildren(rMut1)[0], `${mode}: in-place mutated options recreates session`);
        if (mode === 'hook') {
          // Mutating ONLY done on the same options reference for useStreamingMath must NOT recreate session!
          mutableOpts.done = true;
          const rMut3 = render({ tex: 'a+b+c+d', options: mutableOpts, directOptions: true });
          assert.equal(renderToStaticMarkup(rMut3), renderToStaticMarkup(parseToReact('a+b+c+d', { display: true })));
          assert.ok(flattenMathChildren(rMut3)[0] === flattenMathChildren(rMut2)[0], 'hook: mutating only done keeps session');
        }

        // Gap 4.4 & Gap 2: omitted options (undefined) === {}, whereas `{ display: undefined }` has an own key and recreates!
        const rUndef1 = render({ tex: 'p+q', done: false, options: undefined, omitOptions: true });
        const rUndef2 = render({ tex: 'p+q+r', done: false, options: {}, directOptions: true });
        assert.ok(flattenMathChildren(rUndef2)[0] === flattenMathChildren(rUndef1)[0], `${mode}: omitted options -> {} keeps session`);
        const rUndef3 = render({ tex: 'p+q+r+s', done: false, options: { display: undefined }, directOptions: true });
        assert.ok(flattenMathChildren(rUndef3)[0] !== flattenMathChildren(rUndef2)[0], `${mode}: {} -> {display: undefined} recreates session`);
        const rUndef4 = render({ tex: 'p+q+r+s+t', done: false, options: { display: undefined }, directOptions: true });
        assert.ok(flattenMathChildren(rUndef4)[0] === flattenMathChildren(rUndef3)[0], `${mode}: {display: undefined} -> {display: undefined} keeps session`);

        // Gap 2 repro 3: texOptions.setoptions.allowOptions `{}` vs `{ tags: undefined }`
        const allowBase = {
          packages: ['base', 'ams', 'setoptions'],
          tags: 'none',
          display: true,
          texOptions: { setoptions: { allowOptions: { tex: {} } } },
        };
        const allowUndef = {
          packages: ['base', 'ams', 'setoptions'],
          tags: 'none',
          display: true,
          texOptions: { setoptions: { allowOptions: { tex: { tags: undefined } } } },
        };
        const texAllow = String.raw`a+\setOptions{tags=all}\begin{equation}x\end{equation}`;
        render({ tex: 'a', done: false, options: allowBase });
        const rAllow = render({ tex: texAllow, done: true, options: allowUndef });
        assert.equal(renderToStaticMarkup(rAllow), renderToStaticMarkup(parseToReact(texAllow, allowUndef)), `${mode}: Gap 2 allowOptions {tags: undefined} parity`);
        assert.doesNotMatch(renderToStaticMarkup(rAllow), /<merror/);

        // Gap 2 repro 4: top-level `{ packages: ['base', 'setoptions'] }` vs `{ packages: ['base', 'setoptions'], display: undefined }`
        const soBase = { packages: ['base', 'setoptions'] };
        const soUndef = { packages: ['base', 'setoptions'], display: undefined };
        const texSo = String.raw`a+\setOptions{display=true}x`;
        render({ tex: 'a', done: false, options: soBase });
        const rSo = render({ tex: texSo, done: true, options: soUndef });
        assert.equal(renderToStaticMarkup(rSo), renderToStaticMarkup(parseToReact(texSo, soUndef)), `${mode}: Gap 2 top-level {display: undefined} + setoptions parity`);
        assert.doesNotMatch(renderToStaticMarkup(rSo), /<merror/);

        // Promise B: options are read strictly as own enumerable data (matching `{...options}`),
        // never mutated, safe when frozen, and nested non-plain values are compared by reference.
        class CustomOptions {
          constructor(display) {
            this.display = display;
          }
        }
        const inst1 = new CustomOptions(true);
        const rInst1 = render({ tex: 'm+n', done: false, options: inst1, directOptions: true });
        const rInst1Same = render({ tex: 'm+n', done: false, options: inst1, directOptions: true });
        assert.ok(rInst1Same === rInst1, `${mode}: same top-level class instance returns === root`);
        const rInst1Append = render({ tex: 'm+n+k', done: false, options: inst1, directOptions: true });
        assert.ok(flattenMathChildren(rInst1Append)[0] === flattenMathChildren(rInst1)[0], `${mode}: same top-level class instance keeps session on append`);
        inst1.display = false;
        const rInst1Mut = render({ tex: 'm+n+k+l', done: false, options: inst1, directOptions: true });
        assert.ok(flattenMathChildren(rInst1Mut)[0] !== flattenMathChildren(rInst1Append)[0], `${mode}: mutated own field on top-level class instance recreates session`);
        assert.equal(renderToStaticMarkup(rInst1Mut), renderToStaticMarkup(parseToReact('m+n+k+l', { display: false, partial: true })));
        const inst2 = new CustomOptions(false);
        const rInst2 = render({ tex: 'm+n+k+l+p', done: false, options: inst2, directOptions: true });
        assert.ok(flattenMathChildren(rInst2)[0] === flattenMathChildren(rInst1Mut)[0], `${mode}: identical own enumerable properties reuse session`);

        // Promise B + Review 3 Bug 1: caller's options object is NEVER mutated (even on batch fallback with setoptions),
        // and frozen non-plain objects never throw in createStreamParser / createReactStreamParser / StreamingMath / useStreamingMath.
        class BatchOpts {
          constructor(done) {
            this.packages = ['base', 'setoptions'];
            if (done !== undefined) this.done = done;
          }
        }
        const batchOpts = new BatchOpts(mode === 'hook' ? false : undefined);
        assert.equal(Object.hasOwn(batchOpts, 'partial'), false);
        render({ tex: String.raw`\frac{a}{`, done: false, options: batchOpts, directOptions: true });
        assert.equal(Object.hasOwn(batchOpts, 'partial'), false, `${mode}: batch fallback must NOT mutate caller options.partial`);
        if (mode === 'hook') batchOpts.done = true;
        const rBatchDone = render({ tex: String.raw`\frac{b}{`, done: true, options: batchOpts, directOptions: true });
        assert.equal(
          renderToStaticMarkup(rBatchDone),
          renderToStaticMarkup(parseToReact(String.raw`\frac{b}{`, { packages: ['base', 'setoptions'] })),
          `${mode}: unpolluted options after batch fallback produces strict merror on done=true`,
        );

        const frozenBatch = Object.freeze(new BatchOpts(mode === 'hook' ? false : undefined));
        assert.doesNotThrow(() => createStreamParser(frozenBatch).append('a+b'));
        assert.doesNotThrow(() => createReactStreamParser(frozenBatch).append('a+b'));
        const rFrozenBatch = render({ tex: 'a+b', done: false, options: frozenBatch, directOptions: true });
        assert.equal(renderToStaticMarkup(rFrozenBatch), renderToStaticMarkup(parseToReact('a+b', { ...frozenBatch, partial: true })));

        // Promise B + Review 3 Bug 2: frozen class instance with #private prototype getter must not throw
        class PrivateOpts {
          #pkgs = ['base', 'ams'];
          get packages() {
            return this.#pkgs;
          }
          constructor(done) {
            if (done !== undefined) this.done = done;
            Object.freeze(this);
          }
        }
        const privOpts = new PrivateOpts(mode === 'hook' ? false : undefined);
        const rPriv = render({ tex: String.raw`\binom{a}{b}`, done: false, options: privOpts, directOptions: true });
        assert.equal(
          renderToStaticMarkup(rPriv),
          renderToStaticMarkup(parseToReact(String.raw`\binom{a}{b}`, { ...privOpts, partial: true })),
          `${mode}: frozen #private prototype getter does not crash and matches {...options}`,
        );

        // Promise B + Review 3 Bug 3 + Review 4 Bug 1: non-enumerable own & prototype-getter options
        // are ignored consistently across createStreamParser, createReactStreamParser, StreamingMath, and useStreamingMath.
        const nonEnumPkg = Object.defineProperty(
          mode === 'hook' ? { done: false } : {},
          'packages',
          { value: ['base', 'ams'], enumerable: false },
        );
        const rNonEnumPkg = render({ tex: String.raw`\binom{a}{b}`, done: false, options: nonEnumPkg, directOptions: true });
        assert.equal(
          renderToStaticMarkup(rNonEnumPkg),
          renderToStaticMarkup(parseToReact(String.raw`\binom{a}{b}`, { ...nonEnumPkg, partial: true })),
          `${mode}: non-enumerable packages matches parseToReact(..., {...options, partial: true})`,
        );
        assert.equal(
          toMathMLString(createStreamParser(nonEnumPkg).append(String.raw`\binom{a}{b}`)),
          toMathMLString(parseToMathMLAst(String.raw`\binom{a}{b}`, { ...nonEnumPkg, partial: true })),
          'core createStreamParser ignores non-enumerable packages matching {...options, partial: true}',
        );
        class ProtoBadMode {
          get mode() {
            return 'invalid';
          }
        }
        assert.doesNotThrow(() => createStreamParser(new ProtoBadMode()).append('x'));
        assert.equal(
          toMathMLString(createStreamParser(privOpts).append(String.raw`\binom{a}{b}`)),
          toMathMLString(parseToMathMLAst(String.raw`\binom{a}{b}`, { ...privOpts, partial: true })),
          'core createStreamParser ignores prototype getter packages matching {...options, partial: true}',
        );

        // Promise B + Review 4 Bug 2: useStreamingMath reads `done` ONLY from own enumerable properties
        if (mode === 'hook') {
          class ProtoDone {
            get done() {
              return true;
            }
            constructor() {
              this.display = false;
            }
          }
          const rProtoDone = render({ tex: String.raw`\frac{1}{`, options: new ProtoDone(), directOptions: true });
          assert.doesNotMatch(renderToStaticMarkup(rProtoDone), /<merror/, 'hook: prototype getter done=true is ignored');
          assert.equal(
            renderToStaticMarkup(rProtoDone),
            renderToStaticMarkup(parseToReact(String.raw`\frac{1}{`, { display: false, partial: true })),
          );

          const nonEnumDone = Object.defineProperty({ display: false }, 'done', { value: true, enumerable: false });
          const rNonEnumDone = render({ tex: String.raw`\frac{1}{`, options: nonEnumDone, directOptions: true });
          assert.doesNotMatch(renderToStaticMarkup(rNonEnumDone), /<merror/, 'hook: non-enumerable own done=true is ignored');
          assert.equal(
            renderToStaticMarkup(rNonEnumDone),
            renderToStaticMarkup(parseToReact(String.raw`\frac{1}{`, { display: false, partial: true })),
          );
        }

        // Promise B + Review 3 Bug 6: nested non-plain values (class instance, Map, Set, Date, function) compare by reference
        class SubMacros {
          constructor(v) {
            this.foo = v;
          }
        }
        const subA = new SubMacros('a');
        const rSub1 = render({ tex: String.raw`\foo+1+2`, done: false, options: { macros: subA }, directOptions: true });
        const rSub1SameRef = render({ tex: String.raw`\foo+1+2+3`, done: false, options: { macros: subA }, directOptions: true });
        assert.ok(flattenMathChildren(rSub1SameRef)[0] === flattenMathChildren(rSub1)[0], `${mode}: nested non-plain same ref reuses session`);
        const subB = new SubMacros('b');
        const rSub2NewRef = render({ tex: String.raw`\foo+1+2+3+4`, done: false, options: { macros: subB }, directOptions: true });
        assert.ok(flattenMathChildren(rSub2NewRef)[0] !== flattenMathChildren(rSub1SameRef)[0], `${mode}: nested non-plain new ref recreates session`);
        assert.equal(renderToStaticMarkup(rSub2NewRef), renderToStaticMarkup(parseToReact(String.raw`\foo+1+2+3+4`, { macros: subB, partial: true })));

        const m = new Map([['k', 1]]);
        const rMap1 = render({ tex: 'p+q', done: false, options: { extra: m }, directOptions: true });
        m.set('k', 2);
        const rMap2Same = render({ tex: 'p+q+r', done: false, options: { extra: m }, directOptions: true });
        assert.ok(flattenMathChildren(rMap2Same)[0] === flattenMathChildren(rMap1)[0], `${mode}: nested Map same ref reuses session (Promise B)`);
        const rMap3New = render({ tex: 'p+q+r+s', done: false, options: { extra: new Map([['k', 2]]) }, directOptions: true });
        assert.ok(flattenMathChildren(rMap3New)[0] !== flattenMathChildren(rMap2Same)[0], `${mode}: nested Map new ref recreates session`);

        // Cyclic plain object must not hang and recreates safely
        const cycPlain = { display: false };
        cycPlain.self = cycPlain;
        const rCyc1 = render({ tex: 'a+b', done: false, options: cycPlain, directOptions: true });
        assert.equal(renderToStaticMarkup(rCyc1), renderToStaticMarkup(parseToReact('a+b', { display: false, partial: true })));
        const rCyc2 = render({ tex: 'a+b+c', done: false, options: cycPlain, directOptions: true });
        assert.equal(renderToStaticMarkup(rCyc2), renderToStaticMarkup(parseToReact('a+b+c', { display: false, partial: true })));
        assert.ok(flattenMathChildren(rCyc2)[0] !== flattenMathChildren(rCyc1)[0], `${mode}: cyclic plain object recreates safely without hanging`);

        // Review 2 Bug 4: non-enumerable own property must not collide with enumerable own key
        const rEnum1 = render({ tex: 'u+v', done: false, options: { display: true }, directOptions: true });
        const nonEnumOpts = Object.defineProperty({ packages: ['base', 'ams'] }, 'display', { value: true, enumerable: false });
        const rEnum2 = render({ tex: 'u+v+w', done: false, options: nonEnumOpts, directOptions: true });
        assert.ok(flattenMathChildren(rEnum2)[0] !== flattenMathChildren(rEnum1)[0], `${mode}: non-enumerable own key collision recreates session`);
        assert.equal(renderToStaticMarkup(rEnum2), renderToStaticMarkup(parseToReact('u+v+w', { packages: ['base', 'ams'], partial: true })));

        const rNestedEnum1 = render({ tex: String.raw`\a+1`, done: false, options: { macros: { a: 'x' } }, directOptions: true });
        const nestedNonEnum = { macros: Object.defineProperty({ b: 'y' }, 'a', { value: 'x', enumerable: false }) };
        const rNestedEnum2 = render({ tex: String.raw`\a+1+2`, done: false, options: nestedNonEnum, directOptions: true });
        assert.ok(flattenMathChildren(rNestedEnum2)[0] !== flattenMathChildren(rNestedEnum1)[0], `${mode}: nested non-enumerable own key collision recreates session`);
        assert.equal(renderToStaticMarkup(rNestedEnum2), renderToStaticMarkup(parseToReact(String.raw`\a+1+2`, { macros: { b: 'y' }, partial: true })));

        // done: false -> true -> false on unclosed TeX switches between partial preview and merror
        const rInc1 = render({ tex: String.raw`\frac{1}{`, done: false, options: undefined, omitOptions: true });
        assert.doesNotMatch(renderToStaticMarkup(rInc1), /<merror/);
        const rInc2 = render({ tex: String.raw`\frac{1}{`, done: true, options: undefined });
        assert.match(renderToStaticMarkup(rInc2), /<merror/);
        assert.equal(renderToStaticMarkup(rInc2), renderToStaticMarkup(parseToReact(String.raw`\frac{1}{`)));
        const rInc3 = render({ tex: String.raw`\frac{1}{`, done: false, options: undefined });
        assert.doesNotMatch(renderToStaticMarkup(rInc3), /<merror/);
        assert.equal(renderToStaticMarkup(rInc3), renderToStaticMarkup(parseToReact(String.raw`\frac{1}{`, { partial: true })));
        const rInc4 = render({ tex: String.raw`\frac{1}{2}`, done: true, options: undefined });
        assert.equal(renderToStaticMarkup(rInc4), renderToStaticMarkup(parseToReact(String.raw`\frac{1}{2}`)));

        // options.partial: true respected even when done: true
        const rPartDone = render({ tex: String.raw`\frac{1}{`, done: true, options: { partial: true } });
        assert.equal(renderToStaticMarkup(rPartDone), renderToStaticMarkup(parseToReact(String.raw`\frac{1}{`, { partial: true })));
      });
    }

    // 4) Gap 2 repros 1 & 2 (texOptions / macros with undefined-valued own key throw matching parseToReact)
    //    AND Gap 4.5 (same-instance exception recovery exercising stateRef.current = null on BOTH throw paths!)
    for (const mode of ['component', 'hook']) {
      await withMiniDom(({ root, container }) => {
        let lastError = null;
        function CatchingHarness({ tex, done, options }) {
          lastError = null;
          try {
            return mode === 'component'
              ? StreamingMath({ tex, done, options })
              : useStreamingMath(tex, options ? { ...options, done } : { done });
          } catch (error) {
            lastError = error;
            return createElement('span', null, `${error.name}:${error.message}`);
          }
        }

        // Gap 2 repro 1: texOptions: {} -> texOptions: { bogus: undefined } must recreate and throw UnsupportedFeatureError
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'a+b', done: false, options: { texOptions: {} } })));
        assert.equal(lastError, null);
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'a+b+c', done: false, options: { texOptions: { bogus: undefined } } })));
        assert.ok(lastError instanceof UnsupportedFeatureError, `${mode}: Gap 2 texOptions {bogus: undefined} throws UnsupportedFeatureError`);
        assert.throws(() => parseToReact('a+b+c', { texOptions: { bogus: undefined }, partial: true }), UnsupportedFeatureError);

        // Gap 2 repro 2: macros: {} -> macros: { foo: undefined } must recreate and throw TypeError
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'a+b', done: false, options: { macros: {} } })));
        assert.equal(lastError, null);
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'a+b+c', done: false, options: { macros: { foo: undefined } } })));
        assert.ok(lastError instanceof TypeError, `${mode}: Gap 2 macros {foo: undefined} throws TypeError`);
        assert.throws(() => parseToReact('a+b+c', { macros: { foo: undefined }, partial: true }), TypeError);

        // Gap 4.5 Path A (append throw on existing session -> resets stateRef.current = null -> SAME instance recovers!)
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'x+', done: false, options: { throwOnError: true } })));
        assert.equal(lastError, null);
        assert.equal(container.children[0].textContent, 'x+');
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'x+}', done: false, options: { throwOnError: true } })));
        assert.ok(lastError instanceof ParseError, `${mode}: same-instance append throw caught`);
        // Next render on the EXACT SAME Fiber with `tex: 'x+y'` (same prefix `'x+'`) succeeds only because stateRef.current was cleared!
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'x+y', done: true, options: { throwOnError: true } })));
        assert.equal(lastError, null, `${mode}: same-instance recovery after append throw`);
        assert.equal(container.children[0].textContent, 'x+y');

        // Gap 4.5 Path B (recreate/initial throw -> resets stateRef.current = null -> SAME instance recovers!)
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'y+}', done: false, options: { throwOnError: true } })));
        assert.ok(lastError instanceof ParseError, `${mode}: same-instance recreate throw caught`);
        flushSync(() => root.render(createElement(CatchingHarness, { tex: 'y+z', done: true, options: { throwOnError: true } })));
        assert.equal(lastError, null, `${mode}: same-instance recovery after recreate throw`);
        assert.equal(container.children[0].textContent, 'y+z');
      });
    }

    // 5) StrictMode double-invocation must NOT double-append chunks.
    await withMiniDom(({ root, container }) => {
      flushSync(() => root.render(createElement(StrictMode, null, createElement(StreamingMath, { tex: 'a+b' }))));
      assert.equal(container.children[0].textContent, 'a+b');
      const domA = container.children[0].children[0];
      flushSync(() => root.render(createElement(StrictMode, null, createElement(StreamingMath, { tex: 'a+b+c' }))));
      assert.equal(container.children[0].textContent, 'a+b+c');
      assert.ok(container.children[0].children[0] === domA, 'StrictMode preserves DOM node on prefix append');
      flushSync(() => root.render(createElement(StrictMode, null, createElement(StreamingMath, { tex: 'a+b+c', done: true }))));
      assert.equal(container.children[0].textContent, 'a+b+c');
      assert.ok(container.children[0].children[0] === domA, 'StrictMode preserves DOM node on done');
    });
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(errors, [], 'zero React warnings across component and hook lifecycle tests');
});

test('options copying invokes getPrototypeOf identically in core and React (once per value)', async () => {
  const makeProtoProxy = (target) => {
    let count = 0;
    const proxy = new Proxy(target, {
      getPrototypeOf(t) {
        count++;
        return Reflect.getPrototypeOf(t);
      },
    });
    return { proxy, getCount: () => count };
  };

  // 1) Nested plain object Proxy: once per value across core, React stream parser, StreamingMath, and useStreamingMath
  {
    const c = makeProtoProxy({ a: 1 });
    const r = makeProtoProxy({ a: 1 });
    const comp = makeProtoProxy({ a: 1 });
    const hook = makeProtoProxy({ a: 1 });

    createStreamParser({ extra: c.proxy }).append('x+y');
    createReactStreamParser({ extra: r.proxy }).append('x+y');

    await withMiniDom(({ root }) => {
      flushSync(() => root.render(createElement(StreamingMath, { tex: 'x+y', options: { extra: comp.proxy } })));
    });
    await withMiniDom(({ root }) => {
      function HookBox({ tex, options }) {
        return useStreamingMath(tex, options);
      }
      flushSync(() => root.render(createElement(HookBox, { tex: 'x+y', options: { extra: hook.proxy } })));
    });

    assert.equal(c.getCount(), 1, 'core nested plain Proxy getPrototypeOf called once');
    assert.equal(r.getCount(), 1, 'React stream nested plain Proxy getPrototypeOf called once');
    assert.equal(comp.getCount(), 1, 'StreamingMath nested plain Proxy getPrototypeOf called once');
    assert.equal(hook.getCount(), 1, 'useStreamingMath nested plain Proxy getPrototypeOf called once');
    assert.equal(c.getCount(), r.getCount(), 'core and React nested plain Proxy counts match');
  }

  // 2) Top-level options Proxy: once across core, React stream parser, StreamingMath, and useStreamingMath
  {
    const c = makeProtoProxy({ display: true });
    const r = makeProtoProxy({ display: true });
    const comp = makeProtoProxy({ display: true });
    const hook = makeProtoProxy({ display: true, done: false });

    createStreamParser(c.proxy).append('x+y');
    createReactStreamParser(r.proxy).append('x+y');

    await withMiniDom(({ root }) => {
      flushSync(() => root.render(createElement(StreamingMath, { tex: 'x+y', options: comp.proxy })));
    });
    await withMiniDom(({ root }) => {
      function HookBox({ tex, options }) {
        return useStreamingMath(tex, options);
      }
      flushSync(() => root.render(createElement(HookBox, { tex: 'x+y', options: hook.proxy })));
    });

    assert.equal(c.getCount(), 1, 'core top-level Proxy getPrototypeOf called once');
    assert.equal(r.getCount(), 1, 'React stream top-level Proxy getPrototypeOf called once');
    assert.equal(comp.getCount(), 1, 'StreamingMath top-level Proxy getPrototypeOf called once');
    assert.equal(hook.getCount(), 1, 'useStreamingMath top-level Proxy getPrototypeOf called once');
    assert.equal(c.getCount(), r.getCount(), 'core and React top-level Proxy counts match');
  }

  // 3) Nested null-prototype plain Proxy & RegExp Proxy: once per value in both core and React
  {
    const nullObj = () => Object.assign(Object.create(null), { k: 1 });
    const cn = makeProtoProxy(nullObj());
    const rn = makeProtoProxy(nullObj());
    createStreamParser({ extra: cn.proxy }).append('x');
    createReactStreamParser({ extra: rn.proxy }).append('x');
    assert.equal(cn.getCount(), 1, 'core null-proto Proxy getPrototypeOf called once');
    assert.equal(rn.getCount(), 1, 'React null-proto Proxy getPrototypeOf called once');
    assert.equal(cn.getCount(), rn.getCount());

    let creCount = 0;
    let rreCount = 0;
    const cre = new Proxy(/\d+/g, {
      getPrototypeOf(t) {
        creCount++;
        return Reflect.getPrototypeOf(t);
      },
      get(t, prop) {
        const v = Reflect.get(t, prop, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const rre = new Proxy(/\d+/g, {
      getPrototypeOf(t) {
        rreCount++;
        return Reflect.getPrototypeOf(t);
      },
      get(t, prop) {
        const v = Reflect.get(t, prop, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    createStreamParser({ extra: cre }).append('x');
    createReactStreamParser({ extra: rre }).append('x');
    assert.equal(creCount, 1, 'core RegExp Proxy getPrototypeOf called once');
    assert.equal(rreCount, 1, 'React RegExp Proxy getPrototypeOf called once');
    assert.equal(creCount, rreCount);
  }

  // 4) Nested non-plain class instance Proxy: core and React invoke getPrototypeOf identically
  {
    class Box {
      constructor() {
        this.v = 1;
      }
    }
    const cb = makeProtoProxy(new Box());
    const rb = makeProtoProxy(new Box());
    createStreamParser({ extra: cb.proxy }).append('x');
    createReactStreamParser({ extra: rb.proxy }).append('x');
    assert.equal(cb.getCount(), rb.getCount(), 'core and React non-plain Proxy getPrototypeOf counts match');
  }
});

test('StreamingMath and useStreamingMath read impure own enumerable getters once per render with no snapshot divergence', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);

  try {
    // 0) Direct mounted <StreamingMath /> on initial mount (matches probe-lvert-and-edge.mjs §3)
    await withMiniDom(({ root, container }) => {
      let mountReads = 0;
      const mountImpure = {
        get display() {
          mountReads++;
          return mountReads === 1;
        },
      };
      flushSync(() => root.render(createElement(StreamingMath, { tex: 'x+y', done: false, options: mountImpure })));
      assert.equal(mountReads, 1, 'mounted <StreamingMath>: initial mount reads impure getter once');
      assert.equal(container.children[0].getAttribute('display'), 'block', 'mounted <StreamingMath>: render 1 displays block');
      flushSync(() => root.render(createElement(StreamingMath, { tex: 'x+y+z', done: false, options: { display: false } })));
      assert.equal(container.children[0].getAttribute('display'), null, 'mounted <StreamingMath>: render 2 switches to inline');
    });

    for (const mode of ['component', 'hook']) {
      await withMiniDom(({ root, container }) => {
        const captured = [];
        // Keep options outside React JSX props so React 19 dev-mode prop diffing
        // (`addObjectDiffToProperties`) does not add extra reads of the getter on updates.
        let currentOptions = undefined;
        let currentDone = false;
        function Harness({ tex, tick }) {
          void tick;
          const el =
            mode === 'component'
              ? StreamingMath({ tex, done: currentDone, options: currentOptions })
              : useStreamingMath(tex, currentOptions);
          captured.push(el);
          return el;
        }
        let tick = 0;
        const render = ({ tex, done = false, options }) => {
          currentDone = done;
          currentOptions = options;
          flushSync(() => root.render(createElement(Harness, { tex, tick: ++tick })));
          return captured[captured.length - 1];
        };

        // 1) Initial session creation with an impure getter (1st read = true, 2nd+ = false)
        let reads1 = 0;
        const impure1 = {
          get display() {
            reads1++;
            return reads1 === 1;
          },
        };
        const r1 = render({ tex: 'x+y', done: false, options: impure1 });
        assert.equal(reads1, 1, `${mode}: initial mount reads impure display getter exactly once`);
        assert.equal(container.children[0].getAttribute('display'), 'block', `${mode}: render 1 displays block`);
        assert.equal(
          renderToStaticMarkup(r1),
          renderToStaticMarkup(parseToReact('x+y', { display: true, partial: true })),
          `${mode}: render 1 matches display: true`,
        );

        // Render 2 passes { display: false }: snapshot MUST reflect display: true from read #1,
        // so session MUST be recreated and rendered display MUST switch to inline (null).
        const r2 = render({ tex: 'x+y+z', done: false, options: { display: false } });
        assert.equal(reads1, 1, `${mode}: render 2 does not re-read previous options object`);
        assert.equal(container.children[0].getAttribute('display'), null, `${mode}: render 2 switches to inline`);
        assert.ok(
          flattenMathChildren(r2)[0] !== flattenMathChildren(r1)[0],
          `${mode}: render 2 recreates session instead of reusing stale display: true session`,
        );
        assert.equal(
          renderToStaticMarkup(r2),
          renderToStaticMarkup(parseToReact('x+y+z', { display: false, partial: true })),
          `${mode}: render 2 matches display: false`,
        );

        // Render 3 passes { display: false } again: session IS reused.
        const r3 = render({ tex: 'x+y+z+w', done: false, options: { display: false } });
        assert.ok(
          flattenMathChildren(r3)[0] === flattenMathChildren(r2)[0],
          `${mode}: render 3 reuses display: false session`,
        );

        // 2) Option-change session recreation with an impure getter (1st read = true, 2nd+ = false)
        let reads2 = 0;
        const impure2 = {
          get display() {
            reads2++;
            return reads2 === 1;
          },
        };
        const r4 = render({ tex: 'x+y+z+w+u', done: false, options: impure2 });
        assert.equal(reads2, 1, `${mode}: option-change recreate reads impure getter exactly once`);
        assert.equal(container.children[0].getAttribute('display'), 'block', `${mode}: render 4 switches to block`);
        assert.ok(
          flattenMathChildren(r4)[0] !== flattenMathChildren(r3)[0],
          `${mode}: render 4 recreates session for display: true`,
        );

        // Render 5 with { display: true } MUST reuse the session created on render 4 (snapshot === true)
        const r5 = render({ tex: 'x+y+z+w+u+v', done: false, options: { display: true } });
        assert.ok(
          flattenMathChildren(r5)[0] === flattenMathChildren(r4)[0],
          `${mode}: render 5 reuses session whose snapshot matches display: true`,
        );
        assert.equal(container.children[0].getAttribute('display'), 'block');

        // Render 6 with { display: false } MUST recreate the session (display switches back to null)
        const r6 = render({ tex: 'x+y+z+w+u+v+t', done: false, options: { display: false } });
        assert.ok(
          flattenMathChildren(r6)[0] !== flattenMathChildren(r5)[0],
          `${mode}: render 6 recreates session when switching display back to false`,
        );
        assert.equal(container.children[0].getAttribute('display'), null);

        // 3) Hook-specific: impure own enumerable getters on BOTH `done` and `display` read once each
        if (mode === 'hook') {
          let doneReads = 0;
          let dispReads = 0;
          const impureHook = {
            get done() {
              doneReads++;
              return doneReads === 1;
            },
            get display() {
              dispReads++;
              return dispReads === 1;
            },
          };
          const rHook = render({ tex: String.raw`\frac{1}{`, options: impureHook });
          assert.equal(doneReads, 1, 'hook: impure done getter read once');
          assert.equal(dispReads, 1, 'hook: impure display getter read once');
          assert.equal(container.children[0].getAttribute('display'), 'block', 'hook: impure display=true applied');
          assert.match(renderToStaticMarkup(rHook), /<merror/, 'hook: impure done=true finalized stream');
        }
      });
    }
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(errors, [], 'zero React warnings during impure getter regression tests');
});
