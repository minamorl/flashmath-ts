import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {Fragment, isValidElement} from 'react';
import {renderToStaticMarkup, renderToString} from 'react-dom/server';
import {register} from 'tsx/esm/api';
import {measureStream} from '../bench/streaming/meter.mjs';
import {cases as nativeCases} from '../bench/native-render/cases.mjs';
import {parseMathML} from '../conformance/normalize.mjs';
import {reviveOptions} from '../conformance/options.mjs';
import {parseToMathMLAst as distParseToMathMLAst, toMathMLString as distToMathMLString} from '../dist/index.js';
import {mathMLAstToReact as distMathMLAstToReact, parseToReact as distParseToReact} from '../dist/react.js';

const tsx = register({namespace: 'streaming-projection-test'});
test.after(() => tsx.unregister());
const {createProjector, BRANCH_FACTOR} = await tsx.import('../src/stream-react.ts', import.meta.url);
const {mathMLForOutput, createOutputLowerer} = await tsx.import('../src/output.ts', import.meta.url);
const {parseToMathMLAst, UnsupportedFeatureError} = await tsx.import('../src/parser.ts', import.meta.url);
const {toMathMLString} = await tsx.import('../src/serialize.ts', import.meta.url);
const {mathMLAstToReact} = await tsx.import('../src/react.ts', import.meta.url);
const {markPackageNode} = await tsx.import('../src/package-mark.ts', import.meta.url);

const token = (kind, text, start, attributes = {}) => ({kind, text, start, attributes, children: []});
const group = (kind, children, start = 0, attributes = {}) => ({kind, text: '', start, attributes, children});

function freezeTree(root) {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    Object.freeze(n.attributes);
    Object.freeze(n.children);
    Object.freeze(n);
    for (const c of n.children) stack.push(c);
  }
  return root;
}

function comparable(xml) {
  const tree = parseMathML(xml);
  const stack = [tree];
  while (stack.length) {
    const n = stack.pop();
    n.attrs = n.attrs.filter(([key, value]) => key !== '{}href' || value !== '');
    for (const a of n.attrs) {
      if (/^\{\}font-(family|weight|style)$/.test(a[0])) a[0] = a[0].replace('font-', 'font');
      if (a[0] === '{}style') {
        a[1] = a[1]
          .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\([^)]*\)|\s*([:;])\s*/g, (all, sep) => sep ?? all)
          .replace(/;$/, '');
      }
    }
    n.attrs.sort((a, b) => a[0].localeCompare(b[0]));
    for (const c of n.children) if (typeof c !== 'string') stack.push(c);
  }
  return tree;
}

/** Collect leaf/direct MathML child elements under a container, flattening Fragment wrappers
 * while recording each element's Fragment-key ancestor path. */
function flattenMathChildren(container) {
  const out = [];
  function walk(node, path) {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, path);
    } else if (isValidElement(node)) {
      if (node.type === Fragment) walk(node.props.children, [...path, node.key]);
      else out.push({element: node, key: node.key, fragmentPath: path.join('/')});
    }
  }
  walk(container.props.children, []);
  return out;
}

test('position-based keys stay stable when appending siblings and remain unique for duplicate/non-monotonic starts', () => {
  const basicProj = createProjector();
  const shortReact = basicProj.project(parseToMathMLAst('a+b'));
  const longerReact = basicProj.project(parseToMathMLAst('a+b+c'));
  const shortKeys = shortReact.props.children.map(c => c.key);
  const longerKeys = longerReact.props.children.map(c => c.key);
  assert.deepEqual(shortKeys, ['0', '1', '2']);
  assert.deepEqual(longerKeys.slice(0, 3), shortKeys);
  assert.deepEqual(longerKeys, ['0', '1', '2', '3', '4']);

  // Duplicate starts (e.g. macro expansion or synthetic start=0) stay unique and stable on append.
  const projector = createProjector();
  const s0 = token('mi', 'x', 0);
  const s1 = token('mo', '+', 0);
  const s2 = token('mi', 'y', 0);
  const s3 = token('mo', '+', 0);
  const v1 = group('math', [s0, s1, s2], 0);
  const v2 = group('math', [s0, s1, s2, s3], 0);
  const e1 = flattenMathChildren(projector.project(v1));
  const e2 = flattenMathChildren(projector.project(v2));
  assert.deepEqual(e1.map(x => x.key), ['0', '0:1', '0:2']);
  assert.deepEqual(e2.map(x => x.key), ['0', '0:1', '0:2', '0:3']);
  for (let i = 0; i < 3; i++) assert.strictEqual(e2[i].element, e1[i].element);

  // Non-monotonic starts stay unique and preserve earlier keys on append.
  const n0 = token('mi', 'a', 0);
  const n1 = token('mi', 'b', 4);
  const n2 = token('mi', 'c', 2);
  const n3 = token('mi', 'd', 0);
  const n4 = token('mi', 'e', 5);
  const nm1 = flattenMathChildren(projector.project(group('math', [n0, n1, n2, n3], 0)));
  const nm2 = flattenMathChildren(projector.project(group('math', [n0, n1, n2, n3, n4], 0)));
  assert.deepEqual(nm1.map(x => x.key), ['0', '4', '2', '0:1']);
  assert.deepEqual(nm2.map(x => x.key), ['0', '4', '2', '0:1', '5']);
  for (let i = 0; i < 4; i++) assert.strictEqual(nm2[i].element, nm1[i].element);
});

test('unchanged subtrees return === React elements across persistent path-copied AST versions', () => {
  const projector = createProjector();
  const num = token('mi', 'a', 6);
  const d0 = token('mi', 'x', 9);
  const d1 = token('mo', '+', 10);
  const d2 = token('mi', 'y', 11);
  const plus = token('mo', '+', 13);
  const sqrtSub = group('msqrt', [token('mi', 'z', 20)], 14);

  const v1 = freezeTree(group('math', [group('mfrac', [num, group('mrow', [d0, d1, d2], 9)], 0), plus, sqrtSub], 0));
  const r1 = projector.project(v1);

  // Re-projecting the exact same root AST returns === root element.
  assert.strictEqual(projector.project(v1), r1);

  // Path-copy only math -> mfrac -> denominator mrow, appending + w.
  const d3 = token('mo', '+', 12);
  const d4 = token('mi', 'w', 13);
  const v2 = freezeTree(group('math', [group('mfrac', [num, group('mrow', [d0, d1, d2, d3, d4], 9)], 0), plus, sqrtSub], 0));
  const r2 = projector.project(v2);

  const top1 = flattenMathChildren(r1);
  const top2 = flattenMathChildren(r2);
  assert.notStrictEqual(r2, r1);
  assert.notStrictEqual(top2[0].element, top1[0].element); // mfrac changed
  assert.strictEqual(top2[1].element, top1[1].element);    // outer + reused ===
  assert.strictEqual(top2[2].element, top1[2].element);    // msqrt subtree reused ===

  const frac1 = flattenMathChildren(top1[0].element);
  const frac2 = flattenMathChildren(top2[0].element);
  assert.strictEqual(frac2[0].element, frac1[0].element);  // numerator a reused ===
  const den1 = flattenMathChildren(frac1[1].element);
  const den2 = flattenMathChildren(frac2[1].element);
  assert.equal(den2.length, 5);
  for (let i = 0; i < 3; i++) assert.strictEqual(den2[i].element, den1[i].element);

  assert.equal(renderToStaticMarkup(r2), renderToStaticMarkup(mathMLAstToReact(v2)));
  assert.equal(renderToStaticMarkup(r2), toMathMLString(v2));

  // mathjax mode preserves raw AST without lowering, reuses === elements, and validates options.
  const mjProjector = createProjector({output: 'mathjax'});
  const bold = token('mi', 'x', 0, {mathvariant: 'bold'});
  const mj1 = mjProjector.project(group('math', [bold], 0));
  const mj2 = mjProjector.project(group('math', [bold, token('mi', 'y', 2)], 0));
  assert.strictEqual(flattenMathChildren(mj2)[0].element, flattenMathChildren(mj1)[0].element);
  assert.match(renderToStaticMarkup(mj2), /mathvariant="bold">x<\/mi>/);
  assert.throws(() => createProjector({output: 'invalid'}), TypeError);
});

test('long sibling arrays split into keyed Fragments with flat DOM, zero remounts, and O(log N) newChildArraySlots', t => {
  assert.equal(BRANCH_FACTOR, 8);
  const total = 1025;
  const leaves = Array.from({length: total}, (_, i) => token(i % 2 === 0 ? 'mi' : 'mo', i % 2 === 0 ? 'x' : '+', i * 2));
  const chunks = Array.from({length: total}, () => 'x');
  const fixture = {id: 'synthetic-append', family: 'synthetic', size: 'long'};

  const engine = {
    id: 'stream-projector',
    create() {
      const projector = createProjector();
      const children = [];
      return {
        update() {
          children.push(leaves[children.length]);
          return {element: projector.project(group('math', children.slice(), 0))};
        },
      };
    },
  };

  const rows = [...measureStream(engine, fixture, chunks)];
  assert.equal(rows.length, total);

  // Sample exact per-update newChildArraySlots and newElements across 2 orders of magnitude.
  const at = n => rows[n - 1];
  const samples = [8, 9, 16, 17, 64, 72, 73, 256, 584, 585, 1024, 1025].map(n => ({
    n,
    newChildArraySlots: at(n).newChildArraySlots,
    newElements: at(n).newElements,
    reusedElements: at(n).reusedElements,
    newChildArrays: at(n).newChildArrays,
    reusedChildArrays: at(n).reusedChildArrays,
  }));
  t.diagnostic(JSON.stringify(samples));

  // Check exact logarithmic bounds (never proportional to sibling count).
  assert.ok(at(64).newChildArraySlots <= 24, `N=64 slots=${at(64).newChildArraySlots}`);
  assert.ok(at(256).newChildArraySlots <= 40, `N=256 slots=${at(256).newChildArraySlots}`);
  assert.ok(at(1024).newChildArraySlots <= 56, `N=1024 slots=${at(1024).newChildArraySlots}`);
  assert.ok(at(1025).newChildArraySlots <= 56, `N=1025 slots=${at(1025).newChildArraySlots}`);
  assert.ok(at(1024).newElements <= 6, `N=1024 newElements=${at(1024).newElements}`);
  assert.ok(at(1024).reusedElements >= 1023, `N=1024 reusedElements=${at(1024).reusedElements}`);

  // Also test 4096 -> 4097 single append via meter to confirm scaling across 64x growth (64 -> 4096).
  const bigLeaves = Array.from({length: 4097}, (_, i) => token(i % 2 === 0 ? 'mi' : 'mo', i % 2 === 0 ? 'x' : '+', i * 2));
  const bigEngine = {
    id: 'stream-projector-4097',
    create() {
      const projector = createProjector();
      let step = 0;
      return {
        update() {
          step++;
          const slice = step === 1 ? bigLeaves.slice(0, 4096) : bigLeaves.slice(0, 4097);
          return {element: projector.project(group('math', slice, 0))};
        },
      };
    },
  };
  const bigRows = [...measureStream(bigEngine, fixture, ['init', 'append'])];
  const step4097 = bigRows[1];
  t.diagnostic(JSON.stringify({n: 4097, ...step4097}));
  assert.ok(step4097.newChildArraySlots <= 56, `N=4097 slots=${step4097.newChildArraySlots}`);
  assert.ok(step4097.newElements <= 6, `N=4097 newElements=${step4097.newElements}`);
  assert.ok(step4097.reusedElements >= 4096, `N=4097 reusedElements=${step4097.reusedElements}`);
  assert.ok(step4097.newChildArraySlots / at(64).newChildArraySlots < 3);

  // Verify zero remounts (exact same element ===, key, and Fragment ancestor path across ALL level boundaries)
  // AND flat DOM / SSR equivalence with zero React warnings!
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const projector = createProjector();
    let prevFlat = [];
    for (const n of [1, 8, 9, 16, 17, 72, 73, 200, 584, 585, 700]) {
      const ast = group('math', leaves.slice(0, n), 0);
      const projected = projector.project(ast);
      const flat = flattenMathChildren(projected);
      assert.equal(flat.length, n);
      for (let i = 0; i < prevFlat.length; i++) {
        assert.strictEqual(flat[i].element, prevFlat[i].element, `element identity at n=${n} i=${i}`);
        assert.equal(flat[i].key, prevFlat[i].key, `key stability at n=${n} i=${i}`);
        assert.equal(flat[i].fragmentPath, prevFlat[i].fragmentPath, `Fragment path stability (zero remounts) at n=${n} i=${i}`);
      }
      prevFlat = flat;
      // Flat DOM check: SSR markup must be identical to unsplit mathMLAstToReact (no extra mrow or wrapper elements).
      const flatHtml = renderToStaticMarkup(mathMLAstToReact(ast));
      assert.equal(renderToStaticMarkup(projected), flatHtml, `flat SSR static markup at n=${n}`);
      assert.equal(renderToString(projected), renderToString(mathMLAstToReact(ast)), `flat SSR hydrate markup at n=${n}`);
    }

    // Mid-array single edit and shrinking preserve all untouched chunks and remain O(log N).
    const editEngine = {
      id: 'stream-edit-shrink',
      create() {
        const projector = createProjector();
        const edited = leaves.slice(0, 200);
        edited[100] = token('mi', 'y', 200);
        let step = 0;
        return {
          update() {
            step++;
            if (step === 1) return {element: projector.project(group('math', leaves.slice(0, 200), 0))};
            if (step === 2) return {element: projector.project(group('math', edited, 0))};
            return {element: projector.project(group('math', edited.slice(0, 150), 0))};
          },
        };
      },
    };
    const editRows = [...measureStream(editEngine, fixture, ['base', 'edit', 'shrink'])];
    assert.ok(editRows[1].newChildArraySlots <= 40, `mid-edit slots=${editRows[1].newChildArraySlots}`);
    assert.ok(editRows[2].newChildArraySlots <= 40, `shrink slots=${editRows[2].newChildArraySlots}`);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(errors, []);
});

test('lookahead invalidation: OP + negative mspace, chunk-boundary OP + negative mspace, and prescript 4-sibling collapse', () => {
  const projector = createProjector();

  // 1) OP followed by negative mspace (e.g. \sin\negmedspace): invalidates OP on arrival, reuses once stable, invalidates on removal.
  const sinOp = token('mo', 'sin', 0, {'data-mjx-texclass': 'OP'});
  const negSpace = token('mspace', '', 4, {width: '-0.222em'});
  const argX = token('mi', 'x', 16);

  const v1 = freezeTree(group('math', [sinOp], 0));
  const v2 = freezeTree(group('math', [sinOp, negSpace], 0));
  const v3 = freezeTree(group('math', [sinOp, negSpace, argX], 0));
  const v4 = freezeTree(group('math', [sinOp, argX], 0));

  const p1 = projector.project(v1);
  const p2 = projector.project(v2);
  const p3 = projector.project(v3);
  const p4 = projector.project(v4);

  assert.equal(renderToStaticMarkup(p1), toMathMLString(mathMLForOutput(v1)));
  assert.equal(renderToStaticMarkup(p2), toMathMLString(mathMLForOutput(v2)));
  assert.equal(renderToStaticMarkup(p3), toMathMLString(mathMLForOutput(v3)));
  assert.equal(renderToStaticMarkup(p4), toMathMLString(mathMLForOutput(v4)));

  assert.doesNotMatch(renderToStaticMarkup(p1), /rspace="0\.1667em"/);
  assert.match(renderToStaticMarkup(p2), /rspace="0\.1667em"/);
  assert.match(renderToStaticMarkup(p2), /margin-inline-start:-0\.222em/);
  assert.doesNotMatch(renderToStaticMarkup(p4), /rspace="0\.1667em"/);

  const c1 = flattenMathChildren(p1);
  const c2 = flattenMathChildren(p2);
  const c3 = flattenMathChildren(p3);
  const c4 = flattenMathChildren(p4);
  assert.notStrictEqual(c2[0].element, c1[0].element); // invalidated when negSpace arrived
  assert.strictEqual(c3[0].element, c2[0].element);    // reused === once negSpace stays
  assert.strictEqual(c3[1].element, c2[1].element);    // negSpace reused ===
  assert.notStrictEqual(c4[0].element, c3[0].element); // invalidated when negSpace removed

  // 2) Cross-chunk-boundary lookahead: OP at index 7 (end of level-0) and index 15 (end of chunk f:1:8),
  //    followed by negSpace arriving at index 8 and index 16!
  const boundaryProj = createProjector();
  const prefix7 = Array.from({length: 7}, (_, i) => token('mi', 'a', i * 2));
  const op7 = token('mo', 'det', 14, {'data-mjx-texclass': 'OP'});
  const neg8 = token('mspace', '', 18, {width: '-0.167em'});
  const mid6 = Array.from({length: 6}, (_, i) => token('mi', 'b', 20 + i * 2));
  const op15 = token('mo', 'sin', 32, {'data-mjx-texclass': 'OP'});
  const neg16 = token('mspace', '', 36, {width: '-0.167em'});

  const ns = {xmlns: 'http://www.w3.org/1998/Math/MathML'};
  const b1 = group('math', [...prefix7, op7], 0, ns);
  const b2 = group('math', [...prefix7, op7, neg8], 0, ns);
  const b3 = group('math', [...prefix7, op7, neg8, ...mid6, op15], 0, ns);
  const b4 = group('math', [...prefix7, op7, neg8, ...mid6, op15, neg16], 0, ns);

  const bp1 = boundaryProj.project(b1);
  const bp2 = boundaryProj.project(b2);
  const bp3 = boundaryProj.project(b3);
  const bp4 = boundaryProj.project(b4);

  for (const [bp, ast] of [[bp1, b1], [bp2, b2], [bp3, b3], [bp4, b4]]) {
    assert.deepEqual(comparable(renderToStaticMarkup(bp)), comparable(toMathMLString(mathMLForOutput(ast))));
  }
  const bf1 = flattenMathChildren(bp1);
  const bf2 = flattenMathChildren(bp2);
  const bf3 = flattenMathChildren(bp3);
  const bf4 = flattenMathChildren(bp4);
  for (let i = 0; i < 7; i++) assert.strictEqual(bf2[i].element, bf1[i].element);
  assert.notStrictEqual(bf2[7].element, bf1[7].element);
  assert.equal(bf2[7].element.props.rspace, '0.1667em');
  for (let i = 0; i < 15; i++) assert.strictEqual(bf4[i].element, bf3[i].element);
  assert.notStrictEqual(bf4[15].element, bf3[15].element);
  assert.equal(bf4[15].element.props.rspace, '0.1667em');

  // 3) prescript 4-sibling lookahead collapse (indices i..i+3 -> mmultiscripts).
  const preProj = createProjector();
  const lead = token('mi', 'k', 0);
  const prescriptNode = markPackageNode(
    group('msubsup', [
      token('mi', '', 2),
      group('mpadded', [group('mphantom', [token('mn', '90', 3)], 3)], 3),
      group('mpadded', [group('mphantom', [token('mn', '227', 6)], 6)], 6),
    ], 2),
    'prescript',
  );
  const pad1 = token('mspace', '', 10);
  const pad2 = token('mspace', '', 11);
  const base = token('mi', 'Th', 12);
  const tail = token('mo', '+', 14);

  const pr1 = freezeTree(group('math', [lead, prescriptNode, pad1, pad2], 0));
  const pr2 = freezeTree(group('math', [lead, prescriptNode, pad1, pad2, base], 0));
  const pr3 = freezeTree(group('math', [lead, prescriptNode, pad1, pad2, base, tail], 0));

  const pe1 = preProj.project(pr1);
  const pe2 = preProj.project(pr2);
  const pe3 = preProj.project(pr3);

  assert.equal(renderToStaticMarkup(pe1), toMathMLString(mathMLForOutput(pr1)));
  assert.equal(renderToStaticMarkup(pe2), toMathMLString(mathMLForOutput(pr2)));
  assert.equal(renderToStaticMarkup(pe3), toMathMLString(mathMLForOutput(pr3)));
  assert.doesNotMatch(renderToStaticMarkup(pe1), /<mmultiscripts/);
  assert.match(renderToStaticMarkup(pe2), /<mmultiscripts/);

  const pc1 = flattenMathChildren(pe1);
  const pc2 = flattenMathChildren(pe2);
  const pc3 = flattenMathChildren(pe3);
  assert.strictEqual(pc2[0].element, pc1[0].element); // lead stays ===
  assert.strictEqual(pc3[0].element, pc2[0].element); // lead stays ===
  assert.strictEqual(pc3[1].element, pc2[1].element); // collapsed mmultiscripts stays ===

  // 4) Real parser-emitted AST slices (package marks intact) for \det\!\left(x\right) and \ce{^{227}_{90}Th+}.
  const detFull = freezeTree(parseToMathMLAst(String.raw`\det\!\left(x\right)`, {output: 'mathjax'}));
  assert.ok(detFull.children.length >= 3);
  const detProj = createProjector();
  const det1 = detProj.project(group('math', detFull.children.slice(0, 1), 0, detFull.attributes));
  const det2 = detProj.project(group('math', detFull.children.slice(0, 2), 0, detFull.attributes));
  const det3 = detProj.project(detFull);
  assert.doesNotMatch(renderToStaticMarkup(det1), /rspace="0\.1667em"/);
  assert.match(renderToStaticMarkup(det2), /rspace="0\.1667em"/);
  assert.deepEqual(comparable(renderToStaticMarkup(det3)), comparable(toMathMLString(mathMLForOutput(detFull))));
  assert.notStrictEqual(flattenMathChildren(det2)[0].element, flattenMathChildren(det1)[0].element);
  assert.strictEqual(flattenMathChildren(det3)[0].element, flattenMathChildren(det2)[0].element);

  const chemFull = freezeTree(parseToMathMLAst(String.raw`\ce{^{227}_{90}Th+}`, {packages: ['base', 'mhchem'], output: 'mathjax'}));
  const chemRow = chemFull.children[0];
  assert.ok(chemRow.children.length >= 4);
  const chemProj = createProjector();
  const chem1 = chemProj.project(group('math', [group(chemRow.kind, chemRow.children.slice(0, 3), chemRow.start, chemRow.attributes)], 0, chemFull.attributes));
  const chem2 = chemProj.project(chemFull);
  assert.doesNotMatch(renderToStaticMarkup(chem1), /<mmultiscripts/);
  assert.match(renderToStaticMarkup(chem2), /<mmultiscripts/);
  assert.deepEqual(comparable(renderToStaticMarkup(chem2)), comparable(toMathMLString(mathMLForOutput(chemFull))));
});

test('globalFound transition, inherited mathvariant changes, hasLabels root style, arrow rewrite, and mtable isolation', () => {
  // 1) globalFound: false -> true invalidates italic single-char mi while keeping plain passthrough tokens ===.
  const gfProj = createProjector();
  const plainA = token('mi', 'a', 0);
  const italicAlpha = token('mi', 'α', 2, {mathvariant: 'italic'});
  const plainPlus = token('mo', '+', 4);
  const boldC = token('mi', 'c', 6, {mathvariant: 'bold'});

  const g1 = freezeTree(group('math', [plainA, italicAlpha, plainPlus], 0));
  const g2 = freezeTree(group('math', [plainA, italicAlpha, plainPlus, boldC], 0));

  const ge1 = gfProj.project(g1);
  const ge2 = gfProj.project(g2);
  assert.equal(renderToStaticMarkup(ge1), toMathMLString(mathMLForOutput(g1)));
  assert.equal(renderToStaticMarkup(ge2), toMathMLString(mathMLForOutput(g2)));

  const gc1 = flattenMathChildren(ge1);
  const gc2 = flattenMathChildren(ge2);
  assert.strictEqual(gc2[0].element, gc1[0].element);    // plainA stays === across found false -> true!
  assert.notStrictEqual(gc2[1].element, gc1[1].element); // italicAlpha invalidated -> Unicode italic alpha
  assert.strictEqual(gc2[2].element, gc1[2].element);    // plainPlus stays ===

  // 2) Inherited mathvariant: wrapping an unchanged mrow inside <mstyle mathvariant="bold"> invalidates it,
  //    then appending a sibling inside the same mstyle reuses the bold mrow ===.
  const varProj = createProjector();
  const sharedRow = freezeTree(group('mrow', [token('mi', 'x', 10)], 10));
  const vr1 = varProj.project(group('math', [sharedRow], 0));
  const vr2 = varProj.project(group('math', [group('mstyle', [sharedRow], 0, {mathvariant: 'bold'})], 0));
  const vr3 = varProj.project(group('math', [group('mstyle', [sharedRow, token('mi', 'y', 12)], 0, {mathvariant: 'bold'})], 0));

  assert.match(renderToStaticMarkup(vr1), /<mi>x<\/mi>/);
  assert.match(renderToStaticMarkup(vr2), /<mi mathvariant="normal">𝐱<\/mi>/);
  assert.match(renderToStaticMarkup(vr3), /<mrow><mi mathvariant="normal">𝐱<\/mi><\/mrow><mi mathvariant="normal">𝐲<\/mi>/);
  assert.strictEqual(
    flattenMathChildren(flattenMathChildren(vr3)[0].element)[0].element,
    flattenMathChildren(flattenMathChildren(vr2)[0].element)[0].element,
  );

  // 3) hasLabels bubbling to <math display="block"> + tagSide option + mtable inner-cell reuse without mutating frozen AST.
  const tblProj = createProjector({tagSide: 'left'});
  const outsideX = token('mi', 'x', 0);
  const cellExpr = token('mi', 'a', 10);
  const row1 = group('mlabeledtr', [group('mtd', [token('mtext', '(1)', 5)], 5), group('mtd', [cellExpr], 10)], 5);
  const row2 = group('mtr', [group('mtd', [token('mi', 'b', 20)], 20)], 20);

  const ns = {xmlns: 'http://www.w3.org/1998/Math/MathML'};
  const t1 = freezeTree(group('math', [outsideX], 0, {...ns, display: 'block'}));
  const t2 = freezeTree(group('math', [outsideX, group('mtable', [row1], 4)], 0, {...ns, display: 'block'}));
  const t3 = freezeTree(group('math', [outsideX, group('mtable', [row1, row2], 4)], 0, {...ns, display: 'block'}));

  const te1 = tblProj.project(t1);
  const te2 = tblProj.project(t2);
  const te3 = tblProj.project(t3);
  assert.deepEqual(comparable(renderToStaticMarkup(te1)), comparable(toMathMLString(mathMLForOutput(t1, {tagSide: 'left'}))));
  assert.deepEqual(comparable(renderToStaticMarkup(te2)), comparable(toMathMLString(mathMLForOutput(t2, {tagSide: 'left'}))));
  assert.deepEqual(comparable(renderToStaticMarkup(te3)), comparable(toMathMLString(mathMLForOutput(t3, {tagSide: 'left'}))));
  assert.doesNotMatch(renderToStaticMarkup(te1), /width:100%/);
  assert.match(renderToStaticMarkup(te2), /width:100%/);
  assert.match(renderToStaticMarkup(te2), /data-flashmath-label="left"/);
  assert.strictEqual(flattenMathChildren(te2)[0].element, flattenMathChildren(te1)[0].element);
  assert.strictEqual(flattenMathChildren(te3)[0].element, flattenMathChildren(te2)[0].element);
  // Inner cell expression `a` inside row1 stays === even when mtable gains row2!
  const findMi = (el, text) => {
    const stack = [el];
    while (stack.length) {
      const cur = stack.pop();
      if (Array.isArray(cur)) { for (const c of cur) stack.push(c); continue; }
      if (!isValidElement(cur)) continue;
      if (cur.type === 'mi' && cur.props.children === text) return cur;
      if (cur.props.children !== undefined) stack.push(cur.props.children);
    }
    return null;
  };
  assert.strictEqual(findMi(te3, 'a'), findMi(te2, 'a'));

  // 4) mover arrow rewrite: long arrow ⟶ becomes nativeHorizontalArrow when arrowLabel arrives.
  const arrowProj = createProjector();
  const longArrow = markPackageNode(token('mo', '⟶', 0, {minsize: '1.5em'}), 'glyph');
  const labelNode = markPackageNode(
    group('mpadded', [token('mi', 'f', 5), token('mspace', '', 6, {depth: '.2em'})], 5, {
      width: '+0.833em', lspace: '0.278em', voffset: '-.2em', height: '-.2em',
    }),
    'arrow-label',
  );
  const a1 = freezeTree(group('math', [group('mover', [longArrow, token('mi', 'f', 5)], 0)], 0, ns));
  const a2 = freezeTree(group('math', [group('mover', [longArrow, labelNode], 0)], 0, ns));
  const ae1 = arrowProj.project(a1);
  const ae2 = arrowProj.project(a2);
  assert.deepEqual(comparable(renderToStaticMarkup(ae1)), comparable(toMathMLString(mathMLForOutput(a1))));
  assert.deepEqual(comparable(renderToStaticMarkup(ae2)), comparable(toMathMLString(mathMLForOutput(a2))));
  assert.match(renderToStaticMarkup(ae2), /data-flashmath-arrow="true"/);
});

test('shared DAG nodes, deep nesting (5000 levels), and exact reuse without stack overflow', () => {
  const projector = createProjector();
  const shared = token('mi', 'x', 0);
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const dag1 = projector.project(group('math', [shared, shared], 0));
    const dag2 = projector.project(group('math', [shared, shared, token('mi', 'y', 2)], 0));
    renderToStaticMarkup(dag1);
    renderToStaticMarkup(dag2);
    const dc1 = flattenMathChildren(dag1);
    const dc2 = flattenMathChildren(dag2);
    assert.deepEqual(dc1.map(c => c.key), ['0', '0:1']);
    assert.strictEqual(dc2[0].element, dc1[0].element);
    assert.strictEqual(dc2[1].element, dc1[1].element);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(errors, []);

  // 5000-deep nesting uses explicit stacks in both lowering and projection.
  let deep = token('mi', 'x', 5000, {mathvariant: 'bold'});
  for (let i = 4999; i >= 0; i--) deep = group('mrow', [deep], i);
  const deep1 = group('math', [deep], 0);
  const deep2 = group('math', [deep, token('mi', 'y', 5001)], 0);
  const deepProj = createProjector();
  const dp1 = deepProj.project(deep1);
  const dp2 = deepProj.project(deep2);
  assert.strictEqual(flattenMathChildren(dp2)[0].element, flattenMathChildren(dp1)[0].element);
  // Walk projected React tree iteratively to confirm exact 5000 nesting depth + lowered bold x leaf.
  let cur = flattenMathChildren(dp2)[0].element;
  let depth = 0;
  while (cur.type === 'mrow') {
    depth++;
    cur = cur.props.children[0];
  }
  assert.equal(depth, 5000);
  assert.equal(cur.type, 'mi');
  assert.equal(cur.props.children, '𝐱');
  assert.equal(cur.props.mathvariant, 'normal');
  assert.equal(flattenMathChildren(dp2)[1].element.props.children, 'y');

  // Verify SSR parity at 200 nesting depth (within React 19 dev SSR's recursive stack budget;
  // above ~480 nested array children in dev mode React SSR hits its internal stack-overflow trampoline).
  let mid = token('mi', 'x', 200, {mathvariant: 'bold'});
  for (let i = 199; i >= 0; i--) mid = group('mrow', [mid], i);
  const midAst = group('math', [mid, token('mi', 'y', 201)], 0);
  const midEl = createProjector().project(midAst);
  const refEl = mathMLAstToReact(midAst);
  assert.equal(renderToStaticMarkup(midEl), renderToStaticMarkup(refEl));
  assert.equal(renderToStaticMarkup(midEl), toMathMLString(mathMLForOutput(midAst)));
});

test('projector matches mathMLAstToReact & toMathMLString on all 222 native cases and all 2635 conformance fixtures', t => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    // 1) All 195 native-render cases (raw MathJax AST + already-lowered AST + idempotent === repeat).
    for (const c of nativeCases) {
      const rawAst = freezeTree(parseToMathMLAst(c.tex, {...c.options, output: 'mathjax'}));
      const lowerer = createOutputLowerer(c.options);
      const lowered = lowerer.lower(rawAst);
      assert.deepEqual(lowered, mathMLForOutput(rawAst, c.options), `${c.id}: incremental lowerer parity`);
      assert.strictEqual(lowerer.lower(rawAst), lowered, `${c.id}: lowerer repeat identity`);

      const projector = createProjector(c.options);
      const el = projector.project(rawAst);
      assert.strictEqual(projector.project(rawAst), el, `${c.id}: projector repeat identity`);
      const xml = toMathMLString(mathMLForOutput(rawAst, c.options));
      assert.deepEqual(comparable(renderToStaticMarkup(el)), comparable(xml), `${c.id}: raw AST SSR parity`);

      // Already-lowered AST also projects cleanly to identical SSR.
      const loweredProj = createProjector(c.options);
      assert.deepEqual(comparable(renderToStaticMarkup(loweredProj.project(lowered))), comparable(xml), `${c.id}: lowered AST SSR parity`);
    }

    // 2) All 2,635 executable conformance fixtures.
    const fixture = JSON.parse(fs.readFileSync(new URL('../conformance/fixtures/mathjax-4.1.3.json', import.meta.url)));
    let checked = 0;
    for (const record of fixture.records.filter(r => r.input && !r.unsupported)) {
      const {tex, ...input} = record.input;
      const options = reviveOptions(input);
      let rawAst;
      try {
        rawAst = parseToMathMLAst(tex, {...options, output: 'mathjax'});
      } catch (error) {
        if (error instanceof UnsupportedFeatureError) continue;
        throw error;
      }
      const projector = createProjector(options);
      const projected = projector.project(rawAst);
      const expected = distParseToReact(tex, options);
      assert.deepEqual(
        comparable(renderToStaticMarkup(projected)),
        comparable(renderToStaticMarkup(expected)),
        `${record.id}: projector vs dist parseToReact`,
      );
      assert.deepEqual(
        comparable(renderToStaticMarkup(expected)),
        comparable(distToMathMLString(distParseToMathMLAst(tex, options))),
        `${record.id}: default parseToReact vs toMathMLString`,
      );
      checked++;
    }
    assert.equal(checked, 2635);
    t.diagnostic(JSON.stringify({nativeCases: nativeCases.length, conformanceFixtures: checked}));
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(errors, [], 'Zero React warnings across all native and conformance fixtures');
});

test('container memo invalidation on eviction and 3x shared DAG nodes in memoized containers', () => {
  const projector = createProjector();
  const n0 = token('mi', 'x', 0);
  const n1 = token('mo', '+', 2);
  const tail = [token('mo', '<', 4), token('mi', 't', 5), token('mi', 'e', 6), token('mi', 'x', 7)];
  // 1) Create a memoized container (>4 children), evict it completely, recreate via small container (<=4),
  //    then grow past threshold (>4) reusing n0 and n1: n1 must keep its === element from the immediately preceding step.
  projector.project(group('math', [n0, n1, ...tail], 0));
  projector.project(group('math', [group('merror', [token('mtext', 'err', 0)], 0)], 0));
  const rSmall = projector.project(group('math', [n0, n1, token('mtext', 'ok', 4)], 0));
  const rGrow = projector.project(group('math', [n0, n1, token('mtext', 'ok', 4), token('mo', '+', 67), token('mi', 'y', 69)], 0));
  const flatSmall = flattenMathChildren(rSmall);
  const flatGrow = flattenMathChildren(rGrow);
  assert.ok(flatGrow[0].element === flatSmall[0].element, 'n0 keeps === across threshold crossing');
  assert.ok(flatGrow[1].element === flatSmall[1].element, 'n1 keeps === across threshold crossing after prior eviction');

  // 2) Same leaf node repeated 3 times inside a memoized container (>4 children).
  const dagProj = createProjector();
  const shared = token('mi', 'x', 0);
  const a = token('mo', '+', 2);
  const b = token('mi', 'y', 4);
  const c = token('mi', 'z', 6);
  const d1 = flattenMathChildren(dagProj.project(group('math', [shared, shared, shared, a, b], 0)));
  const d2 = flattenMathChildren(dagProj.project(group('math', [shared, shared, shared, a, b, c], 0)));
  assert.deepEqual(d1.map(x => x.key), ['0', '0:1', '0:2', '2', '4']);
  assert.deepEqual(d2.map(x => x.key), ['0', '0:1', '0:2', '2', '4', '6']);
  for (let i = 0; i < 5; i++) assert.ok(d2[i].element === d1[i].element, `3x DAG index ${i} stays ===`);
});

test('regression Bug 1: pure tree crossing 2048 cache sweep preserves Promise A when old kids[8] becomes new kids[0]', () => {
  const proj = createProjector();
  const z = Array.from({length: 8}, (_, i) => token('mi', 'z', i * 2));
  const a0 = token('mi', 'a', 16);
  const b = Array.from({length: 4}, (_, i) => token('mi', 'b', 20 + i * 2));

  // Step 0: len 9 -> anchor kids[0]=z[0], branch anchor kids[8]=a0.
  proj.project(group('math', [...z, a0], 0));
  // Step 1: len 5 -> anchor kids[0]=a0 (same node that was kids[8] in Step 0).
  proj.project(group('math', [a0, ...b], 0));

  let prevEl = proj.project(group('math', [a0, ...b, token('mn', '0', 100)], 0));
  // Run past multiple 2048 cache sweeps (1500 steps * 2 fresh nodes/step = 3000+ nodes).
  for (let k = 1; k <= 1500; k++) {
    const curEl = proj.project(group('math', [a0, ...b, token('mn', String(k), 100)], 0));
    const prevKids = flattenMathChildren(prevEl);
    const curKids = flattenMathChildren(curEl);
    for (let i = 0; i < 5; i++) {
      assert.ok(curKids[i].element === prevKids[i].element, `Bug 1 step=${k} child[${i}] broke ===`);
      assert.equal(curKids[i].key, prevKids[i].key, `Bug 1 step=${k} child[${i}] key drift`);
    }
    prevEl = curEl;
  }
});

test('regression Bug 2: same-pass DAG sharing kids[0] or kids[8] preserves all live children across eviction', () => {
  // 2a: math([A, B]) -> math([A1, B]) where A and B share kids[0] and A has >2048 children.
  {
    const proj = createProjector();
    const x0 = token('mi', 'x', 0);
    const aRest = Array.from({length: 2050}, (_, i) => token('mi', 'a', 2 + i * 2));
    const bRest = Array.from({length: 4}, (_, i) => token('mi', 'b', 5000 + i * 2));
    const A = group('mrow', [x0, ...aRest], 0);
    const B = group('mrow', [x0, ...bRest], 0);

    const r0 = proj.project(group('math', [A, B], 0));
    const A1 = group('mrow', [x0, ...aRest, token('mi', 'z', 9000)], 0);
    const r1 = proj.project(group('math', [A1, B], 0));

    const top0 = flattenMathChildren(r0);
    const top1 = flattenMathChildren(r1);
    assert.ok(top1[1].element === top0[1].element, '2a unchanged sibling B stays ===');
    const aKids0 = flattenMathChildren(top0[0].element);
    const aKids1 = flattenMathChildren(top1[0].element);
    for (let i = 0; i < aKids0.length; i++) {
      assert.ok(aKids1[i].element === aKids0[i].element, `2a A child[${i}] broke ===`);
      assert.equal(aKids1[i].key, aKids0[i].key, `2a A child[${i}] key drift`);
    }
  }

  // 2b: math([A, B]) -> math([B1, A]) -> math([B1, A1]) where B1 precedes unchanged A and shares kids[0].
  {
    const proj = createProjector();
    const x0 = token('mi', 'x', 0);
    const aRest = Array.from({length: 2050}, (_, i) => token('mi', 'a', 2 + i * 2));
    const bRest = Array.from({length: 4}, (_, i) => token('mi', 'b', 5000 + i * 2));
    const A = group('mrow', [x0, ...aRest], 0);
    const B = group('mrow', [x0, ...bRest], 0);
    const B1 = group('mrow', [x0, ...bRest, token('mi', 'q', 6000)], 0);
    const A1 = group('mrow', [x0, ...aRest, token('mi', 'z', 9000)], 0);

    const r0 = proj.project(group('math', [A, B], 0));
    const r1 = proj.project(group('math', [B1, A], 0));
    const r2 = proj.project(group('math', [B1, A1], 0));

    const top0 = flattenMathChildren(r0);
    const top1 = flattenMathChildren(r1);
    const top2 = flattenMathChildren(r2);
    assert.ok(top1[1].element === top0[0].element, '2b unchanged A moved after B1 stays ===');
    assert.ok(top2[0].element === top1[0].element, '2b unchanged B1 stays ===');
    const aKids1 = flattenMathChildren(top1[1].element);
    const aKids2 = flattenMathChildren(top2[1].element);
    for (let i = 0; i < aKids1.length; i++) {
      assert.ok(aKids2[i].element === aKids1[i].element, `2b A child[${i}] broke === after B1 mutated`);
      assert.equal(aKids2[i].key, aKids1[i].key, `2b A child[${i}] key drift`);
    }
  }

  // 2c: same-pass sharing of kids[8] (branch anchor).
  {
    const proj = createProjector();
    const shared8 = token('mi', 's', 16);
    const aPre = Array.from({length: 8}, (_, i) => token('mi', 'a', i * 2));
    const bPre = Array.from({length: 8}, (_, i) => token('mi', 'b', 100 + i * 2));
    const aTail = Array.from({length: 10}, (_, i) => token('mi', 't', 20 + i * 2));
    const A = group('mrow', [...aPre, shared8, ...aTail], 0);
    const B = group('mrow', [...bPre, shared8, token('mi', 'u', 200)], 0);
    const r0 = proj.project(group('math', [A, B], 0));
    const A1 = group('mrow', [...aPre, shared8, ...aTail, token('mi', 'z', 500)], 0);
    const r1 = proj.project(group('math', [A1, B], 0));
    const aKids0 = flattenMathChildren(flattenMathChildren(r0)[0].element);
    const aKids1 = flattenMathChildren(flattenMathChildren(r1)[0].element);
    for (let i = 0; i < aKids0.length; i++) {
      assert.ok(aKids1[i].element === aKids0[i].element, `2c A child[${i}] broke ===`);
    }
  }
});

test('regression Bug 3: subtreeNeedsLowering does not skip lowering when prefix changes before firstNeedsIdx', () => {
  const lowerer = createOutputLowerer();
  const proj = createProjector();
  const c0 = token('mi', 'a', 0);
  const c1 = token('mi', 'b', 2);
  const c2Bold = token('mi', 'c', 4, {mathvariant: 'bold'});
  const c2Plain = token('mi', 'c', 4);
  const c3 = token('mi', 'd', 6);
  const c4 = token('mi', 'e', 8);
  const b1Bold = token('mi', 'x', 2, {mathvariant: 'bold'});

  const r0 = group('math', [c0, c1, c2Bold, c3, c4], 0);
  const r1 = group('math', [c0, b1Bold, c2Bold, c3, c4], 0);
  const r2 = group('math', [c0, b1Bold, c2Plain, c3, c4], 0);

  for (const r of [r0, r1, r2]) {
    const gotLower = lowerer.lower(r);
    const wantLower = mathMLForOutput(r);
    assert.equal(toMathMLString(gotLower, {output: 'mathjax'}), toMathMLString(wantLower, {output: 'mathjax'}), 'Bug 3 root lowerer parity');
    assert.equal(renderToStaticMarkup(proj.project(r)), renderToStaticMarkup(createProjector().project(r)), 'Bug 3 root SSR parity');
  }

  // Also test nested container (>4 children) inside math so the inner stack loop path is covered.
  const nLowerer = createOutputLowerer();
  const nProj = createProjector();
  const n0 = group('math', [group('mrow', [c0, c1, c2Bold, c3, c4], 0)], 0);
  const n1 = group('math', [group('mrow', [c0, b1Bold, c2Bold, c3, c4], 0)], 0);
  const n2 = group('math', [group('mrow', [c0, b1Bold, c2Plain, c3, c4], 0)], 0);
  for (const r of [n0, n1, n2]) {
    assert.equal(toMathMLString(nLowerer.lower(r), {output: 'mathjax'}), toMathMLString(mathMLForOutput(r), {output: 'mathjax'}), 'Bug 3 nested lowerer parity');
    assert.equal(renderToStaticMarkup(nProj.project(r)), renderToStaticMarkup(createProjector().project(r)), 'Bug 3 nested SSR parity');
  }
});

test('regression Bug 4: lowerPrefixMemo handles child-rewriting containers (menclose >4 children, mtable, overline)', () => {
  const lowerer = createOutputLowerer();
  const proj = createProjector();
  const kids5 = [token('mi', 'a', 0), token('mo', '+', 1), token('mi', 'b', 2), token('mo', '+', 3), token('mi', 'c', 4)];
  const kids6 = [...kids5, token('mo', '+', 5)];
  const e0 = group('math', [group('menclose', kids5, 0, {notation: 'box'})], 0);
  const e1 = group('math', [group('menclose', kids6, 0, {notation: 'box'})], 0);
  const e2 = group('math', [group('menclose', [...kids6, token('mi', 'd', 6)], 0, {notation: 'updiagonalstrike'})], 0);

  for (const e of [e0, e1, e2]) {
    const gotLower = lowerer.lower(e);
    const wantLower = mathMLForOutput(e);
    assert.equal(toMathMLString(gotLower, {output: 'mathjax'}), toMathMLString(wantLower, {output: 'mathjax'}), 'Bug 4 menclose lowerer parity');
    assert.equal(renderToStaticMarkup(proj.project(e)), renderToStaticMarkup(createProjector().project(e)), 'Bug 4 menclose SSR parity');
  }

  // Also test mtable (>4 rows with mlabeledtr) growing incrementally.
  const tLowerer = createOutputLowerer({tagSide: 'right'});
  const tProj = createProjector({tagSide: 'right'});
  const makeRow = (i, labeled = false) => group(
    labeled ? 'mlabeledtr' : 'mtr',
    labeled
      ? [group('mtd', [token('mtext', `(${i})`, i * 4)], i * 4), group('mtd', [token('mi', 'x', i * 4 + 1)], i * 4 + 1)]
      : [group('mtd', [token('mi', 'x', i * 4)], i * 4)],
    i * 4,
  );
  const rows5 = [makeRow(0), makeRow(1), makeRow(2, true), makeRow(3), makeRow(4)];
  const rows6 = [...rows5, makeRow(5)];
  for (const rows of [rows5, rows6]) {
    const mt = group('math', [group('mtable', rows, 0)], 0, {display: 'block'});
    assert.equal(toMathMLString(tLowerer.lower(mt), {output: 'mathjax'}), toMathMLString(mathMLForOutput(mt, {tagSide: 'right'}), {output: 'mathjax'}), 'Bug 4 mtable lowerer parity');
    assert.equal(renderToStaticMarkup(tProj.project(mt)), renderToStaticMarkup(createProjector({tagSide: 'right'}).project(mt)), 'Bug 4 mtable SSR parity');
  }
});

test('regression extra: dead-vs-live resurrected key collision and post-collision primary promotion preserve Promise A', () => {
  // 1) Dead-vs-live collision: x is removed in step 1 (still in reactCache), c0 takes key '0' in step 1,
  //    then step 2 has [x, c0] -> live c0 MUST keep its === element and key '0' while resurrected x shifts.
  for (const padLen of [0, 5]) {
    const proj = createProjector();
    const x = token('mi', 'x', 0);
    const c0 = token('mi', 'c', 0);
    const pad = Array.from({length: padLen}, (_, i) => token('mn', String(i + 1), 10 + i));
    proj.project(group('math', [x, ...pad], 0));
    const r1 = proj.project(group('math', [c0, ...pad], 0));
    const r2 = proj.project(group('math', [x, c0, ...pad], 0));
    const k1 = flattenMathChildren(r1);
    const k2 = flattenMathChildren(r2);
    assert.ok(k2[1].element === k1[0].element, `padLen=${padLen}: live c0 must keep === over resurrected dead x`);
    assert.equal(k2[1].key, k1[0].key, `padLen=${padLen}: live c0 must keep key '${k1[0].key}'`);
    assert.notEqual(k2[0].key, k2[1].key, `padLen=${padLen}: sibling keys must be unique`);
  }

  // 2) Post-collision primary promotion: nA and nB both had key '5' in separate parents -> merged [nA, nB]
  //    forces nB onto '5:1' -> next step [nB] alone MUST keep nB's '5:1' === element from the previous step.
  {
    const proj = createProjector();
    const nA = token('mi', 'a', 5);
    const nB = token('mi', 'b', 5);
    proj.project(group('math', [group('mrow', [nA], 0), group('mrow', [nB], 1)], 0));
    const r2 = proj.project(group('math', [nA, nB], 0));
    const r3 = proj.project(group('math', [nB], 0));
    const k2 = flattenMathChildren(r2);
    const k3 = flattenMathChildren(r3);
    assert.ok(k3[0].element === k2[1].element, 'post-collision single [nB] must keep === element from [nA, nB]');
    assert.equal(k3[0].key, k2[1].key, 'post-collision single [nB] must keep key from [nA, nB]');
  }
});

test('regression Bug 5A/5B/5C: staleGen ContainerProjectMemo must not return dead MultiKeyCache element for live node X', () => {
  const setupBug5 = () => {
    const proj = createProjector();
    const X = token('mi', 'x', 0);
    const a0 = token('mi', 'a', 0);
    const a1 = token('mi', 'b', 1);
    const a2 = token('mi', 'c', 2);
    const a3 = token('mi', 'd', 3);
    // Step 0: X and a0 each claim '0' in separate parents.
    proj.project(group('math', [group('mrow', [X], 0), group('mrow', [a0, a1, a2, a3], 1)], 0));
    // Step 1: mrow([a0..a3, X]) creates memo with X -> '0:1' (MultiKeyCache) while sibling mrow([X]) keeps X -> '0' live.
    proj.project(group('math', [group('mrow', [a0, a1, a2, a3, X], 0), group('mrow', [X], 1)], 0));
    // Step 2: mrow disappears; X stays live ONLY on existing key '0' (no multiKeyEpoch change!).
    const r2 = proj.project(group('math', [group('mrow', [X], 0)], 0));
    const elX2 = flattenMathChildren(flattenMathChildren(r2)[0].element)[0].element;
    assert.equal(elX2.key, '0');
    return {proj, X, a0, a1, a2, a3, elX2};
  };

  // 5A: staleGen prefix reuse + fresh tail
  {
    const {proj, X, a0, a1, a2, a3, elX2} = setupBug5();
    const freshY = token('mn', '9', 99);
    const r3 = proj.project(group('math', [group('mrow', [a0, a1, a2, a3, X, freshY], 0)], 0));
    const kids3 = flattenMathChildren(flattenMathChildren(r3)[0].element);
    assert.ok(kids3[4].element === elX2, 'Bug 5A: X must stay === to Step 2');
    assert.equal(kids3[4].key, '0', 'Bug 5A: X must keep key "0"');
    assert.equal(new Set(kids3.map(k => k.key)).size, kids3.length, 'Bug 5A: unique sibling keys');
  }

  // 5B: staleGen exact same 5 children in new container (p === dirtyHi === len)
  {
    const {proj, X, a0, a1, a2, a3, elX2} = setupBug5();
    const r3 = proj.project(group('math', [group('mrow', [a0, a1, a2, a3, X], 0)], 0));
    const kids3 = flattenMathChildren(flattenMathChildren(r3)[0].element);
    assert.ok(kids3[4].element === elX2, 'Bug 5B: X must stay === to Step 2');
    assert.equal(kids3[4].key, '0', 'Bug 5B: X must keep key "0"');
    assert.equal(new Set(kids3.map(k => k.key)).size, kids3.length, 'Bug 5B: unique sibling keys');
  }

  // 5C: staleGen suffix retention (prevLen === len, dirtyHi < len, X in retained suffix)
  {
    const {proj, X, a0, a2, a3, elX2} = setupBug5();
    const freshMid = token('mn', '7', 77);
    const r3 = proj.project(group('math', [group('mrow', [a0, freshMid, a2, a3, X], 0)], 0));
    const kids3 = flattenMathChildren(flattenMathChildren(r3)[0].element);
    assert.ok(kids3[4].element === elX2, 'Bug 5C: X in retained suffix must stay === to Step 2');
    assert.equal(kids3[4].key, '0', 'Bug 5C: X in retained suffix must keep key "0"');
    assert.equal(new Set(kids3.map(k => k.key)).size, kids3.length, 'Bug 5C: unique sibling keys');
  }

  // Dead cached container returning intact while descendant X switched to another existing MultiKeyCache variant
  {
    const proj = createProjector();
    const X = token('mi', 'x', 0);
    const Y = token('mi', 'y', 0);
    const C = group('mrow', [Y, X], 0);
    proj.project(group('math', [group('mrow', [X], 0), group('mrow', [Y], 1)], 0));
    proj.project(group('math', [C, group('mrow', [X], 0)], 0));
    const r2 = proj.project(group('math', [group('mrow', [X], 0)], 0));
    const elX2 = flattenMathChildren(flattenMathChildren(r2)[0].element)[0].element;
    assert.equal(elX2.key, '0');
    const r3 = proj.project(group('math', [C], 0));
    const kids3 = flattenMathChildren(flattenMathChildren(r3)[0].element);
    assert.ok(kids3[1].element === elX2, 'dead cached container C must preserve live descendant X ===');
    assert.equal(kids3[1].key, '0', 'dead cached container C must keep live descendant X key "0"');
    assert.equal(new Set(kids3.map(k => k.key)).size, kids3.length, 'dead cached container C: unique sibling keys');
  }
});

test('regression narrowed exception: maximum bipartite matching preserves all live nodes whenever a conflict-free assignment exists', () => {
  // 1) Small container (len <= 4): A live with {'0', '0:1'}, B live with {'0'} -> [A, B] preserves BOTH ===!
  {
    const proj = createProjector();
    const A = token('mi', 'a', 0);
    const B = token('mi', 'b', 0);
    const r0 = proj.project(group('math', [group('mrow', [A, A], 0), group('mrow', [B], 1)], 0));
    const m0 = flattenMathChildren(r0);
    const aEls0 = flattenMathChildren(m0[0].element);
    const bEl0 = flattenMathChildren(m0[1].element)[0].element;
    assert.equal(aEls0[0].key, '0');
    assert.equal(aEls0[1].key, '0:1');
    assert.equal(bEl0.key, '0');

    const r1 = proj.project(group('math', [group('mrow', [A, B], 0)], 0));
    const kids1 = flattenMathChildren(flattenMathChildren(r1)[0].element);
    assert.ok(kids1[0].element === aEls0[1].element, '[A, B] small: A must switch to its live "0:1" === element');
    assert.equal(kids1[0].key, '0:1');
    assert.ok(kids1[1].element === bEl0, '[A, B] small: B must keep its live "0" === element');
    assert.equal(kids1[1].key, '0');
  }

  // 2) Memoized container (len > 4): A in retained prefix [0..4), B appended at [5] -> ALL 6 preserved ===!
  {
    const proj = createProjector();
    const A = token('mi', 'a', 0);
    const B = token('mi', 'b', 0);
    const pad = Array.from({length: 4}, (_, i) => token('mn', String(i + 1), 10 + i));
    const r0 = proj.project(group('math', [
      group('mrow', [A, ...pad], 0),
      group('mrow', [A, A], 0),
      group('mrow', [B], 1),
    ], 0));
    const m0 = flattenMathChildren(r0);
    const pKids0 = flattenMathChildren(m0[0].element);
    const aDup0 = flattenMathChildren(m0[1].element);
    const bEl0 = flattenMathChildren(m0[2].element)[0].element;
    assert.equal(pKids0[0].key, '0');
    assert.equal(aDup0[1].key, '0:1');
    assert.equal(bEl0.key, '0');

    const r1 = proj.project(group('math', [group('mrow', [A, ...pad, B], 0)], 0));
    const kids1 = flattenMathChildren(flattenMathChildren(r1)[0].element);
    assert.ok(kids1[0].element === aDup0[1].element, '[A, ...pad, B] memoized: A must switch to live "0:1" === element');
    assert.equal(kids1[0].key, '0:1');
    for (let i = 0; i < 4; i++) {
      assert.ok(kids1[i + 1].element === pKids0[i + 1].element, `[A, ...pad, B] memoized: pad[${i}] must stay ===`);
    }
    assert.ok(kids1[5].element === bEl0, '[A, ...pad, B] memoized: B must keep live "0" === element');
    assert.equal(kids1[5].key, '0');
  }

  // 3) 3-hop augmenting chain: A:{0, 0:1}, B:{0:1, 0:2}, C:{0} -> [A, B, C] preserves ALL 3 ===!
  {
    const proj = createProjector();
    const A = token('mi', 'a', 0);
    const B = token('mi', 'b', 0);
    const C = token('mi', 'c', 0);
    const x0 = token('mn', '0', 0);
    // Give A keys {'0', '0:1'}, B keys {'0:1', '0:2'}, C key {'0'} all live in Step 0.
    const r0 = proj.project(group('math', [
      group('mrow', [A, A], 0),
      group('mrow', [x0, B, B], 1),
      group('mrow', [C], 2),
    ], 0));
    const m0 = flattenMathChildren(r0);
    const aEls0 = flattenMathChildren(m0[0].element);
    const bEls0 = flattenMathChildren(m0[1].element);
    const cEl0 = flattenMathChildren(m0[2].element)[0].element;
    assert.equal(aEls0[1].key, '0:1');
    assert.equal(bEls0[1].key, '0:1');
    assert.equal(bEls0[2].key, '0:2');
    assert.equal(cEl0.key, '0');

    const r1 = proj.project(group('math', [group('mrow', [A, B, C], 0)], 0));
    const kids1 = flattenMathChildren(flattenMathChildren(r1)[0].element);
    assert.ok(kids1[0].element === aEls0[1].element, '3-hop chain: A -> 0:1 ===');
    assert.ok(kids1[1].element === bEls0[2].element, '3-hop chain: B -> 0:2 ===');
    assert.ok(kids1[2].element === cEl0, '3-hop chain: C -> 0 ===');
    assert.deepEqual(kids1.map(k => k.key), ['0:1', '0:2', '0']);
  }
});
