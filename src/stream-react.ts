import {Fragment} from 'react';
import {jsx, jsxs} from 'react/jsx-runtime';
import type {ReactElement, ReactNode} from 'react';

const createJsx = jsx as (type: string | typeof Fragment, props: Record<string, unknown>, key?: string) => ReactElement;
const createJsxs = jsxs as (type: string | typeof Fragment, props: Record<string, unknown>, key?: string) => ReactElement;
import type {MathMLNode, OutputOptions} from './ast.js';
import {createOutputLowerer} from './output.js';

/** React requires a declaration object, while the MathML AST stores CSS text. */
export function cssProperties(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  let start = 0, colon = -1, depth = 0, quote = 0;
  for (let i = 0; i <= source.length; i++) {
    const c = source.charCodeAt(i);
    if (quote) { if (c === 92) i++; else if (c === quote) quote = 0; }
    else if (c === 34 || c === 39) quote = c;
    else if (c === 40) depth++;
    else if (c === 41) depth--;
    else if (c === 58 && colon < 0) colon = i;
    if (i === source.length || c === 59 && !depth && !quote) {
      if (colon >= start) {
        const original = source.slice(start, colon).trim();
        const property = original.startsWith('--') ? original : original.toLowerCase();
        let name = '';
        if (property.startsWith('--')) name = property;
        else for (let j = 0; j < property.length; j++) {
          const code = property.charCodeAt(j);
          if (code === 45 && j + 1 < property.length) {
            const next = property.charCodeAt(++j);
            name += String.fromCharCode(j === 1 && next === 109 && property.charCodeAt(2) === 115 ? next : next >= 97 && next <= 122 ? next - 32 : next);
          } else name += property[j];
        }
        if (name) result[name] = source.slice(colon + 1, i).trim();
      }
      start = i + 1; colon = -1;
    }
  }
  return result;
}

// React shares HTML/SVG property validation with MathML. Keep MathML-only
// names (mathvariant, scriptlevel, …) lowercase and translate shared aliases.
export const propertyNames: Record<string, string> = {class: 'className', for: 'htmlFor', 'http-equiv': 'httpEquiv', 'accept-charset': 'acceptCharset'};
for (const name of ('accessKey allowFullScreen autoCapitalize autoComplete autoFocus cellPadding cellSpacing charSet classID colSpan contentEditable contextMenu crossOrigin dateTime encType enterKeyHint fetchPriority formAction formEncType formMethod formNoValidate formTarget frameBorder hrefLang inputMode itemID itemProp itemRef itemScope itemType marginHeight marginWidth maxLength minLength noModule noValidate playsInline readOnly referrerPolicy rowSpan spellCheck srcDoc srcLang srcSet tabIndex useMap fontFamily fontSize fontSizeAdjust fontStretch fontStyle fontVariant fontWeight strokeWidth strokeLinecap strokeLinejoin strokeMiterlimit strokeDasharray strokeDashoffset strokeOpacity fillOpacity fillRule clipPath clipRule xmlLang xmlSpace xlinkHref xmlnsXlink').split(' ')) {
  propertyNames[name.toLowerCase()] = name;
  propertyNames[name.replace(/[A-Z]/g, c => '-' + c.toLowerCase())] = name;
}
Object.assign(propertyNames, {'xml:lang': 'xmlLang', 'xml:space': 'xmlSpace', 'xlink:href': 'xlinkHref', 'xmlns:xlink': 'xmlnsXlink'});

function isEmptyAttributes(attributes: Record<string, string>): boolean {
  for (const _ in attributes) return false;
  return true;
}

export function buildElementProps(attributes: Record<string, string>, key: string | number): Record<string, unknown> {
  const props: Record<string, unknown> = {key};
  const names = Object.keys(attributes);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const value = attributes[name];
    if (name === 'href' && value === '') continue;
    props[propertyNames[name] ?? name] = name === 'style' ? cssProperties(value) : value;
  }
  return props;
}

function buildJsxProps(attributes: Record<string, string>, children?: ReactNode): Record<string, unknown> {
  const props: Record<string, unknown> = children !== undefined ? {children} : {};
  const names = Object.keys(attributes);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const value = attributes[name];
    if (name === 'href' && value === '') continue;
    props[propertyNames[name] ?? name] = name === 'style' ? cssProperties(value) : value;
  }
  return props;
}

function makeLeafElement(node: MathMLNode, key: string): ReactElement {
  const attrs = node.attributes;
  if (isEmptyAttributes(attrs)) {
    return createJsx(node.kind, node.text ? {children: node.text} : {}, key);
  }
  return createJsx(node.kind, buildJsxProps(attrs, node.text || undefined), key);
}

const EMPTY_ANCHOR = -1;

/** Earliest source start offset among non-empty leaves in `node`, or -1 if none.
 * Uses an explicit stack so arbitrarily deep trees never overflow. */
function contentAnchorStart(node: MathMLNode, cache?: WeakMap<MathMLNode, number>): number {
  if (!node.children.length) return node.text.length > 0 ? node.start : EMPTY_ANCHOR;
  if (cache) {
    const hit = cache.get(node);
    if (hit !== undefined) return hit;
  }
  type Frame = { node: MathMLNode; stage: number; a0: number; idx: number };
  const stack: Frame[] = [{ node, stage: 0, a0: EMPTY_ANCHOR, idx: 0 }];
  let result = EMPTY_ANCHOR;

  while (stack.length) {
    const frame = stack[stack.length - 1];
    const cur = frame.node;
    const kids = cur.children;

    if (frame.stage === 0) {
      if (!kids.length) {
        result = cur.text.length > 0 ? cur.start : EMPTY_ANCHOR;
        stack.pop();
        continue;
      }
      if (cache) {
        const hit = cache.get(cur);
        if (hit !== undefined) {
          result = hit;
          stack.pop();
          continue;
        }
      }
      // For \sqrt[n]{x} (mroot), children[1] (the index) precedes children[0] in TeX.
      if (cur.kind === 'mroot' && kids.length >= 2) {
        frame.stage = 10;
        stack.push({ node: kids[1], stage: 0, a0: EMPTY_ANCHOR, idx: 0 });
      } else {
        frame.stage = 1;
        stack.push({ node: kids[0], stage: 0, a0: EMPTY_ANCHOR, idx: 0 });
      }
      continue;
    }

    if (frame.stage === 10) {
      if (result !== EMPTY_ANCHOR) {
        if (cache) cache.set(cur, result);
        stack.pop();
      } else {
        frame.stage = 11;
        stack.push({ node: kids[0], stage: 0, a0: EMPTY_ANCHOR, idx: 0 });
      }
      continue;
    }

    if (frame.stage === 11) {
      if (cache) cache.set(cur, result);
      stack.pop();
      continue;
    }

    if (frame.stage === 1) {
      frame.a0 = result;
      if (kids.length >= 2) {
        frame.stage = 2;
        stack.push({ node: kids[1], stage: 0, a0: EMPTY_ANCHOR, idx: 0 });
      } else {
        if (cache) cache.set(cur, result);
        stack.pop();
      }
      continue;
    }

    if (frame.stage === 2) {
      const a0 = frame.a0;
      const a1 = result;
      if (a0 !== EMPTY_ANCHOR && a1 !== EMPTY_ANCHOR) {
        result = a0 <= a1 ? a0 : a1;
        if (cache) cache.set(cur, result);
        stack.pop();
      } else if (a0 !== EMPTY_ANCHOR || a1 !== EMPTY_ANCHOR) {
        result = a0 !== EMPTY_ANCHOR ? a0 : a1;
        if (cache) cache.set(cur, result);
        stack.pop();
      } else if (kids.length > 2) {
        frame.idx = 2;
        frame.stage = 3;
        stack.push({ node: kids[2], stage: 0, a0: EMPTY_ANCHOR, idx: 0 });
      } else {
        result = EMPTY_ANCHOR;
        if (cache) cache.set(cur, result);
        stack.pop();
      }
      continue;
    }

    if (result !== EMPTY_ANCHOR || frame.idx + 1 >= kids.length) {
      if (cache) cache.set(cur, result);
      stack.pop();
    } else {
      frame.idx++;
      stack.push({ node: kids[frame.idx], stage: 0, a0: EMPTY_ANCHOR, idx: 0 });
    }
  }
  return result;
}

function isFuncApp(node: MathMLNode): boolean {
  return (
    node.kind === 'mo' &&
    node.text === '\u2061' &&
    node.attributes['data-mjx-texclass'] === 'NONE'
  );
}

function freshAnchorStart(
  node: MathMLNode,
  anchorCache?: WeakMap<MathMLNode, number>,
  hasCached?: (node: MathMLNode) => boolean,
): number {
  if (!node.children.length) return node.start;
  if (hasCached) {
    // Prefer already-committed direct children so uncommitted trailing/synthesized
    // tokens (e.g. a cursor-positioned \left OPEN fence) cannot shift an open container's anchor.
    let best = Infinity;
    let checked = 0;
    for (let i = 0; i < node.children.length; i++) {
      const kid = node.children[i];
      if (kid.kind === '#text') continue;
      if (hasCached(kid)) {
        const a = contentAnchorStart(kid, anchorCache);
        if (a !== EMPTY_ANCHOR && a < best) best = a;
        if (++checked >= 2) break;
      }
    }
    if (best !== Infinity) return best;
  }
  const a = contentAnchorStart(node, anchorCache);
  return a !== EMPTY_ANCHOR ? a : node.start;
}

function freshSiblingStart(
  children: readonly MathMLNode[],
  index: number,
  anchorCache?: WeakMap<MathMLNode, number>,
  hasCached?: (node: MathMLNode) => boolean,
): number {
  const child = children[index];
  if (index > 0 && isFuncApp(child)) {
    for (let j = index - 1; j >= 0; j--) {
      const prev = children[j];
      if (prev.kind === '#text' || isFuncApp(prev)) continue;
      return freshAnchorStart(prev, anchorCache, hasCached);
    }
    return 0;
  }
  return freshAnchorStart(child, anchorCache, hasCached);
}

function isFencedInnerRow(parent: MathMLNode | undefined, children: readonly MathMLNode[]): boolean {
  const len = children.length;
  return (
    parent !== undefined &&
    parent.kind === 'mrow' &&
    parent.attributes['data-mjx-texclass'] === 'INNER' &&
    len >= 2 &&
    children[0].kind === 'mo' &&
    children[0].attributes['data-mjx-texclass'] === 'OPEN' &&
    children[len - 1].kind === 'mo' &&
    children[len - 1].attributes['data-mjx-texclass'] === 'CLOSE'
  );
}

const ORD_TEXT = -1;
const ORD_FENCE_OPEN = -2;
const ORD_FENCE_CLOSE = -3;

interface UsedKeySet {
  byStart: Map<number, number | Set<number>>;
  fenceOpen: boolean;
  fenceClose: boolean;
}

function createUsedKeySet(): UsedKeySet {
  return {byStart: new Map(), fenceOpen: false, fenceClose: false};
}

let parsedKeyStart = 0;
let parsedKeyOrd = 0;

function parseKeyParts(key: string): void {
  if (key === 'fence:open') {
    parsedKeyStart = 0;
    parsedKeyOrd = ORD_FENCE_OPEN;
    return;
  }
  if (key === 'fence:close') {
    parsedKeyStart = 0;
    parsedKeyOrd = ORD_FENCE_CLOSE;
    return;
  }
  const colon = key.indexOf(':');
  if (colon === -1) {
    parsedKeyStart = +key;
    parsedKeyOrd = 0;
  } else {
    parsedKeyStart = +key.slice(0, colon);
    parsedKeyOrd = +key.slice(colon + 1);
  }
}

function usedHasKey(used: UsedKeySet, start: number, ord: number): boolean {
  if (ord === ORD_FENCE_OPEN) return used.fenceOpen;
  if (ord === ORD_FENCE_CLOSE) return used.fenceClose;
  const v = used.byStart.get(start);
  if (v === undefined) return false;
  return typeof v === 'number' ? ord < v : v.has(ord);
}

function usedAddKey(used: UsedKeySet, start: number, ord: number): void {
  if (ord === ORD_FENCE_OPEN) { used.fenceOpen = true; return; }
  if (ord === ORD_FENCE_CLOSE) { used.fenceClose = true; return; }
  const byStart = used.byStart;
  const v = byStart.get(start);
  if (v === undefined) {
    byStart.set(start, ord === 0 ? 1 : new Set<number>([ord]));
  } else if (typeof v === 'number') {
    if (ord === v) byStart.set(start, v + 1);
    else if (ord > v) {
      const set = new Set<number>();
      for (let k = 0; k < v; k++) set.add(k);
      set.add(ord);
      byStart.set(start, set);
    }
  } else {
    v.add(ord);
  }
}

function deleteRangeFromUsed(
  used: UsedKeySet,
  keyStarts: number[],
  keyOrds: number[],
  lo: number,
  hi: number,
): void {
  const byStart = used.byStart;
  let runStart = 0;
  let runVal = -1;
  for (let i = hi - 1; i >= lo; i--) {
    const ord = keyOrds[i];
    if (ord === ORD_TEXT) continue;
    if (ord === ORD_FENCE_OPEN) { used.fenceOpen = false; continue; }
    if (ord === ORD_FENCE_CLOSE) { used.fenceClose = false; continue; }
    const start = keyStarts[i];
    if (runVal >= 0) {
      if (start === runStart && ord === runVal - 1) {
        runVal--;
        continue;
      }
      if (runVal === 0) byStart.delete(runStart);
      else byStart.set(runStart, runVal);
      runVal = -1;
    }
    const v = byStart.get(start);
    if (typeof v === 'number') {
      if (ord === v - 1) {
        runStart = start;
        runVal = v - 1;
      } else if (ord < v) {
        const set = new Set<number>();
        for (let k = 0; k < v; k++) if (k !== ord) set.add(k);
        if (set.size > 0) byStart.set(start, set);
        else byStart.delete(start);
      }
    } else if (v !== undefined) {
      v.delete(ord);
      if (v.size === 0) byStart.delete(start);
    }
  }
  if (runVal >= 0) {
    if (runVal === 0) byStart.delete(runStart);
    else byStart.set(runStart, runVal);
  }
}

function rebuildUsedFromArrays(
  keyStarts: number[],
  keyOrds: number[],
  p: number,
  dirtyHi: number,
  sameLen: boolean,
  len: number,
): UsedKeySet {
  const used = createUsedKeySet();
  const byStart = used.byStart;
  let runStart = 0;
  let runVal = -1;
  const addRange = (lo: number, hi: number): void => {
    for (let i = lo; i < hi; i++) {
      const ord = keyOrds[i];
      if (ord === ORD_TEXT) continue;
      if (ord === ORD_FENCE_OPEN) { used.fenceOpen = true; continue; }
      if (ord === ORD_FENCE_CLOSE) { used.fenceClose = true; continue; }
      const start = keyStarts[i];
      if (runVal >= 0) {
        if (start === runStart && ord === runVal) {
          runVal++;
          continue;
        }
        byStart.set(runStart, runVal);
        runVal = -1;
      }
      const v = byStart.get(start);
      if (v === undefined) {
        if (ord === 0) { runStart = start; runVal = 1; }
        else byStart.set(start, new Set<number>([ord]));
      } else if (typeof v === 'number') {
        if (ord === v) { runStart = start; runVal = v + 1; }
        else if (ord > v) {
          const set = new Set<number>();
          for (let k = 0; k < v; k++) set.add(k);
          set.add(ord);
          byStart.set(start, set);
        }
      } else {
        v.add(ord);
      }
    }
  };
  addRange(0, p);
  if (sameLen) addRange(dirtyHi, len);
  if (runVal >= 0) byStart.set(runStart, runVal);
  return used;
}

/** Sticky + position-based sibling keys (`start` + same-start ordinal).
 * When `reactCache` is provided, Pass 1 lets already-projected (committed) nodes
 * reclaim their sticky key first—independent of parent kind/start, sibling index,
 * or uncommitted siblings—and Pass 2 assigns keys to fresh nodes around `used`
 * (using `'fence:open'` / `'fence:close'` for uncommitted fenced INNER delimiters
 * when available so open `\left` fences avoid remounting on cursor movement). */
export function computeSiblingKeys(
  children: readonly MathMLNode[],
  anchorCache?: WeakMap<MathMLNode, number>,
  reactCache?: WeakMap<MathMLNode, ReactCacheEntry>,
  parent?: MathMLNode,
): string[] {
  const len = children.length;
  const keys = new Array<string>(len);
  const fencedInner = isFencedInnerRow(parent, children);

  if (reactCache) {
    const used = createUsedKeySet();
    const ac = anchorCache ?? new WeakMap<MathMLNode, number>();
    let remaining = 0;
    for (let i = 0; i < len; i++) {
      const child = children[i];
      if (child.kind === '#text') {
        keys[i] = '';
        continue;
      }
      const cached = reactCache.get(child);
      if (cached !== undefined) {
        const primaryKey = isMultiKeyCache(cached) ? cached.primary.key! : cached.key!;
        parseKeyParts(primaryKey);
        if (!usedHasKey(used, parsedKeyStart, parsedKeyOrd)) {
          keys[i] = primaryKey;
          usedAddKey(used, parsedKeyStart, parsedKeyOrd);
          continue;
        }
        if (isMultiKeyCache(cached)) {
          let reused: string | undefined;
          for (const altKey of cached.others.keys()) {
            parseKeyParts(altKey);
            if (!usedHasKey(used, parsedKeyStart, parsedKeyOrd)) {
              reused = altKey;
              usedAddKey(used, parsedKeyStart, parsedKeyOrd);
              break;
            }
          }
          if (reused !== undefined) {
            keys[i] = reused;
            continue;
          }
        }
      }
      keys[i] = '';
      remaining++;
    }
    if (remaining > 0) {
      const hasCached = (n: MathMLNode) => reactCache.has(n);
      const byStart = used.byStart;
      let runStart = 0;
      let runCount = -1;
      for (let i = 0; i < len; i++) {
        if (keys[i] !== '' || children[i].kind === '#text') continue;
        if (fencedInner) {
          if (i === 0 && !used.fenceOpen) {
            keys[0] = 'fence:open';
            used.fenceOpen = true;
            continue;
          }
          if (i === len - 1 && !used.fenceClose) {
            keys[i] = 'fence:close';
            used.fenceClose = true;
            continue;
          }
        }
        const child = children[i];
        const start = (!child.children.length && (child.kind !== 'mo' || child.text !== '\u2061'))
          ? child.start
          : freshSiblingStart(children, i, ac, hasCached);
        let ord: number;
        if (runCount >= 0 && start === runStart) {
          ord = runCount++;
        } else {
          if (runCount >= 0) {
            byStart.set(runStart, runCount);
            runCount = -1;
          }
          const v = byStart.get(start);
          if (v === undefined) {
            ord = 0;
            runStart = start;
            runCount = 1;
          } else if (typeof v === 'number') {
            ord = v;
            runStart = start;
            runCount = v + 1;
          } else {
            ord = 0;
            while (v.has(ord)) ord++;
            v.add(ord);
          }
        }
        keys[i] = ord === 0 ? String(start) : `${start}:${ord}`;
      }
      if (runCount >= 0) byStart.set(runStart, runCount);
    }
    return keys;
  }

  const startIndex = fencedInner ? 1 : 0;
  const endIndex = fencedInner ? len - 1 : len;
  if (fencedInner) {
    keys[0] = 'fence:open';
    keys[len - 1] = 'fence:close';
  }
  let maxStart = -Infinity;
  let runCount = 0;
  let counts: Map<number, number> | undefined;
  for (let i = startIndex; i < endIndex; i++) {
    const child = children[i];
    if (child.kind === '#text') {
      keys[i] = '';
      continue;
    }
    const start = freshSiblingStart(children, i, anchorCache);
    if (counts) {
      const ord = counts.get(start) ?? 0;
      counts.set(start, ord + 1);
      keys[i] = ord === 0 ? String(start) : `${start}:${ord}`;
    } else if (start > maxStart) {
      maxStart = start;
      runCount = 1;
      keys[i] = String(start);
    } else if (start === maxStart) {
      keys[i] = `${start}:${runCount++}`;
    } else {
      counts = new Map<number, number>();
      for (let j = startIndex; j < i; j++) {
        if (children[j].kind === '#text') continue;
        const s = freshSiblingStart(children, j, anchorCache);
        counts.set(s, (counts.get(s) ?? 0) + 1);
      }
      const ord = counts.get(start) ?? 0;
      counts.set(start, ord + 1);
      keys[i] = ord === 0 ? String(start) : `${start}:${ord}`;
    }
  }
  return keys;
}

/** Branching factor of the stable radix-B Fragment forest.
 * Up to BRANCH direct children remain flat (zero Fragments). Beyond BRANCH,
 * level d covers BRANCH^(d+1) elements across BRANCH top-level Fragment slots
 * of size BRANCH^d each, keeping every element's Fragment path independent of
 * total sibling count (zero remounts as siblings grow) and bounding per-update
 * newly allocated child-array slots to O(BRANCH * log_BRANCH(N)). */
export const BRANCH_FACTOR = 8;

const CONTAINER_MEMO_THRESHOLD = 4;

export interface StreamProjectorOptions extends OutputOptions {
  tagSide?: string;
}

export interface StreamProjector {
  project(ast: MathMLNode): ReactElement;
}

interface MultiKeyEntry {
  el: ReactElement;
  createdGen: number;
  usedGen: number;
}

interface MultiKeyCache {
  readonly key: null;
  primary: ReactElement;
  primaryCreatedGen: number;
  primaryUsedGen: number;
  others: Map<string, MultiKeyEntry>;
}

type ReactCacheEntry = ReactElement | MultiKeyCache;

function isMultiKeyCache(entry: ReactCacheEntry): entry is MultiKeyCache {
  return entry.key === null;
}

interface ContainerProjectMemo {
  kind: string;
  children: readonly MathMLNode[];
  keys: string[];
  keyStarts: number[];
  keyOrds: number[];
  usedKeys: UsedKeySet;
  projected: ReactNode[];
  topForest: ReactNode[] | null;
  ownerEl: ReactElement | null;
  lastGen: number;
  multiKeyEpoch: number;
}

function updateLevel(
  items: ReactNode[],
  start: number,
  end: number,
  level: number,
  stride: number,
  prevEl: ReactElement | undefined,
  dirtyLo: number,
  dirtyHi: number,
  oldLen: number,
  sameLen: boolean,
): ReactElement {
  const slotEnd = start + (level === 1 ? BRANCH_FACTOR : stride * BRANCH_FACTOR);
  const prevEnd = oldLen < slotEnd ? oldLen : slotEnd;
  if (prevEl !== undefined && prevEnd === end && (end <= dirtyLo || (sameLen && start >= dirtyHi))) {
    return prevEl;
  }
  if (level === 1) {
    const sliceLen = end - start;
    const slice = new Array<ReactNode>(sliceLen);
    for (let k = 0; k < sliceLen; k++) slice[k] = items[start + k];
    return createJsxs(Fragment, {children: slice}, prevEl !== undefined ? prevEl.key! : `f:1:${start}`);
  }
  const subCount = Math.ceil((end - start) / stride);
  const subStride = stride / BRANCH_FACTOR;
  const prevSubs = prevEl !== undefined ? (prevEl.props as {children: ReactElement[]}).children : undefined;
  const subs = new Array<ReactElement>(subCount);
  for (let k = 0; k < subCount; k++) {
    const lo = start + k * stride;
    const hi = lo + stride < end ? lo + stride : end;
    const prevSub = prevSubs !== undefined && k < prevSubs.length ? prevSubs[k] : undefined;
    subs[k] = updateLevel(items, lo, hi, level - 1, subStride, prevSub, dirtyLo, dirtyHi, oldLen, sameLen);
  }
  return createJsxs(Fragment, {children: subs}, prevEl !== undefined ? prevEl.key! : `f:${level}:${start}`);
}

function updateForest(
  items: ReactNode[],
  len: number,
  prevTop: ReactNode[] | null,
  oldLen: number,
  dirtyLo: number,
  dirtyHi: number,
): ReactNode[] {
  const sameLen = oldLen === len;
  if (sameLen && dirtyLo >= dirtyHi && prevTop !== null) {
    return prevTop;
  }
  if (len <= BRANCH_FACTOR) {
    const flat = new Array<ReactNode>(len);
    for (let i = 0; i < len; i++) flat[i] = items[i];
    return flat;
  }
  const top: ReactNode[] = [];
  for (let i = 0; i < BRANCH_FACTOR; i++) top.push(items[i]);
  let offset = BRANCH_FACTOR;
  let level = 1;
  let slotSize = BRANCH_FACTOR;
  let topIdx = BRANCH_FACTOR;
  const hasPrevForest = prevTop !== null && oldLen > BRANCH_FACTOR;
  while (offset < len) {
    const levelLimit = offset + BRANCH_FACTOR * slotSize;
    const endOfLevel = len < levelLimit ? len : levelLimit;
    const subStride = slotSize / BRANCH_FACTOR;
    for (let pos = offset; pos < endOfLevel; pos += slotSize, topIdx++) {
      const hi = pos + slotSize < endOfLevel ? pos + slotSize : endOfLevel;
      const prevEl = hasPrevForest && topIdx < prevTop.length ? (prevTop[topIdx] as ReactElement) : undefined;
      top.push(updateLevel(items, pos, hi, level, subStride, prevEl, dirtyLo, dirtyHi, oldLen, sameLen));
    }
    offset = endOfLevel;
    level++;
    slotSize *= BRANCH_FACTOR;
  }
  return top;
}

function hasSmallKey(keys: string[], len: number, candidate: string): boolean {
  for (let i = 0; i < len; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

/** Incremental AST -> MathML lowering + React element projector for streaming.
 * Relies on persistent path-copying AST versions: unchanged subtrees arrive as
 * the same JS object references and yield === React elements, while long
 * sibling arrays reuse unchanged prefix/suffix keys, elements, and keyed Fragments
 * in O(changed + log N) without extra DOM nodes. */
export function createProjector(options: StreamProjectorOptions = {}): StreamProjector {
  const lowerer = createOutputLowerer(options);
  let reactCache = new Map<MathMLNode, ReactCacheEntry>();
  let containerMemo = new Map<MathMLNode, ContainerProjectMemo>();
  const anchorCache = new WeakMap<MathMLNode, number>();
  let prevRootEl: ReactElement | null = null;
  let prevLiveEls: Set<ReactElement> | null = null;
  const curStepFresh: ReactElement[] = [];
  let curStepEls: Set<ReactElement> | null = null;
  let projectGen = 0;
  let multiKeyEpoch = 0;
  let sweepThreshold = 2048;

  function hasCachedReact(node: MathMLNode): boolean {
    return reactCache.has(node);
  }

  function getPrevLiveElements(): Set<ReactElement> | null {
    if (prevRootEl === null) return null;
    if (prevLiveEls !== null) return prevLiveEls;
    const set = new Set<ReactElement>();
    const walkStack: unknown[] = [prevRootEl];
    while (walkStack.length > 0) {
      const cur = walkStack.pop();
      if (Array.isArray(cur)) {
        for (let i = 0; i < cur.length; i++) walkStack.push(cur[i]);
      } else if (cur !== null && typeof cur === 'object' && 'type' in cur && 'props' in cur) {
        const el = cur as ReactElement;
        if (el.type !== Fragment) {
          if (set.has(el)) continue;
          set.add(el);
        }
        const c = (el.props as {children?: unknown}).children;
        if (c !== undefined) walkStack.push(c);
      }
    }
    prevLiveEls = set;
    return set;
  }

  function isStaleDeadContainerEl(el: ReactElement): boolean {
    if (prevRootEl === null) return false;
    if (curStepFresh.length > 0) {
      if (curStepEls === null) curStepEls = new Set(curStepFresh);
      if (curStepEls.has(el)) return false;
    }
    return !getPrevLiveElements()!.has(el);
  }

  function isStaleDeadContainer(node: MathMLNode, el: ReactElement): boolean {
    if (multiKeyEpoch === 0 || node.children.length === 0 || prevRootEl === null) return false;
    return isStaleDeadContainerEl(el);
  }

  function isMemoLive(m: ContainerProjectMemo): boolean {
    if (m.lastGen === projectGen - 1) return true;
    if (m.lastGen >= projectGen) return false;
    return prevRootEl !== null && m.ownerEl !== null && getPrevLiveElements()!.has(m.ownerEl);
  }

  function hasLiveCachedElement(cached: ReactCacheEntry, liveEls: Set<ReactElement>): boolean {
    if (!isMultiKeyCache(cached)) return liveEls.has(cached);
    if (liveEls.has(cached.primary)) return true;
    for (const alt of cached.others.values()) {
      if (liveEls.has(alt.el)) return true;
    }
    return false;
  }

  function touchMultiKeyUsedGen(cached: ReactCacheEntry, el: ReactElement): void {
    if (!isMultiKeyCache(cached)) return;
    if (cached.primary === el) {
      cached.primaryUsedGen = projectGen;
      return;
    }
    const alt = cached.others.get(el.key!);
    if (alt !== undefined) alt.usedGen = projectGen;
  }

  /** Maximum-cardinality bipartite matching (iterative BFS augmenting paths) between
   * Step-(t-1)-live child occurrences in `[lo, hi)` and their Step-(t-1) keys.
   * Only invoked on the rare path where greedy Pass 1 leaves some live child unmatched. */
  function matchLiveKeys(
    kids: readonly MathMLNode[],
    lo: number,
    hi: number,
    liveEls: Set<ReactElement>,
    blockedUsed: UsedKeySet | null,
  ): {slots: number[]; matchEl: (ReactElement | null)[]} {
    const slots: number[] = [];
    const edges: ReactElement[][] = [];
    const edgeKeyIds: number[][] = [];
    const keyToId = new Map<string, number>();
    let numKeys = 0;
    const keyIdOf = (k: string): number => {
      let id = keyToId.get(k);
      if (id === undefined) {
        id = numKeys++;
        keyToId.set(k, id);
      }
      return id;
    };

    for (let i = lo; i < hi; i++) {
      const child = kids[i];
      if (child.kind === '#text') continue;
      const cached = reactCache.get(child);
      if (cached === undefined) continue;
      let candEls: ReactElement[] | null = null;
      if (!isMultiKeyCache(cached)) {
        if (liveEls.has(cached)) {
          const k = cached.key!;
          if (blockedUsed !== null) {
            parseKeyParts(k);
            if (!usedHasKey(blockedUsed, parsedKeyStart, parsedKeyOrd)) candEls = [cached];
          } else {
            candEls = [cached];
          }
        }
      } else {
        let list: {el: ReactElement; gen: number; isPrimary: boolean}[] | null = null;
        if (liveEls.has(cached.primary)) {
          const pk = cached.primary.key!;
          let ok = true;
          if (blockedUsed !== null) {
            parseKeyParts(pk);
            ok = !usedHasKey(blockedUsed, parsedKeyStart, parsedKeyOrd);
          }
          if (ok) list = [{el: cached.primary, gen: cached.primaryUsedGen, isPrimary: true}];
        }
        for (const [altKey, alt] of cached.others) {
          if (!liveEls.has(alt.el)) continue;
          if (blockedUsed !== null) {
            parseKeyParts(altKey);
            if (usedHasKey(blockedUsed, parsedKeyStart, parsedKeyOrd)) continue;
          }
          if (list === null) list = [];
          list.push({el: alt.el, gen: alt.usedGen, isPrimary: false});
        }
        if (list !== null) {
          if (list.length > 1) {
            list.sort((a, b) => (b.gen - a.gen) || ((b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0)));
          }
          candEls = new Array<ReactElement>(list.length);
          for (let j = 0; j < list.length; j++) candEls[j] = list[j].el;
        }
      }
      if (candEls !== null) {
        const kIds = new Array<number>(candEls.length);
        for (let j = 0; j < candEls.length; j++) kIds[j] = keyIdOf(candEls[j].key!);
        slots.push(i);
        edges.push(candEls);
        edgeKeyIds.push(kIds);
      }
    }

    const numSlots = slots.length;
    const matchEl = new Array<ReactElement | null>(numSlots).fill(null);
    if (numSlots === 0) return {slots, matchEl};

    const matchL = new Int32Array(numSlots).fill(-1);
    const matchR = new Int32Array(numKeys).fill(-1);
    const visited = new Int32Array(numKeys);
    const parentR = new Int32Array(numKeys);
    const parentEdgeIdx = new Int32Array(numKeys);
    const queue = new Int32Array(numSlots);
    let visitTag = 0;

    for (let u0 = 0; u0 < numSlots; u0++) {
      const e0 = edges[u0];
      const k0 = edgeKeyIds[u0];
      let matchedDirect = false;
      for (let e = 0; e < k0.length; e++) {
        const k = k0[e];
        if (matchR[k] === -1) {
          matchR[k] = u0;
          matchL[u0] = k;
          matchEl[u0] = e0[e];
          matchedDirect = true;
          break;
        }
      }
      if (matchedDirect) continue;

      visitTag++;
      let qHead = 0;
      let qTail = 0;
      queue[qTail++] = u0;
      let foundK = -1;
      while (qHead < qTail && foundK === -1) {
        const u = queue[qHead++];
        const uKeys = edgeKeyIds[u];
        for (let e = 0; e < uKeys.length; e++) {
          const k = uKeys[e];
          if (visited[k] === visitTag) continue;
          visited[k] = visitTag;
          parentR[k] = u;
          parentEdgeIdx[k] = e;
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
          matchEl[prevU] = edges[prevU][parentEdgeIdx[curK]];
          curK = prevK;
        }
      }
    }

    return {slots, matchEl};
  }

  function getCachedReact(node: MathMLNode, key: string): ReactElement | undefined {
    const slot = reactCache.get(node);
    if (slot === undefined) return undefined;
    if (!isMultiKeyCache(slot)) {
      if (slot.key !== key) return undefined;
      return isStaleDeadContainer(node, slot) ? undefined : slot;
    }
    if (slot.primary.key === key) {
      if (isStaleDeadContainer(node, slot.primary)) return undefined;
      slot.primaryUsedGen = projectGen;
      return slot.primary;
    }
    const alt = slot.others.get(key);
    if (alt !== undefined) {
      if (isStaleDeadContainer(node, alt.el)) return undefined;
      alt.usedGen = projectGen;
      return alt.el;
    }
    return undefined;
  }

  function pickMostRecentMultiKey(cached: MultiKeyCache, skipDeadContainer = false): ReactElement | undefined {
    const liveEls = prevRootEl !== null ? getPrevLiveElements() : null;
    let bestEl: ReactElement | undefined;
    let bestTier = -1;
    let bestGen = -1;
    let bestAlt: MultiKeyEntry | null = null;
    if (!skipDeadContainer || !isStaleDeadContainerEl(cached.primary)) {
      bestEl = cached.primary;
      bestTier = (liveEls !== null && liveEls.has(cached.primary))
        ? 2
        : (cached.primaryCreatedGen < projectGen ? 1 : 0);
      bestGen = cached.primaryUsedGen;
    }
    for (const alt of cached.others.values()) {
      if (skipDeadContainer && isStaleDeadContainerEl(alt.el)) continue;
      const tier = (liveEls !== null && liveEls.has(alt.el))
        ? 2
        : (alt.createdGen < projectGen ? 1 : 0);
      if (tier > bestTier || (tier === bestTier && alt.usedGen > bestGen)) {
        bestTier = tier;
        bestGen = alt.usedGen;
        bestEl = alt.el;
        bestAlt = alt;
      }
    }
    if (bestEl === undefined) return undefined;
    if (bestAlt !== null) bestAlt.usedGen = projectGen;
    else cached.primaryUsedGen = projectGen;
    return bestEl;
  }

  let lastMultiKeyDegraded = false;

  function pickBestMultiKeyRange(
    cached: MultiKeyCache,
    used: UsedKeySet,
    undoLog: (MultiKeyCache | MultiKeyEntry | number)[] | null,
    skipDeadContainer: boolean,
  ): ReactElement | undefined {
    const liveEls = prevRootEl !== null ? getPrevLiveElements() : null;
    let bestEl: ReactElement | undefined;
    let bestTier = -1;
    let bestGen = -1;
    let bestStart = 0;
    let bestOrd = 0;
    let bestAlt: MultiKeyEntry | null = null;
    let topTier = -1;
    let topGen = -1;
    if (!skipDeadContainer || !isStaleDeadContainerEl(cached.primary)) {
      const pTier = (liveEls !== null && liveEls.has(cached.primary))
        ? 2
        : (cached.primaryCreatedGen < projectGen ? 1 : 0);
      topTier = pTier;
      topGen = cached.primaryUsedGen;
      const primaryKey = cached.primary.key!;
      parseKeyParts(primaryKey);
      if (!usedHasKey(used, parsedKeyStart, parsedKeyOrd)) {
        bestEl = cached.primary;
        bestTier = pTier;
        bestGen = cached.primaryUsedGen;
        bestStart = parsedKeyStart;
        bestOrd = parsedKeyOrd;
      }
    }
    for (const [altKey, alt] of cached.others) {
      if (skipDeadContainer && isStaleDeadContainerEl(alt.el)) continue;
      const tier = (liveEls !== null && liveEls.has(alt.el))
        ? 2
        : (alt.createdGen < projectGen ? 1 : 0);
      if (tier > topTier || (tier === topTier && alt.usedGen > topGen)) {
        topTier = tier;
        topGen = alt.usedGen;
      }
      if (tier < bestTier || (tier === bestTier && alt.usedGen <= bestGen)) continue;
      parseKeyParts(altKey);
      if (!usedHasKey(used, parsedKeyStart, parsedKeyOrd)) {
        bestEl = alt.el;
        bestTier = tier;
        bestGen = alt.usedGen;
        bestStart = parsedKeyStart;
        bestOrd = parsedKeyOrd;
        bestAlt = alt;
      }
    }
    lastMultiKeyDegraded = topTier >= 0 && (bestEl === undefined || bestTier < topTier || (bestTier === topTier && bestGen < topGen));
    if (bestEl === undefined) return undefined;
    parsedKeyStart = bestStart;
    parsedKeyOrd = bestOrd;
    usedAddKey(used, bestStart, bestOrd);
    if (bestAlt !== null) {
      if (undoLog !== null) undoLog.push(bestAlt, bestAlt.usedGen);
      bestAlt.usedGen = projectGen;
    } else {
      if (undoLog !== null) undoLog.push(cached, cached.primaryUsedGen);
      cached.primaryUsedGen = projectGen;
    }
    return bestEl;
  }

  function pickBestMultiKeySmall(
    cached: MultiKeyCache,
    keys: string[],
    limit: number,
    undoLog: (MultiKeyCache | MultiKeyEntry | number)[] | null,
    skipDeadContainer: boolean,
  ): ReactElement | undefined {
    const liveEls = prevRootEl !== null ? getPrevLiveElements() : null;
    let bestEl: ReactElement | undefined;
    let bestTier = -1;
    let bestGen = -1;
    let bestAlt: MultiKeyEntry | null = null;
    let topTier = -1;
    let topGen = -1;
    if (!skipDeadContainer || !isStaleDeadContainerEl(cached.primary)) {
      const pTier = (liveEls !== null && liveEls.has(cached.primary))
        ? 2
        : (cached.primaryCreatedGen < projectGen ? 1 : 0);
      topTier = pTier;
      topGen = cached.primaryUsedGen;
      const primaryKey = cached.primary.key!;
      if (!hasSmallKey(keys, limit, primaryKey)) {
        bestEl = cached.primary;
        bestTier = pTier;
        bestGen = cached.primaryUsedGen;
      }
    }
    for (const [altKey, alt] of cached.others) {
      if (skipDeadContainer && isStaleDeadContainerEl(alt.el)) continue;
      const tier = (liveEls !== null && liveEls.has(alt.el))
        ? 2
        : (alt.createdGen < projectGen ? 1 : 0);
      if (tier > topTier || (tier === topTier && alt.usedGen > topGen)) {
        topTier = tier;
        topGen = alt.usedGen;
      }
      if (tier < bestTier || (tier === bestTier && alt.usedGen <= bestGen)) continue;
      if (!hasSmallKey(keys, limit, altKey)) {
        bestEl = alt.el;
        bestTier = tier;
        bestGen = alt.usedGen;
        bestAlt = alt;
      }
    }
    lastMultiKeyDegraded = topTier >= 0 && (bestEl === undefined || bestTier < topTier || (bestTier === topTier && bestGen < topGen));
    if (bestEl === undefined) return undefined;
    if (bestAlt !== null) {
      if (undoLog !== null) undoLog.push(bestAlt, bestAlt.usedGen);
      bestAlt.usedGen = projectGen;
    } else {
      if (undoLog !== null) undoLog.push(cached, cached.primaryUsedGen);
      cached.primaryUsedGen = projectGen;
    }
    return bestEl;
  }

  function restoreMultiKeyUndo(undoLog: (MultiKeyCache | MultiKeyEntry | number)[] | null): void {
    if (undoLog === null) return;
    for (let u = undoLog.length - 2; u >= 0; u -= 2) {
      const target = undoLog[u] as MultiKeyCache | MultiKeyEntry;
      const prevG = undoLog[u + 1] as number;
      if ('primary' in target) target.primaryUsedGen = prevG;
      else target.usedGen = prevG;
    }
  }

  function setCachedReact(node: MathMLNode, key: string, element: ReactElement, prevUsedThisGen = false): void {
    const slot = reactCache.get(node);
    if (slot === undefined) {
      reactCache.set(node, element);
      return;
    }
    if (!isMultiKeyCache(slot)) {
      if (slot.key === key) {
        reactCache.set(node, element);
        return;
      }
      multiKeyEpoch++;
      const others = new Map<string, MultiKeyEntry>();
      others.set(key, {el: element, createdGen: projectGen, usedGen: projectGen});
      const prevGen = prevUsedThisGen ? projectGen : projectGen - 1;
      reactCache.set(node, {
        key: null,
        primary: slot,
        primaryCreatedGen: prevGen,
        primaryUsedGen: prevGen,
        others,
      });
      return;
    }
    if (slot.primary.key === key) {
      slot.primary = element;
      slot.primaryCreatedGen = projectGen;
      slot.primaryUsedGen = projectGen;
      return;
    }
    multiKeyEpoch++;
    slot.others.set(key, {el: element, createdGen: projectGen, usedGen: projectGen});
  }

  function promoteDuplicateInRange(
    children: readonly MathMLNode[],
    projected: ReactNode[],
    lo: number,
    curIdx: number,
    child: MathMLNode,
    key: string,
    element: ReactElement,
  ): void {
    multiKeyEpoch++;
    for (let j = lo; j < curIdx; j++) {
      if (children[j] === child) {
        const prevEl = projected[j] as ReactElement;
        if (prevEl.key === key) {
          reactCache.set(child, element);
        } else {
          const others = new Map<string, MultiKeyEntry>();
          others.set(key, {el: element, createdGen: projectGen, usedGen: projectGen});
          reactCache.set(child, {
            key: null,
            primary: prevEl,
            primaryCreatedGen: projectGen,
            primaryUsedGen: projectGen,
            others,
          });
        }
        return;
      }
    }
    reactCache.set(child, element);
  }

  /** Assign keys for `[lo, hi)` and project `#text`, cached hits, and fresh leaves inline.
   * Returns the index of the first unresolved non-leaf child, or -1 if all children are resolved. */
  function assignAndProjectRange(
    children: readonly MathMLNode[],
    keys: string[],
    keyStarts: number[],
    keyOrds: number[],
    projected: ReactNode[],
    used: UsedKeySet,
    lo: number,
    hi: number,
    prevValidLen: number,
    fencedInner: boolean,
  ): number {
    const len = children.length;
    let remaining = 0;
    let hadCollidedCache = false;
    let firstCollisionIdx = -1;
    let hadDegradedMultiKey = false;
    let multiUndo: (MultiKeyCache | MultiKeyEntry | number)[] | null = null;
    for (let i = lo; i < hi; i++) {
      const child = children[i];
      if (child.kind === '#text') {
        keys[i] = '';
        keyStarts[i] = 0;
        keyOrds[i] = ORD_TEXT;
        projected[i] = child.text;
        continue;
      }
      const cached = reactCache.get(child);
      if (cached !== undefined) {
        if (!isMultiKeyCache(cached)) {
          if (!isStaleDeadContainer(child, cached)) {
            const primaryKey = cached.key!;
            parseKeyParts(primaryKey);
            if (!usedHasKey(used, parsedKeyStart, parsedKeyOrd)) {
              keys[i] = primaryKey;
              keyStarts[i] = parsedKeyStart;
              keyOrds[i] = parsedKeyOrd;
              usedAddKey(used, parsedKeyStart, parsedKeyOrd);
              projected[i] = cached;
              continue;
            }
            hadCollidedCache = true;
            if (firstCollisionIdx === -1) firstCollisionIdx = i;
          }
        } else {
          if (multiUndo === null) multiUndo = [];
          const skipDead = child.children.length > 0 && prevRootEl !== null;
          const picked = pickBestMultiKeyRange(cached, used, multiUndo, skipDead);
          if (picked !== undefined) {
            if (lastMultiKeyDegraded) {
              hadDegradedMultiKey = true;
              if (firstCollisionIdx === -1) firstCollisionIdx = i;
            }
            keys[i] = picked.key!;
            keyStarts[i] = parsedKeyStart;
            keyOrds[i] = parsedKeyOrd;
            projected[i] = picked;
            continue;
          }
          if (!skipDead || lastMultiKeyDegraded) {
            hadCollidedCache = true;
            if (firstCollisionIdx === -1) firstCollisionIdx = i;
          }
        }
      }
      projected[i] = null;
      remaining++;
    }
    if ((firstCollisionIdx !== -1 || hadDegradedMultiKey) && prevRootEl !== null) {
      const liveEls = getPrevLiveElements()!;
      let needsLiveMatching = false;
      for (let j = lo; j < hi; j++) {
        const cj = children[j];
        if (cj.kind === '#text') continue;
        const pEl = projected[j];
        if (pEl !== null && liveEls.has(pEl as ReactElement)) continue;
        const c = reactCache.get(cj);
        if (c !== undefined && hasLiveCachedElement(c, liveEls)) {
          needsLiveMatching = true;
          break;
        }
      }
      if (needsLiveMatching) {
        restoreMultiKeyUndo(multiUndo);
        if (lo === 0 && hi === len) {
          used.byStart.clear();
          used.fenceOpen = false;
          used.fenceClose = false;
        } else {
          for (let j = hi - 1; j >= lo; j--) {
            if (projected[j] !== null && children[j].kind !== '#text') {
              deleteRangeFromUsed(used, keyStarts, keyOrds, j, j + 1);
            }
          }
        }
        for (let j = lo; j < hi; j++) {
          if (children[j].kind === '#text') {
            keys[j] = '';
            keyStarts[j] = 0;
            keyOrds[j] = ORD_TEXT;
            projected[j] = children[j].text;
          } else {
            projected[j] = null;
          }
        }
        prevValidLen = 0;
        remaining = 0;
        // Subpass 1a: maximum bipartite matching over Step-(t-1)-live occurrences and their Step-(t-1) keys.
        const blockedUsed = (lo === 0 && hi === len) ? null : used;
        const {slots, matchEl} = matchLiveKeys(children, lo, hi, liveEls, blockedUsed);
        for (let u = 0; u < slots.length; u++) {
          const el = matchEl[u];
          if (el === null) continue;
          const idx = slots[u];
          const k = el.key!;
          parseKeyParts(k);
          keys[idx] = k;
          keyStarts[idx] = parsedKeyStart;
          keyOrds[idx] = parsedKeyOrd;
          usedAddKey(used, parsedKeyStart, parsedKeyOrd);
          projected[idx] = el;
          const c = reactCache.get(children[idx]);
          if (c !== undefined) touchMultiKeyUsedGen(c, el);
        }
        // Subpass 1b: remaining slots may reuse older/resurrected cached elements if keys are free
        // (skipping dead cached containers when multiKeyEpoch > 0).
        for (let i = lo; i < hi; i++) {
          if (projected[i] !== null) continue;
          const child = children[i];
          const cached = reactCache.get(child);
          if (cached !== undefined) {
            if (!isMultiKeyCache(cached)) {
              if (!isStaleDeadContainer(child, cached)) {
                const primaryKey = cached.key!;
                parseKeyParts(primaryKey);
                if (!usedHasKey(used, parsedKeyStart, parsedKeyOrd)) {
                  keys[i] = primaryKey;
                  keyStarts[i] = parsedKeyStart;
                  keyOrds[i] = parsedKeyOrd;
                  usedAddKey(used, parsedKeyStart, parsedKeyOrd);
                  projected[i] = cached;
                  continue;
                }
                hadCollidedCache = true;
              }
            } else {
              const skipDead = child.children.length > 0;
              const picked = pickBestMultiKeyRange(cached, used, null, skipDead);
              if (picked !== undefined) {
                keys[i] = picked.key!;
                keyStarts[i] = parsedKeyStart;
                keyOrds[i] = parsedKeyOrd;
                projected[i] = picked;
                continue;
              }
              hadCollidedCache = true;
            }
          }
          remaining++;
        }
      }
    }
    if (remaining === 0) return -1;

    const byStart = used.byStart;
    let runStart = 0;
    let runCount = -1;
    let firstUnresolved = -1;
    if (!fencedInner && !hadCollidedCache && remaining === hi - lo) {
      for (let i = lo; i < hi; i++) {
        const child = children[i];
        const isLeaf = !child.children.length;
        const start = (isLeaf && (child.kind !== 'mo' || child.text !== '\u2061'))
          ? child.start
          : freshSiblingStart(children, i, anchorCache, hasCachedReact);
        let ord: number;
        if (runCount >= 0 && start === runStart) {
          ord = runCount++;
        } else {
          if (runCount >= 0) {
            byStart.set(runStart, runCount);
            runCount = -1;
          }
          const v = byStart.get(start);
          if (v === undefined) {
            ord = 0;
            runStart = start;
            runCount = 1;
          } else if (typeof v === 'number') {
            ord = v;
            runStart = start;
            runCount = v + 1;
          } else {
            ord = 0;
            while (v.has(ord)) ord++;
            v.add(ord);
          }
        }
        let key: string;
        if (i < prevValidLen && keyStarts[i] === start && keyOrds[i] === ord) {
          key = keys[i];
        } else {
          key = ord === 0 ? String(start) : `${start}:${ord}`;
          keys[i] = key;
          keyStarts[i] = start;
          keyOrds[i] = ord;
        }
        if (isLeaf) {
          const element = makeLeafElement(child, key);
          if (hadCollidedCache) {
            let dupEarlier = false;
            for (let j = 0; j < i; j++) {
              if (children[j] === child) { dupEarlier = true; break; }
            }
            setCachedReact(child, key, element, dupEarlier);
          } else {
            const prevSize = reactCache.size;
            reactCache.set(child, element);
            if (reactCache.size === prevSize) {
              promoteDuplicateInRange(children, projected, lo, i, child, key, element);
              hadCollidedCache = true;
            }
          }
          projected[i] = element;
        } else if (firstUnresolved === -1) {
          firstUnresolved = i;
        }
      }
      if (runCount >= 0) byStart.set(runStart, runCount);
      return firstUnresolved;
    }

    for (let i = lo; i < hi; i++) {
      if (projected[i] !== null) continue;
      const child = children[i];
      let key: string;
      if (fencedInner && i === 0 && !used.fenceOpen) {
        key = 'fence:open';
        keys[0] = key;
        keyStarts[0] = 0;
        keyOrds[0] = ORD_FENCE_OPEN;
        used.fenceOpen = true;
      } else if (fencedInner && i === len - 1 && !used.fenceClose) {
        key = 'fence:close';
        keys[i] = key;
        keyStarts[i] = 0;
        keyOrds[i] = ORD_FENCE_CLOSE;
        used.fenceClose = true;
      } else {
        const start = (!child.children.length && (child.kind !== 'mo' || child.text !== '\u2061'))
          ? child.start
          : freshSiblingStart(children, i, anchorCache, hasCachedReact);
        let ord: number;
        if (runCount >= 0 && start === runStart) {
          ord = runCount++;
        } else {
          if (runCount >= 0) {
            byStart.set(runStart, runCount);
            runCount = -1;
          }
          const v = byStart.get(start);
          if (v === undefined) {
            ord = 0;
            runStart = start;
            runCount = 1;
          } else if (typeof v === 'number') {
            ord = v;
            runStart = start;
            runCount = v + 1;
          } else {
            ord = 0;
            while (v.has(ord)) ord++;
            v.add(ord);
          }
        }
        if (i < prevValidLen && keyStarts[i] === start && keyOrds[i] === ord) {
          key = keys[i];
        } else {
          key = ord === 0 ? String(start) : `${start}:${ord}`;
          keys[i] = key;
          keyStarts[i] = start;
          keyOrds[i] = ord;
        }
      }
      if (!child.children.length) {
        const element = makeLeafElement(child, key);
        if (hadCollidedCache) {
          let dupEarlier = false;
          for (let j = 0; j < i; j++) {
            if (children[j] === child) { dupEarlier = true; break; }
          }
          setCachedReact(child, key, element, dupEarlier);
        } else {
          const prevSize = reactCache.size;
          reactCache.set(child, element);
          if (reactCache.size === prevSize) {
            promoteDuplicateInRange(children, projected, lo, i, child, key, element);
            hadCollidedCache = true;
          }
        }
        projected[i] = element;
      } else if (firstUnresolved === -1) {
        firstUnresolved = i;
      }
    }
    if (runCount >= 0) byStart.set(runStart, runCount);
    return firstUnresolved;
  }

  function assignAndProjectSmall(
    node: MathMLNode,
    kids: readonly MathMLNode[],
    keys: string[],
    projected: ReactNode[],
  ): number {
    const len = kids.length;
    if (len === 1) {
      const child = kids[0];
      if (child.kind === '#text') {
        keys[0] = '';
        projected[0] = child.text;
        return -1;
      }
      const cached = reactCache.get(child);
      if (cached !== undefined) {
        const el = isMultiKeyCache(cached)
          ? pickMostRecentMultiKey(cached, child.children.length > 0 && prevRootEl !== null)
          : (isStaleDeadContainer(child, cached) ? undefined : cached);
        if (el !== undefined) {
          keys[0] = el.key!;
          projected[0] = el;
          return -1;
        }
      }
      const start = !child.children.length ? child.start : freshAnchorStart(child, anchorCache, hasCachedReact);
      const key = String(start);
      keys[0] = key;
      if (!child.children.length) {
        const element = makeLeafElement(child, key);
        reactCache.set(child, element);
        projected[0] = element;
        return -1;
      }
      projected[0] = null;
      return 0;
    }

    let remaining = 0;
    let firstCollisionIdx = -1;
    let hadDegradedMultiKey = false;
    let multiUndo: (MultiKeyCache | MultiKeyEntry | number)[] | null = null;
    for (let i = 0; i < len; i++) {
      const child = kids[i];
      if (child.kind === '#text') {
        keys[i] = '';
        projected[i] = child.text;
        continue;
      }
      const cached = reactCache.get(child);
      if (cached !== undefined) {
        if (!isMultiKeyCache(cached)) {
          if (!isStaleDeadContainer(child, cached)) {
            const primaryKey = cached.key!;
            if (!hasSmallKey(keys, i, primaryKey)) {
              keys[i] = primaryKey;
              projected[i] = cached;
              continue;
            }
            if (firstCollisionIdx === -1) firstCollisionIdx = i;
          }
        } else {
          if (multiUndo === null) multiUndo = [];
          const skipDead = child.children.length > 0 && prevRootEl !== null;
          const picked = pickBestMultiKeySmall(cached, keys, i, multiUndo, skipDead);
          if (picked !== undefined) {
            if (lastMultiKeyDegraded) {
              hadDegradedMultiKey = true;
              if (firstCollisionIdx === -1) firstCollisionIdx = i;
            }
            keys[i] = picked.key!;
            projected[i] = picked;
            continue;
          }
          if (!skipDead || lastMultiKeyDegraded) {
            if (firstCollisionIdx === -1) firstCollisionIdx = i;
          }
        }
      }
      keys[i] = '';
      projected[i] = null;
      remaining++;
    }
    if ((firstCollisionIdx !== -1 || hadDegradedMultiKey) && prevRootEl !== null) {
      const liveEls = getPrevLiveElements()!;
      let needsLiveMatching = false;
      for (let j = 0; j < len; j++) {
        const cj = kids[j];
        if (cj.kind === '#text') continue;
        const pEl = projected[j];
        if (pEl !== null && liveEls.has(pEl as ReactElement)) continue;
        const c = reactCache.get(cj);
        if (c !== undefined && hasLiveCachedElement(c, liveEls)) {
          needsLiveMatching = true;
          break;
        }
      }
      if (needsLiveMatching) {
        restoreMultiKeyUndo(multiUndo);
        for (let j = 0; j < len; j++) {
          if (kids[j].kind === '#text') {
            keys[j] = '';
            projected[j] = kids[j].text;
          } else {
            keys[j] = '';
            projected[j] = null;
          }
        }
        remaining = 0;
        const {slots, matchEl} = matchLiveKeys(kids, 0, len, liveEls, null);
        for (let u = 0; u < slots.length; u++) {
          const el = matchEl[u];
          if (el === null) continue;
          const idx = slots[u];
          keys[idx] = el.key!;
          projected[idx] = el;
          const c = reactCache.get(kids[idx]);
          if (c !== undefined) touchMultiKeyUsedGen(c, el);
        }
        for (let i = 0; i < len; i++) {
          if (projected[i] !== null) continue;
          const child = kids[i];
          const cached = reactCache.get(child);
          if (cached !== undefined) {
            if (!isMultiKeyCache(cached)) {
              if (!isStaleDeadContainer(child, cached)) {
                const primaryKey = cached.key!;
                if (!hasSmallKey(keys, len, primaryKey)) {
                  keys[i] = primaryKey;
                  projected[i] = cached;
                  continue;
                }
              }
            } else {
              const skipDead = child.children.length > 0;
              const picked = pickBestMultiKeySmall(cached, keys, len, null, skipDead);
              if (picked !== undefined) {
                keys[i] = picked.key!;
                projected[i] = picked;
                continue;
              }
            }
          }
          remaining++;
        }
      }
    }
    if (remaining === 0) return -1;

    const fencedInner = isFencedInnerRow(node, kids);
    let firstUnresolved = -1;
    for (let i = 0; i < len; i++) {
      if (projected[i] !== null) continue;
      const child = kids[i];
      let key: string;
      if (fencedInner && i === 0 && !hasSmallKey(keys, len, 'fence:open')) {
        key = 'fence:open';
      } else if (fencedInner && i === len - 1 && !hasSmallKey(keys, len, 'fence:close')) {
        key = 'fence:close';
      } else {
        const start = (!child.children.length && (child.kind !== 'mo' || child.text !== '\u2061'))
          ? child.start
          : freshSiblingStart(kids, i, anchorCache, hasCachedReact);
        const base = String(start);
        if (!hasSmallKey(keys, len, base)) {
          key = base;
        } else {
          let ord = 1;
          key = `${start}:1`;
          while (hasSmallKey(keys, len, key)) {
            ord++;
            key = `${start}:${ord}`;
          }
        }
      }
      keys[i] = key;
      if (!child.children.length) {
        const element = makeLeafElement(child, key);
        let dupEarlier = false;
        for (let j = 0; j < i; j++) {
          if (kids[j] === child) { dupEarlier = true; break; }
        }
        setCachedReact(child, key, element, dupEarlier);
        projected[i] = element;
      } else if (firstUnresolved === -1) {
        firstUnresolved = i;
      }
    }
    return firstUnresolved;
  }

  type ProjectFrame = {
    node: MathMLNode;
    key: string;
    childKeys: string[];
    nextIndex: number;
    endIndex: number;
    dirtyLo: number;
    dirtyHi: number;
    projectedChildren: ReactNode[];
    parentSlot: number;
    memo: ContainerProjectMemo | null;
    prevTop: ReactNode[] | null;
    prevLen: number;
    anchorChanged: boolean;
    branchAnchorChanged: boolean;
    oldAnchor: MathMLNode | undefined;
    oldBranchAnchor: MathMLNode | undefined;
  };

  function finalizeContainer(
    stack: ProjectFrame[],
    node: MathMLNode,
    key: string,
    parentSlot: number,
    children: readonly MathMLNode[],
    projectedChildren: ReactNode[],
    memo: ContainerProjectMemo | null,
    prevTop: ReactNode[] | null,
    prevLen: number,
    dirtyLo: number,
    dirtyHi: number,
    anchorChanged: boolean,
    branchAnchorChanged: boolean,
    oldAnchor: MathMLNode | undefined,
    oldBranchAnchor: MathMLNode | undefined,
  ): ReactElement {
    const len = children.length;
    const structured = memo !== null
      ? updateForest(projectedChildren, len, prevTop, prevLen, dirtyLo, dirtyHi)
      : projectedChildren;
    if (memo !== null) {
      memo.children = children;
      memo.topForest = structured;
      memo.lastGen = projectGen;
      memo.multiKeyEpoch = multiKeyEpoch;
      if (anchorChanged && oldAnchor !== undefined && containerMemo.get(oldAnchor) === memo) {
        containerMemo.delete(oldAnchor);
      }
      if (branchAnchorChanged && oldBranchAnchor !== undefined && containerMemo.get(oldBranchAnchor) === memo) {
        containerMemo.delete(oldBranchAnchor);
      }
      if (anchorChanged) {
        const cur0 = containerMemo.get(children[0]);
        if (cur0 === undefined || cur0 === memo || cur0.lastGen < projectGen) {
          containerMemo.set(children[0], memo);
        }
      }
      if (branchAnchorChanged && len > BRANCH_FACTOR) {
        const curB = containerMemo.get(children[BRANCH_FACTOR]);
        if (curB === undefined || curB === memo || curB.lastGen < projectGen) {
          containerMemo.set(children[BRANCH_FACTOR], memo);
        }
      }
    }
    const kidProp = node.text ? [node.text, ...structured] : structured;
    const attrs = node.attributes;
    const element = createJsxs(
      node.kind,
      isEmptyAttributes(attrs) ? {children: kidProp} : buildJsxProps(attrs, kidProp),
      key,
    );
    if (memo !== null) memo.ownerEl = element;
    curStepFresh.push(element);
    if (curStepEls !== null) curStepEls.add(element);
    let dupEarlier = false;
    if (reactCache.has(node) && parentSlot >= 0 && stack.length > 0) {
      const pKids = stack[stack.length - 1].node.children;
      for (let j = 0; j < parentSlot; j++) {
        if (pKids[j] === node) { dupEarlier = true; break; }
      }
    }
    setCachedReact(node, key, element, dupEarlier);
    return element;
  }

  function resolveOrPush(
    stack: ProjectFrame[],
    node: MathMLNode,
    key: string,
    parentSlot: number,
  ): ReactNode | null {
    if (node.kind === '#text') return node.text;
    const hit = getCachedReact(node, key);
    if (hit) return hit;
    const kids = node.children;
    const len = kids.length;
    if (!len) {
      const element = makeLeafElement(node, key);
      setCachedReact(node, key, element);
      return element;
    }

    if (len > CONTAINER_MEMO_THRESHOLD) {
      const fencedInner = isFencedInnerRow(node, kids);
      let prev = containerMemo.get(kids[0]);
      let prevLive = prev !== undefined
        && isMemoLive(prev)
        && prev.multiKeyEpoch === multiKeyEpoch
        && prev.children !== kids
        && prev.kind === node.kind;
      if (len > BRANCH_FACTOR) {
        const prevB = containerMemo.get(kids[BRANCH_FACTOR]);
        if (
          prevB !== undefined
          && prevB !== prev
          && isMemoLive(prevB)
          && prevB.multiKeyEpoch === multiKeyEpoch
          && prevB.children !== kids
          && prevB.kind === node.kind
        ) {
          if (
            !prevLive
            || (prev!.children[1] !== kids[1] && prevB.children[0] === kids[0] && prevB.children[1] === kids[1])
          ) {
            prev = prevB;
            prevLive = true;
          }
        }
      }
      if (prevLive && prev !== undefined) {
        const prevKids = prev.children;
        const prevLen = prevKids.length;
        const maxP = len < prevLen ? len : prevLen;
        let p = 0;
        while (p < maxP && kids[p] === prevKids[p]) p++;
        let dirtyHi = len;
        if (prevLen === len && p < len) {
          let q = len;
          while (q > p && kids[q - 1] === prevKids[q - 1]) q--;
          dirtyHi = q;
        }
        // Only reuse `prev` (already verified Step-(t-1)-live via `isMemoLive`) when:
        // - If `multiKeyEpoch > 0`, no dirty item in `[p, dirtyHi)` is in `reactCache` (otherwise a
        //   retained multi-key child in `[0, p)` or `[dirtyHi, len)` might need to move to an
        //   alternate Step-(t-1) key via full-container bipartite matching).
        // - If `dirtyHi < len` (suffix retention), no dirty item in `[p, dirtyHi)` is in `reactCache`
        //   so a dirty cached node cannot be preempted by a suffix node.
        let skipMemo = false;
        if (multiKeyEpoch > 0 || dirtyHi < len) {
          for (let i = p; i < dirtyHi; i++) {
            if (kids[i].kind !== '#text' && reactCache.has(kids[i])) {
              if (multiKeyEpoch > 0) { skipMemo = true; break; }
              dirtyHi = len;
              break;
            }
          }
        }
        const retainedCount = skipMemo ? 0 : p + (len - dirtyHi);
        if (retainedCount > 0) {
          const oldAnchor = prevKids[0];
          const oldBranchAnchor = prevLen > BRANCH_FACTOR ? prevKids[BRANCH_FACTOR] : undefined;
          prev.lastGen = Infinity;
          const prevKeys = prev.keys;
          const prevKeyStarts = prev.keyStarts;
          const prevKeyOrds = prev.keyOrds;
          let used = prev.usedKeys;
          const delHi = prevLen === len ? dirtyHi : prevLen;
          const removedCount = prevLen - retainedCount;
          if (removedCount <= retainedCount * 4) {
            deleteRangeFromUsed(used, prevKeyStarts, prevKeyOrds, p, delHi);
          } else {
            used = rebuildUsedFromArrays(prevKeyStarts, prevKeyOrds, p, dirtyHi, prevLen === len, len);
            prev.usedKeys = used;
          }
          const prevValidLen = prevLen < len ? prevLen : len;
          prevKeys.length = len;
          prevKeyStarts.length = len;
          prevKeyOrds.length = len;
          const projected = prev.projected;
          projected.length = len;
          const firstUnresolved = p < dirtyHi
            ? assignAndProjectRange(kids, prevKeys, prevKeyStarts, prevKeyOrds, projected, used, p, dirtyHi, prevValidLen, fencedInner)
            : -1;
          const anchorChanged = p === 0;
          const branchAnchorChanged = len > BRANCH_FACTOR
            ? (prevLen <= BRANCH_FACTOR || p <= BRANCH_FACTOR)
            : prevLen > BRANCH_FACTOR;
          if (firstUnresolved === -1) {
            return finalizeContainer(stack, node, key, parentSlot, kids, projected, prev, prev.topForest, prevLen, p, dirtyHi, anchorChanged, branchAnchorChanged, oldAnchor, oldBranchAnchor);
          }
          stack.push({
            node,
            key,
            childKeys: prevKeys,
            nextIndex: firstUnresolved,
            endIndex: dirtyHi,
            dirtyLo: p,
            dirtyHi,
            projectedChildren: projected,
            parentSlot,
            memo: prev,
            prevTop: prev.topForest,
            prevLen,
            anchorChanged,
            branchAnchorChanged,
            oldAnchor,
            oldBranchAnchor,
          });
          return null;
        }
      }

      const childKeys = new Array<string>(len);
      const keyStarts = new Array<number>(len);
      const keyOrds = new Array<number>(len);
      const used = createUsedKeySet();
      const projected = new Array<ReactNode>(len);
      const firstUnresolved = assignAndProjectRange(kids, childKeys, keyStarts, keyOrds, projected, used, 0, len, 0, fencedInner);
      const memo: ContainerProjectMemo = {
        kind: node.kind,
        children: kids,
        keys: childKeys,
        keyStarts,
        keyOrds,
        usedKeys: used,
        projected,
        topForest: null,
        ownerEl: null,
        lastGen: Infinity,
        multiKeyEpoch,
      };
      if (firstUnresolved === -1) {
        return finalizeContainer(stack, node, key, parentSlot, kids, projected, memo, null, 0, 0, len, true, len > BRANCH_FACTOR, undefined, undefined);
      }
      stack.push({
        node,
        key,
        childKeys,
        nextIndex: firstUnresolved,
        endIndex: len,
        dirtyLo: 0,
        dirtyHi: len,
        projectedChildren: projected,
        parentSlot,
        memo,
        prevTop: null,
        prevLen: 0,
        anchorChanged: true,
        branchAnchorChanged: len > BRANCH_FACTOR,
        oldAnchor: undefined,
        oldBranchAnchor: undefined,
      });
      return null;
    }

    const childKeys = new Array<string>(len);
    const projected = new Array<ReactNode>(len);
    const firstUnresolved = assignAndProjectSmall(node, kids, childKeys, projected);
    if (firstUnresolved === -1) {
      return finalizeContainer(stack, node, key, parentSlot, kids, projected, null, null, 0, 0, len, false, false, undefined, undefined);
    }
    stack.push({
      node,
      key,
      childKeys,
      nextIndex: firstUnresolved,
      endIndex: len,
      dirtyLo: 0,
      dirtyHi: len,
      projectedChildren: projected,
      parentSlot,
      memo: null,
      prevTop: null,
      prevLen: 0,
      anchorChanged: false,
      branchAnchorChanged: false,
      oldAnchor: undefined,
      oldBranchAnchor: undefined,
    });
    return null;
  }

  function project(ast: MathMLNode): ReactElement {
    projectGen++;
    prevLiveEls = null;
    curStepFresh.length = 0;
    curStepEls = null;
    const lowered = lowerer.lower(ast);
    const rootCached = reactCache.get(lowered);
    let rootKey = '0';
    if (rootCached !== undefined) {
      if (isMultiKeyCache(rootCached)) {
        const picked = pickMostRecentMultiKey(rootCached, lowered.children.length > 0 && prevRootEl !== null);
        if (picked !== undefined) rootKey = picked.key!;
      } else {
        rootKey = rootCached.key!;
      }
    }
    const stack: ProjectFrame[] = [];
    let rootResult = resolveOrPush(stack, lowered, rootKey, -1);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      let paused = false;
      const children = frame.node.children;
      const projected = frame.projectedChildren;
      const endIndex = frame.endIndex;
      while (frame.nextIndex < endIndex) {
        const i = frame.nextIndex++;
        if (projected[i] !== null) continue;
        const resolved = resolveOrPush(stack, children[i], frame.childKeys[i], i);
        if (resolved === null) { paused = true; break; }
        projected[i] = resolved;
      }
      if (paused) continue;
      stack.pop();
      const element = finalizeContainer(
        stack,
        frame.node,
        frame.key,
        frame.parentSlot,
        children,
        projected,
        frame.memo,
        frame.prevTop,
        frame.prevLen,
        frame.dirtyLo,
        frame.dirtyHi,
        frame.anchorChanged,
        frame.branchAnchorChanged,
        frame.oldAnchor,
        frame.oldBranchAnchor,
      );
      if (stack.length) stack[stack.length - 1].projectedChildren[frame.parentSlot] = element;
      else rootResult = element;
    }
    prevRootEl = rootResult as ReactElement;
    prevLiveEls = null;
    curStepFresh.length = 0;
    curStepEls = null;
    if (reactCache.size >= sweepThreshold) {
      const nextCache = new Map<MathMLNode, ReactCacheEntry>();
      const nextMemo = new Map<MathMLNode, ContainerProjectMemo>();
      const gcStack: MathMLNode[] = [lowered];
      while (gcStack.length > 0) {
        const cur = gcStack.pop()!;
        if (nextCache.has(cur)) continue;
        const entry = reactCache.get(cur);
        if (entry !== undefined) nextCache.set(cur, entry);
        const ck = cur.children;
        const clen = ck.length;
        if (clen > 0) {
          if (clen > CONTAINER_MEMO_THRESHOLD) {
            let m = containerMemo.get(ck[0]);
            if (m === undefined || m.children !== ck) {
              m = clen > BRANCH_FACTOR ? containerMemo.get(ck[BRANCH_FACTOR]) : undefined;
            }
            if (m !== undefined && m.children === ck && m.lastGen <= projectGen) {
              if (!nextMemo.has(ck[0])) nextMemo.set(ck[0], m);
              if (clen > BRANCH_FACTOR && !nextMemo.has(ck[BRANCH_FACTOR])) nextMemo.set(ck[BRANCH_FACTOR], m);
            }
          }
          for (let i = 0; i < clen; i++) {
            const child = ck[i];
            if (child.kind !== '#text' && !nextCache.has(child)) {
              gcStack.push(child);
            }
          }
        }
      }
      reactCache = nextCache;
      containerMemo = nextMemo;
      sweepThreshold = Math.max(2048, nextCache.size * 2);
    }
    return rootResult as ReactElement;
  }

  return {project};
}
