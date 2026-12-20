import {createElement, useRef} from 'react';
import type {ReactElement, ReactNode} from 'react';
import type {MathMLNode, ParseOptions, OutputOptions} from './ast.js';
import {mathMLForOutput} from './output.js';
import {parseToMathMLAst} from './parser.js';
import {createStreamParser} from './stream.js';
import type {StreamParserStats, StreamUpdateStats} from './stream.js';
import {buildElementProps, createProjector} from './stream-react.js';

export type {StreamParserStats, StreamUpdateStats};

export interface ReactStreamParser {
  append(chunk: string): ReactElement;
  finish(): ReactElement;
  readonly stats: StreamParserStats;
}

export interface StreamingMathOptions extends ParseOptions {
  /** Finalize the stream with finish() instead of rendering a partial preview. */
  done?: boolean;
}

export interface StreamingMathProps {
  /** Growing TeX source string. Prefix extensions append only the new suffix. */
  tex: string;
  /** When true, switches from partial preview to the finalized finish() output. */
  done?: boolean;
  /** Parser and output options. Changes recreate the underlying streaming session. */
  options?: ParseOptions;
}

/** Real React MathML elements, with no HTML injection. */
export function parseToReact(tex: string, options: ParseOptions = {}): ReactElement {
  return mathMLAstToReact(parseToMathMLAst(tex, options), options);
}

export function mathMLAstToReact(ast: MathMLNode, options: OutputOptions = {}): ReactElement {
  const root = mathMLForOutput(ast, options);
  const work: {node: MathMLNode; visited: boolean; key: number}[] = [{node: root, visited: false, key: 0}];
  const results: ReactNode[] = [];
  while (work.length) {
    const frame = work[work.length - 1];
    const node = frame.node;
    if (!frame.visited) {
      const kids = node.children;
      const len = kids.length;
      if (len === 0) {
        work.pop();
        if (node.kind === '#text') {
          results.push(node.text);
        } else {
          const props = buildElementProps(node.attributes, frame.key);
          results.push(createElement(node.kind, props, node.text ? [node.text] : []));
        }
        continue;
      }
      frame.visited = true;
      const stride = len + 1;
      for (let i = len - 1; i >= 0; i--) {
        const kid = kids[i];
        work.push({node: kid, visited: false, key: kid.start * stride + i});
      }
      continue;
    }
    work.pop();
    if (node.kind === '#text') { results.push(node.text); continue; }
    const len = node.children.length;
    const children = results.splice(results.length - len, len);
    const props = buildElementProps(node.attributes, frame.key);
    results.push(createElement(node.kind, props, node.text ? [node.text, ...children] : children));
  }
  return results[0] as ReactElement;
}

/** Incremental TeX -> React MathML session that reuses === React elements for committed subtrees. */
export function createReactStreamParser(options: ParseOptions = {}): ReactStreamParser {
  const normalized = copyParseOptions(options, false);
  const parser = createStreamParser(normalized);
  const projector = createProjector(normalized);
  return {
    append(chunk: string): ReactElement {
      return projector.project(parser.append(chunk));
    },
    finish(): ReactElement {
      return projector.project(parser.finish());
    },
    get stats(): StreamParserStats {
      return parser.stats;
    },
  };
}

const UNCACHEABLE_OPTIONS = Symbol('uncacheable-options');
const hasOwnEnumerable = Object.prototype.propertyIsEnumerable;

type OptionsSnapshot = Record<string, unknown> | null | typeof UNCACHEABLE_OPTIONS;

interface StreamingMathState {
  session: ReactStreamParser;
  tex: string;
  done: boolean;
  optionsSnapshot: OptionsSnapshot;
  element: ReactElement;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setDataProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function copyOptionValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) out[i] = copyOptionValue(value[i], seen);
    return out;
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    setDataProp(out, key, copyOptionValue(value[key], seen));
  }
  return out;
}

/** Copy own enumerable properties of `options` into a fresh plain object (deep-copying
 * plain objects, arrays, and RegExps; keeping non-plain values by reference; never
 * mutating the caller's object or invoking prototype getters on fake instances). */
function copyParseOptions(options: ParseOptions | undefined, omitDone: boolean): ParseOptions {
  if (!options || typeof options !== 'object') return {};
  const seen = new WeakMap<object, unknown>();
  const out: Record<string, unknown> = Object.getPrototypeOf(options) === null ? Object.create(null) : {};
  seen.set(options, out);
  for (const key of Object.keys(options)) {
    if (omitDone && key === 'done') continue;
    setDataProp(out, key, copyOptionValue((options as Record<string, unknown>)[key], seen));
  }
  return out as ParseOptions;
}

function snapshotValue(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (seen.has(value)) return UNCACHEABLE_OPTIONS;
  if (Array.isArray(value)) {
    seen.add(value);
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = snapshotValue(value[i], seen);
      if (item === UNCACHEABLE_OPTIONS) {
        seen.delete(value);
        return UNCACHEABLE_OPTIONS;
      }
      out[i] = item;
    }
    seen.delete(value);
    return out;
  }
  if (!isPlainObject(value)) return value;
  seen.add(value);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    const snap = snapshotValue(value[key], seen);
    if (snap === UNCACHEABLE_OPTIONS) {
      seen.delete(value);
      return UNCACHEABLE_OPTIONS;
    }
    out[key] = snap;
  }
  seen.delete(value);
  return out;
}

function snapshotParseOptions(options: ParseOptions | undefined, ignoreDone: boolean): OptionsSnapshot {
  if (options === undefined) return null;
  if (typeof options !== 'object' || options === null) return UNCACHEABLE_OPTIONS;
  const seen = new Set<object>([options]);
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(options)) {
    if (ignoreDone && key === 'done') continue;
    const snap = snapshotValue((options as Record<string, unknown>)[key], seen);
    if (snap === UNCACHEABLE_OPTIONS) return UNCACHEABLE_OPTIONS;
    if (out === null) out = Object.create(null);
    out![key] = snap;
  }
  return out;
}

function sameValue(a: unknown, b: unknown, seen: Set<object>): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
  }
  if (seen.has(b)) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    seen.add(b);
    for (let i = 0; i < a.length; i++) {
      if (!sameValue(a[i], b[i], seen)) {
        seen.delete(b);
        return false;
      }
    }
    seen.delete(b);
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  seen.add(b);
  let countA = 0;
  for (const key in a) {
    if (!hasOwnEnumerable.call(a, key)) continue;
    countA++;
    if (!hasOwnEnumerable.call(b, key) || !sameValue(a[key], b[key], seen)) {
      seen.delete(b);
      return false;
    }
  }
  const countB = Object.keys(b).length;
  seen.delete(b);
  return countA === countB;
}

function sameOwnKeys(
  snapshot: Record<string, unknown>,
  next: object,
  ignoreDone: boolean,
  seen: Set<object>,
): boolean {
  let countSnap = 0;
  for (const key in snapshot) {
    countSnap++;
    if (!hasOwnEnumerable.call(next, key) || !sameValue(snapshot[key], (next as Record<string, unknown>)[key], seen)) {
      return false;
    }
  }
  let countNext = 0;
  for (const key of Object.keys(next)) {
    if (ignoreDone && key === 'done') continue;
    countNext++;
  }
  return countSnap === countNext;
}

function sameParseOptions(snapshot: OptionsSnapshot, next: ParseOptions | undefined, ignoreDone: boolean): boolean {
  if (snapshot === UNCACHEABLE_OPTIONS) return false;
  if (next === undefined) return snapshot === null;
  if (typeof next !== 'object' || next === null) return false;
  if (snapshot === null) {
    for (const key of Object.keys(next)) {
      if (ignoreDone && key === 'done') continue;
      return false;
    }
    return true;
  }
  return sameOwnKeys(snapshot, next, ignoreDone, new Set<object>([next]));
}

function useStreamingMathCore(
  tex: string,
  options: ParseOptions | undefined,
  done: boolean,
  ignoreDone: boolean,
): ReactElement {
  if (typeof tex !== 'string') {
    throw new TypeError('TeX input must be a string');
  }
  const stateRef = useRef<StreamingMathState | null>(null);
  const state = stateRef.current;

  if (state !== null && sameParseOptions(state.optionsSnapshot, options, ignoreDone)) {
    if (tex === state.tex && done === state.done) {
      return state.element;
    }
    if (tex.startsWith(state.tex)) {
      const diff = tex.slice(state.tex.length);
      try {
        let element = state.element;
        if (diff.length > 0 || !done) {
          element = state.session.append(diff);
        }
        if (done) {
          element = state.session.finish();
        }
        state.tex = tex;
        state.done = done;
        state.element = element;
        return element;
      } catch (error) {
        stateRef.current = null;
        throw error;
      }
    }
  }

  try {
    const parseOptions = copyParseOptions(options, ignoreDone);
    const session = createReactStreamParser(parseOptions);
    let element: ReactElement;
    if (done) {
      if (tex.length > 0) session.append(tex);
      element = session.finish();
    } else {
      element = session.append(tex);
    }
    stateRef.current = {
      session,
      tex,
      done,
      optionsSnapshot: snapshotParseOptions(options, ignoreDone),
      element,
    };
    return element;
  } catch (error) {
    stateRef.current = null;
    throw error;
  }
}

/** React hook for incrementally rendering a growing TeX string.
 * Appends only the suffix on prefix updates; recreates the session on rewrite or option change. */
export function useStreamingMath(tex: string, options?: StreamingMathOptions): ReactElement {
  const done = Boolean(
    options &&
      typeof options === 'object' &&
      hasOwnEnumerable.call(options, 'done') &&
      options.done,
  );
  return useStreamingMathCore(tex, options, done, true);
}

/** React component for incrementally rendering a growing TeX string. */
export function StreamingMath({tex, done = false, options}: StreamingMathProps): ReactElement {
  return useStreamingMathCore(tex, options, Boolean(done), false);
}
