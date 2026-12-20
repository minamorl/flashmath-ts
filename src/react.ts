import {createElement, useRef} from 'react';
import type {ReactElement, ReactNode} from 'react';
import type {MathMLNode, ParseOptions, OutputOptions} from './ast.js';
import {mathMLForOutput} from './output.js';
import {parseToMathMLAst} from './parser.js';
import {createStreamParser} from './stream.js';
import type {StreamParserStats, StreamUpdateStats} from './stream.js';
import {copyStreamOptions, copyStreamOptionsWithMeta, isRegExpPrototype} from './stream-options.js';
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

function createReactStreamParserNormalized(normalized: ParseOptions): ReactStreamParser {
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

/** Incremental TeX -> React MathML session that reuses === React elements for committed subtrees. */
export function createReactStreamParser(options: ParseOptions = {}): ReactStreamParser {
  return createReactStreamParserNormalized(copyStreamOptions(options, false));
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

function sameSnapshotValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameSnapshotValue(a[i], b[i])) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  const protoB = Object.getPrototypeOf(b);
  const plainA = protoA === Object.prototype || protoA === null;
  const plainB = protoB === Object.prototype || protoB === null;
  if (plainA || plainB) {
    if (!plainA || !plainB) return false;
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      const key = keysA[i];
      if (!hasOwnEnumerable.call(recB, key) || !sameSnapshotValue(recA[key], recB[key])) return false;
    }
    return true;
  }
  if (isRegExpPrototype(protoA) && isRegExpPrototype(protoB)) {
    const reA = a as RegExp;
    const reB = b as RegExp;
    return reA.source === reB.source && reA.flags === reB.flags;
  }
  return false;
}

function sameOptionsSnapshot(a: OptionsSnapshot, b: OptionsSnapshot): boolean {
  if (a === UNCACHEABLE_OPTIONS || b === UNCACHEABLE_OPTIONS) return false;
  if (a === null || b === null) return a === b;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (!hasOwnEnumerable.call(b, key) || !sameSnapshotValue(a[key], b[key])) return false;
  }
  return true;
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

  const copied = copyStreamOptionsWithMeta(options, ignoreDone);
  const nextSnapshot: OptionsSnapshot =
    copied.uncacheable || copied.hasCycle
      ? UNCACHEABLE_OPTIONS
      : copied.keyCount === 0
        ? null
        : (copied.normalized as Record<string, unknown>);

  if (state !== null && sameOptionsSnapshot(state.optionsSnapshot, nextSnapshot)) {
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
    const session = createReactStreamParserNormalized(copied.normalized);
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
      optionsSnapshot: nextSnapshot,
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
