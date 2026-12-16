import {Fragment, createElement} from 'react';
import type {ReactElement, ReactNode} from 'react';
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

export function buildElementProps(attributes: Record<string, string>, key: string): Record<string, unknown> {
  const props: Record<string, unknown> = {key};
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'href' && value === '') continue;
    props[propertyNames[name] ?? name] = name === 'style' ? cssProperties(value) : value;
  }
  return props;
}

/** Position-based sibling keys (`start` + same-start ordinal).
 * Appending siblings never alters keys of earlier siblings. */
export function computeSiblingKeys(children: readonly MathMLNode[]): string[] {
  const len = children.length;
  const keys = new Array<string>(len);
  let maxStart = -Infinity;
  let runCount = 0;
  let counts: Map<number, number> | undefined;
  for (let i = 0; i < len; i++) {
    const child = children[i];
    if (child.kind === '#text') {
      keys[i] = '';
      continue;
    }
    const start = child.start;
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
      for (let j = 0; j < i; j++) {
        if (children[j].kind === '#text') continue;
        const prev = children[j].start;
        counts.set(prev, (counts.get(prev) ?? 0) + 1);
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

export interface StreamProjectorOptions extends OutputOptions {
  tagSide?: string;
}

export interface StreamProjector {
  project(ast: MathMLNode): ReactElement;
}

interface NodeReactCache {
  key: string;
  element: ReactElement;
  others?: Map<string, ReactElement>;
}

interface ChunkEntry {
  key: string;
  items: ReactNode[];
  element: ReactElement;
}

type ChunkCacheSlot = ChunkEntry | ChunkEntry[];

function matchesChunk(
  entry: ChunkEntry,
  key: string,
  sliceStart: number,
  sliceLen: number,
  readItem: (index: number) => ReactNode,
): boolean {
  if (entry.key !== key || entry.items.length !== sliceLen) return false;
  for (let k = 0; k < sliceLen; k++) {
    if (entry.items[k] !== readItem(sliceStart + k)) return false;
  }
  return true;
}

/** Incremental AST -> MathML lowering + React element projector for streaming.
 * Relies on persistent path-copying AST versions: unchanged subtrees arrive as
 * the same JS object references and yield === React elements, while long
 * sibling arrays are split into memoized keyed Fragments without extra DOM nodes. */
export function createProjector(options: StreamProjectorOptions = {}): StreamProjector {
  const lowerer = createOutputLowerer(options);
  const reactCache = new WeakMap<MathMLNode, NodeReactCache>();
  const chunkCache = new WeakMap<object, ChunkCacheSlot>();

  function getCachedReact(node: MathMLNode, key: string): ReactElement | undefined {
    const slot = reactCache.get(node);
    if (!slot) return undefined;
    if (slot.key === key) return slot.element;
    return slot.others?.get(key);
  }

  function setCachedReact(node: MathMLNode, key: string, element: ReactElement): void {
    const slot = reactCache.get(node);
    if (!slot) {
      reactCache.set(node, {key, element});
      return;
    }
    if (slot.key === key) {
      slot.element = element;
      return;
    }
    if (!slot.others) slot.others = new Map();
    slot.others.set(key, element);
  }

  function getOrCreateChunk(
    key: string,
    sliceStart: number,
    sliceLen: number,
    readItem: (index: number) => ReactNode,
  ): ReactElement {
    let anchor: object | null = null;
    for (let k = 0; k < sliceLen; k++) {
      const item = readItem(sliceStart + k);
      if (typeof item === 'object' && item !== null) {
        anchor = item;
        break;
      }
    }
    if (anchor !== null) {
      const slot = chunkCache.get(anchor);
      if (slot !== undefined) {
        if (!Array.isArray(slot)) {
          if (matchesChunk(slot, key, sliceStart, sliceLen, readItem)) return slot.element;
        } else {
          for (let i = 0; i < slot.length; i++) {
            if (matchesChunk(slot[i], key, sliceStart, sliceLen, readItem)) return slot[i].element;
          }
        }
      }
      const items = new Array<ReactNode>(sliceLen);
      for (let k = 0; k < sliceLen; k++) items[k] = readItem(sliceStart + k);
      const element = createElement(Fragment, {key}, items);
      const entry: ChunkEntry = {key, items, element};
      if (slot === undefined) {
        chunkCache.set(anchor, entry);
      } else if (!Array.isArray(slot)) {
        if (slot.key === key && slot.items.length < sliceLen) chunkCache.set(anchor, entry);
        else chunkCache.set(anchor, [slot, entry]);
      } else {
        const replaceIdx = slot.findIndex(e => e.key === key && e.items.length < sliceLen);
        if (replaceIdx >= 0) slot[replaceIdx] = entry;
        else {
          if (slot.length >= 4) slot.shift();
          slot.push(entry);
        }
      }
      return element;
    }
    const items = new Array<ReactNode>(sliceLen);
    for (let k = 0; k < sliceLen; k++) items[k] = readItem(sliceStart + k);
    return createElement(Fragment, {key}, items);
  }

  function buildLevel(
    items: ReactNode[],
    start: number,
    end: number,
    level: number,
    stride: number,
  ): ReactElement {
    if (level === 1) {
      return getOrCreateChunk(`f:1:${start}`, start, end - start, i => items[i]);
    }
    const subCount = Math.ceil((end - start) / stride);
    const subStride = stride / BRANCH_FACTOR;
    const subs = new Array<ReactElement>(subCount);
    for (let k = 0; k < subCount; k++) {
      const lo = start + k * stride;
      const hi = lo + stride < end ? lo + stride : end;
      subs[k] = buildLevel(items, lo, hi, level - 1, subStride);
    }
    return getOrCreateChunk(`f:${level}:${start}`, 0, subCount, k => subs[k]);
  }

  function buildForest(items: ReactNode[]): ReactNode[] {
    const len = items.length;
    if (len <= BRANCH_FACTOR) return items;
    const top: ReactNode[] = [];
    for (let i = 0; i < BRANCH_FACTOR; i++) top.push(items[i]);
    let offset = BRANCH_FACTOR;
    let level = 1;
    let slotSize = BRANCH_FACTOR;
    while (offset < len) {
      const levelLimit = offset + BRANCH_FACTOR * slotSize;
      const endOfLevel = len < levelLimit ? len : levelLimit;
      const subStride = slotSize / BRANCH_FACTOR;
      for (let pos = offset; pos < endOfLevel; pos += slotSize) {
        const hi = pos + slotSize < endOfLevel ? pos + slotSize : endOfLevel;
        top.push(buildLevel(items, pos, hi, level, subStride));
      }
      offset = endOfLevel;
      level++;
      slotSize *= BRANCH_FACTOR;
    }
    return top;
  }

  type ProjectFrame = {
    node: MathMLNode;
    key: string;
    childKeys: string[];
    nextIndex: number;
    projectedChildren: ReactNode[];
    parentSlot: number;
  };

  function resolveOrPush(
    stack: ProjectFrame[],
    node: MathMLNode,
    key: string,
    parentSlot: number,
  ): ReactNode | null {
    if (node.kind === '#text') return node.text;
    const hit = getCachedReact(node, key);
    if (hit) return hit;
    if (!node.children.length) {
      const props = buildElementProps(node.attributes, key);
      const element = node.text ? createElement(node.kind, props, node.text) : createElement(node.kind, props);
      setCachedReact(node, key, element);
      return element;
    }
    stack.push({
      node,
      key,
      childKeys: computeSiblingKeys(node.children),
      nextIndex: 0,
      projectedChildren: new Array<ReactNode>(node.children.length),
      parentSlot,
    });
    return null;
  }

  function project(ast: MathMLNode): ReactElement {
    const lowered = lowerer.lower(ast);
    const rootKey = String(lowered.start);
    const stack: ProjectFrame[] = [];
    let rootResult = resolveOrPush(stack, lowered, rootKey, -1);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      let paused = false;
      const children = frame.node.children;
      while (frame.nextIndex < children.length) {
        const i = frame.nextIndex++;
        const resolved = resolveOrPush(stack, children[i], frame.childKeys[i], i);
        if (resolved === null) { paused = true; break; }
        frame.projectedChildren[i] = resolved;
      }
      if (paused) continue;
      stack.pop();
      const props = buildElementProps(frame.node.attributes, frame.key);
      const structured = buildForest(frame.projectedChildren);
      const element = createElement(
        frame.node.kind,
        props,
        frame.node.text ? [frame.node.text, ...structured] : structured,
      );
      setCachedReact(frame.node, frame.key, element);
      if (stack.length) stack[stack.length - 1].projectedChildren[frame.parentSlot] = element;
      else rootResult = element;
    }
    return rootResult as ReactElement;
  }

  return {project};
}
