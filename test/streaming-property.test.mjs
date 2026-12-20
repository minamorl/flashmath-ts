import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {Fragment, isValidElement} from 'react';
import {jsx, jsxs} from 'react/jsx-runtime';
import {renderToStaticMarkup} from 'react-dom/server';
import {register} from 'tsx/esm/api';

const tsx = register({namespace: 'streaming-property-test'});
test.after(() => tsx.unregister());

const projectorSpecifier = process.env.FLASHMATH_PROJECTOR_MODULE
  ? pathToFileURL(path.resolve(process.env.FLASHMATH_PROJECTOR_MODULE)).href
  : '../src/stream-react.ts';
const {createProjector} = await tsx.import(projectorSpecifier, import.meta.url);
const {createOutputLowerer, mathMLForOutput} = await tsx.import('../src/output.ts', import.meta.url);
const {markPackageNode, packageMark} = await tsx.import('../src/package-mark.ts', import.meta.url);
const {toMathMLString} = await tsx.import('../src/serialize.ts', import.meta.url);
const {mathMLAstToReact} = await tsx.import('../src/react.ts', import.meta.url);

const tok = (kind, text, start, attributes = {}) => ({kind, text, start, attributes, children: []});
const grp = (kind, children, start = 0, attributes = {}) => ({kind, text: '', start, attributes, children});

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function flattenMathChildren(container) {
  const out = [];
  const stack = [container.props?.children];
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

/** Verify every direct element/Fragment children array has unique non-null keys. */
function findDuplicateKey(rootEl) {
  const stack = [rootEl];
  while (stack.length) {
    const cur = stack.pop();
    if (!isValidElement(cur)) continue;
    const rawKids = cur.props?.children;
    if (rawKids !== undefined) {
      const arr = Array.isArray(rawKids) ? rawKids : [rawKids];
      const seen = new Set();
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i];
        if (!isValidElement(item)) continue;
        if (item.key == null) return `missing key on <${String(item.type)}> inside <${String(cur.type)}>`;
        if (seen.has(item.key)) return `duplicate key "${item.key}" inside <${String(cur.type)}>`;
        seen.add(item.key);
        stack.push(item);
      }
    }
    if (cur.type !== Fragment) {
      const flat = flattenMathChildren(cur);
      const seenFlat = new Set();
      for (let i = 0; i < flat.length; i++) {
        const k = flat[i].key;
        if (k == null) return `missing flat key on <${String(flat[i].type)}> inside <${String(cur.type)}>`;
        if (seenFlat.has(k)) return `duplicate flat key "${k}" inside <${String(cur.type)}>`;
        seenFlat.add(k);
      }
    }
  }
  return null;
}

/** Collect every AST node -> array of { el, key, parentEl, parentId } aligned along non-#text children.
 * When a DAG shares the same (ast, el) pair across multiple parents, record the occurrence in each
 * parent (so each parent verifies `el`) while expanding `el`'s children only once, preventing
 * k-fold child double-counting in `verifyPromiseA`. */
function collectAstOccurrences(astRoot, elRoot) {
  const map = new Map();
  const expanded = new Map();
  let nextParentId = 1;
  const stack = [[astRoot, elRoot, null, 0]];
  while (stack.length) {
    const [ast, el, parentEl, parentId] = stack.pop();
    if (ast.kind !== el.type) {
      return {map, shapeError: `kind mismatch: ast=${ast.kind} vs el=${String(el.type)}`};
    }
    let arr = map.get(ast);
    if (!arr) { arr = []; map.set(ast, arr); }
    arr.push({el, key: el.key, parentEl, parentId});
    const prevExpanded = expanded.get(el);
    if (prevExpanded === ast || (prevExpanded instanceof Set && prevExpanded.has(ast))) {
      continue;
    }
    if (prevExpanded === undefined) {
      expanded.set(el, ast);
    } else if (prevExpanded instanceof Set) {
      prevExpanded.add(ast);
    } else {
      expanded.set(el, new Set([prevExpanded, ast]));
    }
    const nonTextKids = [];
    for (let i = 0; i < ast.children.length; i++) {
      if (ast.children[i].kind !== '#text') nonTextKids.push(ast.children[i]);
    }
    const elKids = flattenMathChildren(el);
    if (nonTextKids.length !== elKids.length) {
      return {map, shapeError: `child count mismatch on <${ast.kind}>: ast=${nonTextKids.length} vs el=${elKids.length}`};
    }
    const childParentId = nextParentId++;
    for (let i = nonTextKids.length - 1; i >= 0; i--) {
      stack.push([nonTextKids[i], elKids[i], el, childParentId]);
    }
  }
  return {map, shapeError: null};
}

/** Compute exact maximum bipartite matching cardinality between `adj.length` left vertices
 * and right vertices in `[0, numRight)` using iterative BFS augmenting paths. */
function maxBipartiteMatching(adj, numRight) {
  const numLeft = adj.length;
  if (numLeft === 0 || numRight === 0) return 0;
  const matchL = new Int32Array(numLeft).fill(-1);
  const matchR = new Int32Array(numRight).fill(-1);
  const visited = new Int32Array(numRight);
  const parentR = new Int32Array(numRight);
  const queue = new Int32Array(numLeft);
  let visitTag = 0;
  let matched = 0;

  for (let u0 = 0; u0 < numLeft; u0++) {
    const edges0 = adj[u0];
    let direct = false;
    for (let e = 0; e < edges0.length; e++) {
      const k = edges0[e];
      if (matchR[k] === -1) {
        matchR[k] = u0;
        matchL[u0] = k;
        matched++;
        direct = true;
        break;
      }
    }
    if (direct) continue;

    visitTag++;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = u0;
    let foundK = -1;
    while (qHead < qTail && foundK === -1) {
      const u = queue[qHead++];
      const edges = adj[u];
      for (let e = 0; e < edges.length; e++) {
        const k = edges[e];
        if (visited[k] === visitTag) continue;
        visited[k] = visitTag;
        parentR[k] = u;
        const nextU = matchR[k];
        if (nextU === -1) {
          foundK = k;
          break;
        }
        queue[qTail++] = nextU;
      }
    }
    if (foundK !== -1) {
      let curK = foundK;
      while (curK !== -1) {
        const prevU = parentR[curK];
        const prevK = matchL[prevU];
        matchR[curK] = prevU;
        matchL[prevU] = curK;
        curK = prevK;
      }
      matched++;
    }
  }
  return matched;
}

/**
 * Check Promise A between prevMap and curMap (whole tree, supporting DAG multiplicities)
 * under the exact narrowed exception:
 *
 * Within each parent `P`, consider all Step-(t-1)-live child occurrences and the set of
 * Step-(t-1) keys each node held. Compute the exact maximum-cardinality bipartite matching
 * `maxMatch` assigning each live occurrence to a distinct Step-(t-1) key.
 * - Every matched occurrence MUST keep a `===` ReactElement (and identical `.key`) from Step t-1,
 *   so `actualMatch` MUST equal `maxMatch` (ZERO slack beyond `liveOccs - maxMatch`).
 * - When `allowCrossParentKeyCollision` is false, `maxMatch` must ALSO equal the per-node
 *   multiplicity bound (no cross-parent key collisions between distinct nodes).
 */
function verifyPromiseA(prevMap, curMap, {allowCrossParentKeyCollision = false} = {}) {
  let checked = 0;
  let collisionsAllowed = 0;

  // Pre-build per-node Step-(t-1) element sets and distinct key lists.
  const prevInfo = new Map();
  for (const [node, prevOccs] of prevMap) {
    const els = new Set();
    const keys = new Set();
    for (const po of prevOccs) {
      els.add(po.el);
      keys.add(po.key);
    }
    prevInfo.set(node, {els, keys: Array.from(keys)});
  }

  // Group every Step-(t-1)-live occurrence in curMap by its unique expanded parentId (0 = root).
  const byParent = new Map();
  for (const [node, curOccs] of curMap) {
    const info = prevInfo.get(node);
    if (!info) continue;
    for (const co of curOccs) {
      let group = byParent.get(co.parentId);
      if (!group) {
        group = {parentEl: co.parentEl, liveOccs: []};
        byParent.set(co.parentId, group);
      }
      group.liveOccs.push({node, co, info});
    }
  }

  for (const [parentId, {parentEl, liveOccs}] of byParent) {
    if (parentId === 0) {
      for (const {node, co, info} of liveOccs) {
        if (!info.els.has(co.el)) {
          return {
            ok: false,
            checked,
            collisionsAllowed,
            reason: `Promise A root violation on <${node.kind}> text=${JSON.stringify(node.text)} start=${node.start}: prevKeys=[${info.keys}] curKey=${co.key}`,
          };
        }
        checked++;
      }
      continue;
    }

    const keyToId = new Map();
    let numKeys = 0;
    const adj = new Array(liveOccs.length);
    let actualMatch = 0;
    const matchedKeysInP = new Set();
    const unmatchedDetails = [];
    const nodeCountsInP = new Map();

    for (let i = 0; i < liveOccs.length; i++) {
      const {node, co, info} = liveOccs[i];
      nodeCountsInP.set(node, (nodeCountsInP.get(node) ?? 0) + 1);
      const keyIds = new Array(info.keys.length);
      for (let j = 0; j < info.keys.length; j++) {
        const k = info.keys[j];
        let id = keyToId.get(k);
        if (id === undefined) { id = numKeys++; keyToId.set(k, id); }
        keyIds[j] = id;
      }
      adj[i] = keyIds;
      if (info.els.has(co.el) && !matchedKeysInP.has(co.key)) {
        matchedKeysInP.add(co.key);
        actualMatch++;
        checked++;
      } else {
        unmatchedDetails.push(`<${node.kind} text=${JSON.stringify(node.text)} start=${node.start} prevKeys=[${info.keys}] curKey=${co.key}>`);
      }
    }

    const maxMatch = maxBipartiteMatching(adj, numKeys);
    let sameNodeBound = 0;
    for (const [node, cnt] of nodeCountsInP) {
      sameNodeBound += Math.min(cnt, prevInfo.get(node).keys.length);
    }

    if (!allowCrossParentKeyCollision && maxMatch < sameNodeBound) {
      return {
        ok: false,
        checked,
        collisionsAllowed,
        reason: `Unexpected cross-parent key collision in strict mode inside <${String(parentEl.type)}>: maxMatch=${maxMatch} < sameNodeBound=${sameNodeBound}`,
      };
    }

    if (actualMatch < maxMatch) {
      const sibs = flattenMathChildren(parentEl).map(e => `${String(e.type)}:${e.key}`);
      return {
        ok: false,
        checked,
        collisionsAllowed,
        reason: `Promise A violation inside <${String(parentEl.type)}>: actualMatch=${actualMatch} < maxMatch=${maxMatch} (liveOccs=${liveOccs.length}) unmatched=[${unmatchedDetails.join(', ')}] parentSibs=[${sibs.join(',')}]`,
      };
    }
    collisionsAllowed += sameNodeBound - maxMatch;
  }

  return {ok: true, checked, collisionsAllowed, reason: null};
}

function isOpBeforeNegSpaceCheck(node, next) {
  return (
    node.kind === 'mo'
    && node.attributes['data-mjx-texclass'] === 'OP'
    && next !== undefined
    && next.kind === 'mspace'
    && Boolean(next.attributes.width?.startsWith('-'))
  );
}

/** Collect `(rawNode, loweringContext) -> loweredNode` across non-restructuring subtrees
 * to verify `createOutputLowerer` preserves `===` lowered references for unchanged inputs. */
function collectLoweredByRawContext(rawRoot, loweredRoot, options = {}) {
  const mode = options.output === undefined ? 'native' : options.output;
  const map = new Map();
  if (mode === 'mathjax') {
    map.set(rawRoot, new Map([['mathjax', loweredRoot]]));
    return map;
  }
  const restructuringKinds = new Set(['menclose', 'mtable']);
  const restructuringChildMarks = new Set(['prescript', 'arrow-label', 'xarrow-label', 'cd-label']);
  const stack = [[rawRoot, loweredRoot, '', false]];
  while (stack.length) {
    const [raw, low, inheritedVariant, opNeg] = stack.pop();
    const effVariant = raw.attributes['data-mjx-variant'] ?? raw.attributes.mathvariant ?? inheritedVariant;
    const ctxKey = `${opNeg ? '1' : '0'}:${effVariant}`;
    let byCtx = map.get(raw);
    if (!byCtx) { byCtx = new Map(); map.set(raw, byCtx); }
    byCtx.set(ctxKey, low);

    const rKids = raw.children;
    const lKids = low.children;
    if (
      rKids.length === 0
      || rKids.length !== lKids.length
      || raw.kind !== low.kind
      || restructuringKinds.has(raw.kind)
      || packageMark(raw) !== undefined
      || raw.attributes.semantics !== undefined
    ) {
      continue;
    }
    let hasRestructuringChildMark = false;
    for (let i = 0; i < rKids.length; i++) {
      if (restructuringChildMarks.has(packageMark(rKids[i]))) { hasRestructuringChildMark = true; break; }
    }
    if (hasRestructuringChildMark) continue;
    for (let i = rKids.length - 1; i >= 0; i--) {
      const childOpNeg = isOpBeforeNegSpaceCheck(rKids[i], rKids[i + 1]);
      stack.push([rKids[i], lKids[i], effVariant, childOpNeg]);
    }
  }
  return map;
}

function verifyLowererIdentity(prevRawMap, curRawMap) {
  let checked = 0;
  for (const [rawNode, curByCtx] of curRawMap) {
    const prevByCtx = prevRawMap.get(rawNode);
    if (!prevByCtx) continue;
    for (const [ctxKey, curLow] of curByCtx) {
      const prevLow = prevByCtx.get(ctxKey);
      if (prevLow === undefined) continue;
      if (curLow !== prevLow) {
        return {
          ok: false,
          checked,
          reason: `Lowerer identity violation on <${rawNode.kind}> text=${JSON.stringify(rawNode.text)} start=${rawNode.start} ctx=${ctxKey}: returned new lowered node object instead of === cached reference`,
        };
      }
      checked++;
    }
  }
  return {ok: true, checked, reason: null};
}

/** Run a sequence of ASTs through lowerer + projector and verify ALL universal invariants at every step. */
function runSequenceOracle({
  sequence,
  options = {},
  lowerer = createOutputLowerer(options),
  projector = createProjector(options),
  allowCrossParentKeyCollision = false,
  checkLowerer = true,
  checkLowererIdentity = true,
  checkSsrParity = true,
  checkPromiseA = true,
}) {
  let prevLoweredMap = null;
  let prevRawLowerMap = null;
  let totalChecked = 0;
  let totalLowererChecked = 0;
  let totalCollisionsAllowed = 0;
  for (let step = 0; step < sequence.length; step++) {
    const ast = sequence[step];
    let lowered = ast;
    if (checkLowerer) {
      lowered = lowerer.lower(ast);
      const expectedLowered = mathMLForOutput(ast, options);
      // Pass {output: 'mathjax'} so toMathMLString serializes verbatim without re-lowering!
      const gotXml = toMathMLString(lowered, {output: 'mathjax'});
      const wantXml = toMathMLString(expectedLowered, {output: 'mathjax'});
      if (gotXml !== wantXml) {
        return {
          ok: false,
          step,
          kind: 'lowerer-parity',
          reason: `step ${step}: lowerer XML mismatch\n  got:  ${gotXml.slice(0, 220)}\n  want: ${wantXml.slice(0, 220)}`,
        };
      }
      if (checkLowererIdentity) {
        const curRawLowerMap = collectLoweredByRawContext(ast, lowered, options);
        if (prevRawLowerMap !== null) {
          const lRes = verifyLowererIdentity(prevRawLowerMap, curRawLowerMap);
          totalLowererChecked += lRes.checked;
          if (!lRes.ok) {
            return {ok: false, step, kind: 'lowerer-identity', reason: `step ${step}: ${lRes.reason}`};
          }
        }
        prevRawLowerMap = curRawLowerMap;
      }
    }
    const el = projector.project(ast);
    const dup = findDuplicateKey(el);
    if (dup !== null) {
      return {ok: false, step, kind: 'duplicate-key', reason: `step ${step}: ${dup}`};
    }
    if (checkSsrParity) {
      const gotHtml = renderToStaticMarkup(el);
      const wantHtml = renderToStaticMarkup(createProjector(options).project(ast));
      if (gotHtml !== wantHtml) {
        return {
          ok: false,
          step,
          kind: 'ssr-parity',
          reason: `step ${step}: SSR mismatch\n  got:  ${gotHtml.slice(0, 220)}\n  want: ${wantHtml.slice(0, 220)}`,
        };
      }
    }
    if (checkPromiseA) {
      const {map, shapeError} = collectAstOccurrences(lowered, el);
      if (shapeError !== null) {
        return {ok: false, step, kind: 'shape-mismatch', reason: `step ${step}: ${shapeError}`};
      }
      if (prevLoweredMap !== null) {
        const res = verifyPromiseA(prevLoweredMap, map, {allowCrossParentKeyCollision});
        totalChecked += res.checked;
        totalCollisionsAllowed += res.collisionsAllowed;
        if (!res.ok) {
          return {ok: false, step, kind: 'promise-a', reason: `step ${step}: ${res.reason}`};
        }
      }
      prevLoweredMap = map;
    }
  }
  return {ok: true, steps: sequence.length, totalChecked, totalLowererChecked, totalCollisionsAllowed};
}

/** Generate a randomized sequence of synthetic MathML trees & DAGs exercising:
 * add, delete, replace, index shift, cross-parent move, same-tree DAG sharing,
 * lowering nodes (mathvariant, menclose, mtable, overline, mo+neg-mspace),
 * and resurrected pool nodes. */
function generateSyntheticSequence(seed, steps, {distinctStarts = false, includeLowering = true} = {}) {
  const rnd = makeRng(seed);
  const pick = arr => arr[Math.floor(rnd() * arr.length)];
  let nextStart = 1;
  const allocStart = () => (distinctStarts ? nextStart++ : Math.floor(rnd() * 8));

  const variants = ['bold', 'double-struck', 'fraktur', 'sans-serif', 'bold-italic'];
  const notations = ['box', 'updiagonalstrike', 'roundedbox', 'top', 'bottom'];

  const makeLeaf = () => {
    const r = rnd();
    const s = allocStart();
    if (includeLowering && r < 0.16) {
      return tok('mi', pick(['a', 'b', 'x', 'y', 'z']), s, {mathvariant: pick(variants)});
    }
    if (includeLowering && r < 0.22) {
      return tok('mspace', '', s, {width: '-0.1667em'});
    }
    if (includeLowering && r < 0.28) {
      return tok('mo', 'sin', s, {'data-mjx-texclass': 'OP'});
    }
    if (r < 0.34) {
      return tok('#text', ' ', s);
    }
    if (r < 0.56) return tok('mi', pick(['a', 'b', 'c', 'x', 'y']), s);
    if (r < 0.78) return tok('mn', String(Math.floor(rnd() * 99)), s);
    return tok('mo', pick(['+', '-', '=', ',']), s);
  };

  const makeLoweringContainer = () => {
    const s = allocStart();
    const r = rnd();
    if (r < 0.35) {
      const cnt = 1 + Math.floor(rnd() * 7); // crosses >4 threshold for menclose!
      const kids = Array.from({length: cnt}, () => makeLeaf());
      return grp('menclose', kids, s, {notation: pick(notations)});
    }
    if (r < 0.65) {
      const rowCnt = 1 + Math.floor(rnd() * 6); // crosses >4 threshold for mtable!
      const rows = Array.from({length: rowCnt}, (_, i) => {
        const labeled = i === 1 && rnd() < 0.5;
        return grp(
          labeled ? 'mlabeledtr' : 'mtr',
          labeled
            ? [grp('mtd', [tok('mtext', '(1)', allocStart())], allocStart()), grp('mtd', [makeLeaf()], allocStart())]
            : [grp('mtd', [makeLeaf()], allocStart()), grp('mtd', [makeLeaf()], allocStart())],
          allocStart(),
        );
      });
      return grp('mtable', rows, s);
    }
    if (r < 0.85) {
      return grp(
        rnd() < 0.5 ? 'mover' : 'munder',
        [makeLeaf(), tok('mo', '―', allocStart(), {accent: 'true'})],
        s,
      );
    }
    // Fenced INNER mrow
    const innerCount = 1 + Math.floor(rnd() * 6);
    const inner = Array.from({length: innerCount}, () => makeLeaf());
    return grp('mrow', [
      tok('mo', '(', allocStart(), {'data-mjx-texclass': 'OPEN'}),
      ...inner,
      tok('mo', ')', allocStart(), {'data-mjx-texclass': 'CLOSE'}),
    ], s, {'data-mjx-texclass': 'INNER'});
  };

  const makeAnyNode = () => (includeLowering && rnd() < 0.22 ? makeLoweringContainer() : makeLeaf());

  // Maintain 3 child arrays: top-level plus two nested mutable groups (enabling cross-parent moves & DAG sharing).
  let subA = Array.from({length: 6}, () => makeLeaf());
  let subB = Array.from({length: 6}, () => makeLeaf());
  let top = Array.from({length: 10}, () => makeLeaf());
  const pool = []; // discarded nodes for resurrection testing
  // Parked >4-child container snapshots & exact container nodes for Bug 5 (staleGen memo reappear)
  // and Bug 6 (dead cached container reappear) + MultiKeyCache variant-switching without epoch bump.
  const parkedArrays = [];
  const parkedExact = [];
  let hideA = 0;
  let hideB = 0;
  let pendingReappear = null; // { kids, mode: 'prefix' | 'suffix' | 'exact', exactNode }

  const recordPool = n => {
    if (n && n.kind !== '#text') {
      pool.push(n);
      if (pool.length > 32) pool.shift();
    }
  };

  const sequence = [];
  for (let step = 0; step < steps; step++) {
    // Periodically inject multi-step Bug 5 / Bug 6 / [A, B] bipartite-matching transitions
    // so randomized fuzzing exercises staleGen container memos, MultiKeyCache variant switches
    // without epoch bump, dead cached container resurrection, and multi-key + single-key merges.
    if (!distinctStarts && step > 0 && step % 17 === 0 && top.length >= 2) {
      // Phase 1 of a multi-step cycle: ensure a multi-key node X lives in BOTH a >4-child parked
      // container (under a secondary key) AND in top (under its primary key), then hide the container.
      const sharedStart = Math.floor(rnd() * 4);
      const x = tok('mi', 'x', sharedStart);
      const blocker = tok('mi', 'a', sharedStart);
      const filler = Array.from({length: 4}, (_, k) => tok('mn', String(k + 1), sharedStart + 1 + k));
      const parkedKids = [blocker, ...filler.slice(0, 3), x]; // len 5: blocker at 0, x at 4 (both prefix & suffix anchored by blocker!)
      const exactContainer = grp('mrow', parkedKids, 0);
      // Step A0: commit `x` and `blocker` in separate parents so BOTH claim key `sharedStart`.
      sequence.push(grp('math', [grp('mrow', [x], 0), grp('mrow', [blocker, ...filler.slice(0, 3)], 1)], 0));
      // Step A1: place `blocker` left of `x` in `exactContainer` -> `blocker` keeps `sharedStart`,
      // `x` collides and becomes MultiKeyCache `{sharedStart, sharedStart:1}`, `exactContainer` memo records `multiKeyEpoch`;
      // also keep `x` alive on `sharedStart` in a sibling `mrow([x])` so Step B cleanly switches `x` to `sharedStart` without bumping `multiKeyEpoch`!
      sequence.push(grp('math', [exactContainer, grp('mrow', [x], 0)], 0));
      // Step B: disappear `exactContainer` while keeping `x` live on its existing key `sharedStart` (NO epoch bump!).
      sequence.push(grp('math', [grp('mrow', [x], 0)], 0));
      // Step C: reappear container with same prefix (5A), same children new container (5B),
      // same suffix (5C), or exact same container reference (Bug 6)!
      const modeRoll = rnd();
      const reappearNode = modeRoll < 0.25
        ? grp('mrow', [...parkedKids, makeLeaf()], 0) // Bug 5A: staleGen prefix + fresh tail
        : modeRoll < 0.50
          ? grp('mrow', parkedKids.slice(), 0) // Bug 5B: staleGen exact same 5 children in new container
          : modeRoll < 0.75
            ? grp('mrow', [parkedKids[0], makeLeaf(), ...parkedKids.slice(2)], 0) // Bug 5C: staleGen suffix with x in retained suffix
            : exactContainer; // Bug 6: exact same container reference (dead cached container)
      sequence.push(grp('math', [reappearNode], 0));
      continue;
    }

    if (!distinctStarts && step > 0 && step % 23 === 0) {
      // Bipartite matching cycle: A live with BOTH {s, s:1}, B live with {s} -> next step merges [A, B]
      // (both in small <=4 container and in >4 memoized container).
      const s = Math.floor(rnd() * 4);
      const A = tok('mi', 'a', s);
      const B = tok('mi', 'b', s);
      const pad = Array.from({length: 4}, (_, k) => tok('mn', String(k + 1), s + 10 + k));
      if (rnd() < 0.5) {
        sequence.push(grp('math', [grp('mrow', [A, A], 0), grp('mrow', [B], 1)], 0));
        sequence.push(grp('math', [grp('mrow', [A, B], 0)], 0));
      } else {
        // Memoized >4 container case: A in retained prefix [0..4), B appended in dirty range!
        sequence.push(grp('math', [grp('mrow', [A, ...pad], 0), grp('mrow', [A, A], 0), grp('mrow', [B], 1)], 0));
        sequence.push(grp('math', [grp('mrow', [A, ...pad, B], 0)], 0));
      }
      continue;
    }

    const op = rnd();
    const target = op < 0.55 ? top : op < 0.78 ? subA : subB;
    const action = rnd();

    if (action < 0.18) {
      // Append 1..5 fresh nodes
      const count = 1 + Math.floor(rnd() * 5);
      for (let k = 0; k < count; k++) target.push(makeAnyNode());
    } else if (action < 0.30 && target.length > 1) {
      // Delete slice (prefix, middle, or suffix)
      const pos = Math.floor(rnd() * target.length);
      const del = 1 + Math.floor(rnd() * Math.min(4, target.length - pos));
      const removed = target.splice(pos, del);
      for (const r of removed) recordPool(r);
    } else if (action < 0.44 && target.length > 0) {
      // Replace in place (including swapping lowering/non-lowering nodes to stress needsPrefixMemo!)
      const pos = Math.floor(rnd() * target.length);
      recordPool(target[pos]);
      target[pos] = makeAnyNode();
    } else if (action < 0.58 && target.length >= 2) {
      // Index move / swap / slice shift (including shifting index 8 -> index 0!)
      if (target.length >= 10 && rnd() < 0.4) {
        const shift = 1 + Math.floor(rnd() * 8);
        const moved = target.splice(0, shift);
        target.push(...moved);
      } else {
        const i = Math.floor(rnd() * target.length);
        const j = Math.floor(rnd() * target.length);
        const tmp = target[i];
        target[i] = target[j];
        target[j] = tmp;
      }
    } else if (action < 0.72) {
      // Cross-parent move between top, subA, subB
      const buckets = [top, subA, subB];
      const srcIdx = Math.floor(rnd() * 3);
      const dstIdx = (srcIdx + 1 + Math.floor(rnd() * 2)) % 3;
      const src = buckets[srcIdx];
      const dst = buckets[dstIdx];
      if (src.length > 1) {
        const i = Math.floor(rnd() * src.length);
        const [moved] = src.splice(i, 1);
        const j = Math.floor(rnd() * (dst.length + 1));
        dst.splice(j, 0, moved);
      }
    } else if (action < 0.84) {
      // Same-tree DAG sharing: duplicate an existing node across parents or within the same parent (including kids[0] & kids[8]!)
      const donor = pick([top, subA, subB]);
      if (donor.length > 0) {
        const shared = donor[Math.floor(rnd() * donor.length)];
        if (rnd() < 0.35 && target.length > 0) {
          target[0] = shared; // directly share kids[0]!
        } else if (rnd() < 0.5 && target.length > 8) {
          target[8] = shared; // directly share kids[8]!
        } else {
          const j = Math.floor(rnd() * (target.length + 1));
          target.splice(j, 0, shared);
        }
      }
    } else if (action < 0.92) {
      // Park/hide subA or subB for 1..3 steps so it later returns with same prefix/suffix!
      if (hideA === 0 && subA.length >= 5) {
        hideA = 1 + Math.floor(rnd() * 3);
        parkedArrays.push(subA.slice());
        if (parkedArrays.length > 6) parkedArrays.shift();
        // Copy one element from subA into top so it stays live while subA is hidden!
        const survivor = subA[Math.floor(rnd() * subA.length)];
        if (survivor.kind !== '#text') top.push(survivor);
      } else if (hideB === 0 && subB.length >= 5) {
        hideB = 1 + Math.floor(rnd() * 3);
        const exact = grp('mrow', subB.slice(), 0);
        parkedExact.push(exact);
        if (parkedExact.length > 6) parkedExact.shift();
        const survivor = subB[Math.floor(rnd() * subB.length)];
        if (survivor.kind !== '#text') top.push(survivor);
      } else if (parkedArrays.length > 0) {
        const snap = parkedArrays.shift();
        pendingReappear = {
          kids: rnd() < 0.5 ? [...snap, makeLeaf()] : [makeLeaf(), ...snap.slice(1)],
          mode: 'prefix',
          exactNode: null,
        };
      }
    } else if (pool.length > 0) {
      // Resurrect previously discarded node (tests dead-vs-live key collision!)
      const idx = Math.floor(rnd() * pool.length);
      const res = pool.splice(idx, 1)[0];
      const pos = Math.floor(rnd() * (target.length + 1));
      target.splice(pos, 0, res);
    }

    // Cap lengths to keep default runtime snappy while freely crossing 4 and 8 thresholds.
    if (top.length > 28) top = top.slice(0, 24);
    if (subA.length > 16) subA = subA.slice(0, 12);
    if (subB.length > 16) subB = subB.slice(0, 12);
    if (top.length === 0) top.push(makeLeaf());
    if (subA.length === 0) subA.push(makeLeaf());
    if (subB.length === 0) subB.push(makeLeaf());

    const gA = grp('mrow', subA.slice(), 0);
    const gB = grp('mrow', subB.slice(), 0);
    const children = [];
    if (hideA > 0) {
      hideA--;
    } else {
      children.push(gA);
    }
    children.push(...top.slice());
    if (hideB > 0) {
      hideB--;
    } else {
      children.push(gB);
    }
    if (pendingReappear !== null) {
      children.push(pendingReappear.exactNode ?? grp('mrow', pendingReappear.kids, 0));
      pendingReappear = null;
    } else if (parkedExact.length > 0 && rnd() < 0.12) {
      children.push(parkedExact.shift());
    }
    // Sometimes share the exact same container node gA twice in root (same-tree container DAG!)
    if (hideA === 0 && rnd() < 0.15) {
      children.push(gA);
    }
    const attrs = includeLowering && rnd() < 0.3 ? {display: 'block'} : {};
    sequence.push(grp('math', children, 0, attrs));
  }
  return sequence;
}

const FUZZ_SEEDS = Number(process.env.FLASHMATH_FUZZ_SEEDS ?? 4);
const FUZZ_STEPS = Number(process.env.FLASHMATH_FUZZ_STEPS ?? 120);
const EVICT_STEPS = Number(process.env.FLASHMATH_FUZZ_EVICT_STEPS ?? 1200);
const FOREST_STEPS = Number(process.env.FLASHMATH_FUZZ_FOREST_STEPS ?? 80);

test('property detector calibration: intentionally broken projector/lowerer are reliably caught', t => {
  const seq = generateSyntheticSequence(42, 40, {distinctStarts: true, includeLowering: true});

  // 1) Batch projector (never reuses === React elements) -> must fail Promise A!
  const batchRes = runSequenceOracle({
    sequence: seq,
    projector: {project: ast => mathMLAstToReact(ast)},
    allowCrossParentKeyCollision: false,
  });
  assert.equal(batchRes.ok, false, 'detector must catch batch projector violating Promise A');
  assert.equal(batchRes.kind, 'promise-a');

  // 2) Broken lowerer (returns raw ast without lowering) -> must fail lowerer-parity!
  const noopLowerRes = runSequenceOracle({
    sequence: seq,
    lowerer: {lower: ast => ast},
    checkPromiseA: false,
  });
  assert.equal(noopLowerRes.ok, false, 'detector must catch broken no-op lowerer');
  assert.equal(noopLowerRes.kind, 'lowerer-parity');

  // 3) Broken projector that drops an attribute -> must fail ssr-parity!
  const realProj = createProjector();
  const corruptProj = {
    project(ast) {
      const el = realProj.project(ast);
      if (ast.children.length > 0) return {...el, props: {...el.props, id: 'corrupted'}};
      return el;
    },
  };
  const ssrRes = runSequenceOracle({
    sequence: seq.slice(0, 5),
    projector: corruptProj,
    checkLowerer: false,
    checkPromiseA: false,
  });
  assert.equal(ssrRes.ok, false, 'detector must catch corrupted SSR output');
  assert.equal(ssrRes.kind, 'ssr-parity');

  // 4) Broken projector that emits duplicate sibling keys -> must fail duplicate-key!
  const dupKeySeq = [grp('math', [tok('mi', 'a', 0), tok('mi', 'b', 1)], 0)];
  const realP2 = createProjector();
  const dupKeyProj = {
    project(ast) {
      const el = realP2.project(ast);
      const kids = el.props.children;
      return {...el, props: {...el.props, children: [kids[0], {...kids[1], key: kids[0].key}]}};
    },
  };
  const dupRes = runSequenceOracle({
    sequence: dupKeySeq,
    projector: dupKeyProj,
    checkLowerer: false,
    checkSsrParity: false,
    checkPromiseA: false,
  });
  assert.equal(dupRes.ok, false, 'detector must catch duplicate sibling keys');
  assert.equal(dupRes.kind, 'duplicate-key');

  // 5) Broken projector that drops cache on every 10th step (simulating buggy eviction) -> must fail Promise A!
  let proj5 = createProjector();
  let call5 = 0;
  const leakyEvictProj = {
    project(ast) {
      call5++;
      if (call5 === 10) proj5 = createProjector();
      return proj5.project(ast);
    },
  };
  const evictCalRes = runSequenceOracle({
    sequence: seq,
    projector: leakyEvictProj,
    allowCrossParentKeyCollision: false,
  });
  assert.equal(evictCalRes.ok, false, 'detector must catch mid-stream eviction cache loss');
  assert.equal(evictCalRes.kind, 'promise-a');
  assert.equal(evictCalRes.step, 9);

  // 6) Non-caching lowerer (correct XML parity via fresh mathMLForOutput, but breaks === reference reuse) -> must fail lowerer-identity!
  const uncachedLowerRes = runSequenceOracle({
    sequence: seq,
    options: {output: 'native'},
    lowerer: {lower: ast => mathMLForOutput(ast, {output: 'native'})},
    checkSsrParity: false,
    checkPromiseA: false,
  });
  assert.equal(uncachedLowerRes.ok, false, 'detector must catch non-caching lowerer breaking === identity');
  assert.equal(uncachedLowerRes.kind, 'lowerer-identity');

  // 7) Buggy projector that shares a container ReactElement elC across k=2 DAG parents while replacing
  //    one child Y inside elC with a fresh ReactElement (Promise A violation on Y despite free key '1').
  const dagX = tok('mi', 'x', 0);
  const dagY = tok('mi', 'y', 1);
  const dagC = grp('mrow', [dagX, dagY], 0);
  const dagSeq = [
    grp('math', [grp('mrow', [dagX], 10), grp('mrow', [dagY], 20)], 0),
    grp('math', [grp('mrow', [dagC], 10), grp('mrow', [dagC], 20)], 0),
  ];
  const makeDagBuggyProjector = () => {
    const baseProj = createProjector();
    let step = 0;
    let savedElX = null;
    let savedElY = null;
    return {
      project(ast) {
        step++;
        if (step === 1) {
          const el1 = baseProj.project(ast);
          const {map} = collectAstOccurrences(ast, el1);
          savedElX = map.get(dagX)[0].el;
          savedElY = map.get(dagY)[0].el;
          return el1;
        }
        const elYBroken = jsx('mi', {children: 'y'}, '1');
        assert.ok(elYBroken !== savedElY, 'calibration setup: broken Y must be a fresh ReactElement');
        const elCShared = jsxs('mrow', {children: [savedElX, elYBroken]}, '0');
        return jsxs('math', {
          children: [
            jsxs('mrow', {children: [elCShared]}, '10'),
            jsxs('mrow', {children: [elCShared]}, '20'),
          ],
        }, '0');
      },
    };
  };
  const dagStrictRes = runSequenceOracle({
    sequence: dagSeq,
    projector: makeDagBuggyProjector(),
    allowCrossParentKeyCollision: false,
  });
  assert.equal(dagStrictRes.ok, false, 'detector (strict) must catch Promise A violation inside DAG-shared container');
  assert.equal(dagStrictRes.kind, 'promise-a');
  assert.equal(dagStrictRes.step, 1);

  const dagCollisionRes = runSequenceOracle({
    sequence: dagSeq,
    projector: makeDagBuggyProjector(),
    allowCrossParentKeyCollision: true,
  });
  assert.equal(dagCollisionRes.ok, false, 'detector (allowCrossParentKeyCollision) must catch Promise A violation inside DAG-shared container');
  assert.equal(dagCollisionRes.kind, 'promise-a');
  assert.equal(dagCollisionRes.step, 1);

  const dagRealRes = runSequenceOracle({
    sequence: dagSeq,
    allowCrossParentKeyCollision: false,
  });
  assert.equal(dagRealRes.ok, true, `real projector must pass DAG-shared container sequence: ${dagRealRes.reason}`);
  assert.equal(dagRealRes.totalChecked, 2);

  // Verify WeakMap-based packageMark detection in collectLoweredByRawContext (no data-flashmath-package attribute).
  const markedPrescript = markPackageNode(
    grp('mmultiscripts', [grp('mrow', [], 0), grp('mphantom', [tok('mn', '1', 1)], 1), grp('mphantom', [tok('mn', '2', 2)], 2)], 0),
    'prescript',
  );
  const prescriptBase = tok('mi', 'x', 3);
  const prescriptSeq = [
    grp('math', [markedPrescript, tok('none', '', 1), tok('none', '', 2), prescriptBase], 0),
    grp('math', [markedPrescript, tok('none', '', 1), tok('none', '', 2), prescriptBase, tok('mi', 'y', 4)], 0),
  ];
  assert.equal(packageMark(markedPrescript), 'prescript');
  assert.equal(markedPrescript.attributes['data-flashmath-package'], undefined);
  const prescriptRes = runSequenceOracle({
    sequence: prescriptSeq,
    options: {output: 'native'},
    allowCrossParentKeyCollision: false,
  });
  assert.equal(prescriptRes.ok, true, `WeakMap prescript sequence must pass lowerer & Promise A oracle: ${prescriptRes.reason}`);

  // Direct check with equal child counts (rKids.length === lKids.length) so only packageMark guards apply:
  const lowererCheck = createOutputLowerer({output: 'native'});
  const innerMarkedLeaf = tok('mi', 'z', 5);
  const markedParent = markPackageNode(grp('mrow', [innerMarkedLeaf], 0), 'bbox-padding');
  const markedParentMap = collectLoweredByRawContext(markedParent, lowererCheck.lower(markedParent), {output: 'native'});
  assert.equal(markedParentMap.has(markedParent), true, 'WeakMap-marked parent itself is recorded');
  assert.equal(markedParentMap.has(innerMarkedLeaf), false, 'WeakMap-marked parent skips child recursion');

  const shortPrescriptParent = grp('mrow', [markedPrescript, tok('mi', 'a', 6)], 0);
  const shortPrescriptMap = collectLoweredByRawContext(shortPrescriptParent, lowererCheck.lower(shortPrescriptParent), {output: 'native'});
  assert.equal(shortPrescriptMap.has(shortPrescriptParent), true);
  assert.equal(shortPrescriptMap.has(markedPrescript), false, 'parent with WeakMap prescript child skips child recursion even when lengths match');

  const fakeAttrChild = tok('mi', 'f', 7);
  const fakeAttrParent = grp('mrow', [fakeAttrChild], 0, {'data-flashmath-package': 'prescript'});
  const fakeAttrMap = collectLoweredByRawContext(fakeAttrParent, lowererCheck.lower(fakeAttrParent), {output: 'native'});
  assert.equal(fakeAttrMap.has(fakeAttrChild), true, 'unmarked node with fake data-flashmath-package attribute is NOT treated as package-marked');

  t.diagnostic(JSON.stringify({
    batchCaught: `${batchRes.kind}@step${batchRes.step}`,
    noopLowerCaught: `${noopLowerRes.kind}@step${noopLowerRes.step}`,
    ssrCaught: `${ssrRes.kind}@step${ssrRes.step}`,
    dupKeyCaught: `${dupRes.kind}@step${dupRes.step}`,
    evictCaught: `${evictCalRes.kind}@step${evictCalRes.step}`,
    uncachedLowerCaught: `${uncachedLowerRes.kind}@step${uncachedLowerRes.step}`,
    dagSharedParentStrictCaught: `${dagStrictRes.kind}@step${dagStrictRes.step}`,
    dagSharedParentCollisionCaught: `${dagCollisionRes.kind}@step${dagCollisionRes.step}`,
    dagSharedParentRealOk: dagRealRes.ok,
    weakMapPrescriptOk: prescriptRes.ok,
  }));
});

test('randomized synthetic trees/DAGs with lowering nodes satisfy output parity and Promise A', t => {
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args);
  let totalSteps = 0;
  let totalChecked = 0;
  let totalCollisionsAllowed = 0;
  try {
    // Part A: distinct starts across all modes -> STRICT Promise A (0 exceptions allowed!)
    for (let s = 0; s < FUZZ_SEEDS; s++) {
      const seed = 1001 + s * 97;
      for (const opts of [{output: 'native'}, {output: 'mathjax'}]) {
        const seq = generateSyntheticSequence(seed, FUZZ_STEPS, {distinctStarts: true, includeLowering: true});
        const res = runSequenceOracle({sequence: seq, options: opts, allowCrossParentKeyCollision: false});
        assert.equal(res.ok, true, `seed=${seed} output=${opts.output} failed: ${res.reason}`);
        totalSteps += res.steps;
        totalChecked += res.totalChecked;
      }
    }

    // Part B: colliding starts (0..7) + resurrected pool + cross-parent moves + DAG sharing
    for (let s = 0; s < FUZZ_SEEDS; s++) {
      const seed = 5003 + s * 131;
      for (const opts of [{output: 'native'}, {output: 'mathjax'}]) {
        const seq = generateSyntheticSequence(seed, FUZZ_STEPS, {distinctStarts: false, includeLowering: true});
        const res = runSequenceOracle({sequence: seq, options: opts, allowCrossParentKeyCollision: true});
        assert.equal(res.ok, true, `colliding seed=${seed} output=${opts.output} failed: ${res.reason}`);
        totalSteps += res.steps;
        totalChecked += res.totalChecked;
        totalCollisionsAllowed += res.totalCollisionsAllowed;
      }
    }
  } finally {
    console.error = origError;
  }
  assert.deepEqual(errors, [], 'Zero React console errors during randomized tree/DAG fuzzing');
  t.diagnostic(JSON.stringify({seeds: FUZZ_SEEDS, stepsPerRun: FUZZ_STEPS, totalSteps, totalChecked, totalCollisionsAllowed}));
});

test('randomized Fragment forest boundaries (8, 64, 512, 584) satisfy SSR parity and strict Promise A', t => {
  const rnd = makeRng(77777);
  let nextStart = 1;
  const mkLeaf = () => tok(rnd() < 0.5 ? 'mi' : 'mn', rnd() < 0.5 ? 'x' : '1', nextStart++);
  const boundaries = [0, 1, 4, 5, 8, 9, 16, 63, 64, 65, 72, 73, 511, 512, 513, 584, 585, 600];
  let kids = Array.from({length: 10}, () => mkLeaf());
  const seq = [];
  for (let step = 0; step < FOREST_STEPS; step++) {
    const op = rnd();
    if (op < 0.35) {
      const targetLen = boundaries[Math.floor(rnd() * boundaries.length)];
      if (targetLen > kids.length) {
        while (kids.length < targetLen) kids.push(mkLeaf());
      } else if (targetLen < kids.length && targetLen > 0) {
        kids = kids.slice(0, targetLen);
      }
    } else if (op < 0.65 && kids.length > 0) {
      // Edit right at Fragment boundaries (0, 7, 8, 63, 64, 72, 512, 584, or random index)
      const candidates = [0, 7, 8, 63, 64, 72, 511, 512, 584].filter(idx => idx < kids.length);
      const pos = candidates.length && rnd() < 0.7 ? candidates[Math.floor(rnd() * candidates.length)] : Math.floor(rnd() * kids.length);
      kids[pos] = rnd() < 0.2 ? tok('mi', 'b', nextStart++, {mathvariant: 'bold'}) : mkLeaf();
    } else if (op < 0.85 && kids.length > 10) {
      // Shift slice across 8-boundary
      const from = 1 + Math.floor(rnd() * Math.min(9, kids.length - 5));
      kids = kids.slice(from);
    } else {
      // Insert in middle
      const pos = Math.floor(rnd() * (kids.length + 1));
      kids.splice(pos, 0, mkLeaf(), mkLeaf());
    }
    if (kids.length === 0) kids.push(mkLeaf());
    seq.push(grp('math', kids.slice(), 0));
  }
  const res = runSequenceOracle({sequence: seq, options: {output: 'native'}, allowCrossParentKeyCollision: false});
  assert.equal(res.ok, true, `forest boundary fuzz failed: ${res.reason}`);
  t.diagnostic(JSON.stringify({forestSteps: res.steps, totalChecked: res.totalChecked}));
});

test('multi-cycle eviction stress (>5x 2048 sweeps) preserves strict Promise A across trees and DAGs', t => {
  const rnd = makeRng(20261217);
  let nextStart = 1;
  const pinnedLeaves = Array.from({length: 12}, () => tok('mi', 'p', nextStart++));
  const pinnedSub = grp('mrow', Array.from({length: 10}, () => tok('mi', 's', nextStart++)), 0);
  const proj = createProjector();
  const lowerer = createOutputLowerer();

  let prevMap = null;
  let totalChecked = 0;
  let totalAllocated = 0;
  for (let step = 0; step < EVICT_STEPS; step++) {
    // Allocate 12 fresh throwaway nodes per step -> 1200 * 12 = 14,400+ nodes (>6 full 2048 sweep cycles!).
    const fresh = Array.from({length: 12}, () => (
      rnd() < 0.15
        ? tok('mi', 'b', nextStart++, {mathvariant: 'bold'})
        : tok('mn', String(step), nextStart++)
    ));
    totalAllocated += fresh.length + 3;
    const mode = step % 5;
    let ast;
    if (mode === 0) {
      // Pure tree with pinned prefix + fresh suffix
      ast = grp('math', [...pinnedLeaves, ...fresh, pinnedSub], 0);
    } else if (mode === 1) {
      // Rotate pinnedLeaves so old kids[8] becomes kids[0] (generalized Bug 1!)
      ast = grp('math', [pinnedLeaves[8], ...pinnedLeaves.slice(0, 8), ...fresh, pinnedLeaves[9], pinnedLeaves[10], pinnedLeaves[11], pinnedSub], 0);
    } else if (mode === 2) {
      // DAG sharing kids[0] across two sibling containers (generalized Bug 2!)
      const cA = grp('mrow', [pinnedLeaves[0], ...pinnedLeaves.slice(1), ...fresh.slice(0, 6)], 0);
      const cB = grp('mrow', [pinnedLeaves[0], ...fresh.slice(6)], 0);
      ast = grp('math', [cA, cB, pinnedSub], 0);
    } else if (mode === 3) {
      // Move pinnedLeaves into nested container + menclose >4 children with fresh nodes
      const enc = grp('menclose', fresh.slice(0, 6), 0, {notation: 'box'});
      ast = grp('math', [enc, grp('mrow', [...pinnedLeaves], 0), pinnedSub, ...fresh.slice(6)], 0);
    } else {
      // Pinned nodes split across root & nested + pinnedSub duplicated in DAG
      ast = grp('math', [pinnedSub, ...fresh.slice(0, 6), ...pinnedLeaves.slice(0, 6), pinnedSub, ...pinnedLeaves.slice(6), ...fresh.slice(6)], 0);
    }

    const lowered = lowerer.lower(ast);
    if (step % 25 === 0 || step === EVICT_STEPS - 1) {
      assert.equal(
        toMathMLString(lowered, {output: 'mathjax'}),
        toMathMLString(mathMLForOutput(ast), {output: 'mathjax'}),
        `evict step=${step} lowerer parity`,
      );
    }
    const el = proj.project(ast);
    const dup = findDuplicateKey(el);
    assert.equal(dup, null, `evict step=${step} dup key: ${dup}`);
    if (step % 25 === 0 || step === EVICT_STEPS - 1) {
      assert.equal(renderToStaticMarkup(el), renderToStaticMarkup(createProjector().project(ast)), `evict step=${step} SSR parity`);
    }
    const {map, shapeError} = collectAstOccurrences(lowered, el);
    assert.equal(shapeError, null, `evict step=${step} shape error: ${shapeError}`);
    if (prevMap !== null) {
      const res = verifyPromiseA(prevMap, map, {allowCrossParentKeyCollision: false});
      assert.equal(res.ok, true, `evict step=${step} failed: ${res.reason}`);
      totalChecked += res.checked;
    }
    prevMap = map;
  }
  t.diagnostic(JSON.stringify({evictSteps: EVICT_STEPS, totalAllocated, totalChecked}));
});
