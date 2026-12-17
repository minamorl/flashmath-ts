import { K, ParseError, tags } from "./ast.js";
import type { MathMLNode, Node, ParseOptions } from "./ast.js";
import { configure } from "./configuration.js";
import { compatible, hasContent, operator } from "./mathml.js";
import { createOutputLowerer } from "./output.js";
import type { OutputLowerer } from "./output.js";
import { copyPackageMark } from "./package-mark.js";
import { Parser, formatParseError, parseToMathMLAst } from "./parser.js";
import type { Frame } from "./parser.js";
import { letter, scanRange } from "./scanner.js";
import type { Token } from "./scanner.js";
import {
  restoreSessionState,
  sessionState,
  snapshotSessionState,
} from "./session-state.js";
import type { Reference, SessionSnapshot } from "./session-state.js";

const NS = "http://www.w3.org/1998/Math/MathML";
const EMPTY_CHILDREN: MathMLNode[] = Object.freeze([]) as unknown as MathMLNode[];
const CLEAN_MO_KEYS = [
  "fence",
  "largeop",
  "movablelimits",
  "symmetric",
  "accent",
] as const;

type Form = 0 | 1 | 2; // 0 = infix, 1 = prefix, 2 = postfix

export interface StreamUpdateStats {
  /** UTF-16 code units scanned/re-read from the checkpoint on this update. */
  rereadChars: number;
  /** Tokens scanned from the checkpoint on this update. */
  rereadTokens: number;
  /** New MathMLNode objects created during AST exposure on this update. */
  createdNodes: number;
  /** Direct cached MathMLNode references reused by === identity on this update. */
  reusedNodes: number;
  /** Total accumulated UTF-16 input length after this update. */
  inputLength: number;
  /** Committed UTF-16 checkpoint offset after this update. */
  committedOffset: number;
}

export interface StreamParserStats {
  updates: number;
  last: StreamUpdateStats;
  totalRereadChars: number;
  totalRereadTokens: number;
  totalCreatedNodes: number;
  totalReusedNodes: number;
  maxRereadChars: number;
  maxCreatedNodes: number;
  inputLength: number;
  committedOffset: number;
}

export interface StreamParser {
  append(chunk: string): MathMLNode;
  finish(): MathMLNode;
  readonly stats: StreamParserStats;
}

interface FrameSnapshot {
  frame: Frame;
  nodesRef: Node[];
  nodesLen: number;
  lastNode: Node | undefined;
  stop: number;
  single: boolean;
  done: Frame["done"];
  font: string;
  multi: boolean;
  level: number;
  display: boolean;
  env: string;
  fraction: Frame["fraction"];
  tokenTransform: Frame["tokenTransform"];
  missingMessage: Frame["missingMessage"];
  argumentScope: Frame["argumentScope"];
  snapshottable: Frame["snapshottable"];
}

interface ParserCheckpoint {
  frames: FrameSnapshot[];
  nodes: number;
  expansions: number;
  position: number;
  label: string;
  numbered: boolean;
  hasTaggableEnvironment: boolean;
  hasExplicitTag: boolean;
  hsize: string;
  inline: boolean;
  nonscript: boolean;
  pendingBreak: string;
  currentCommand: string;
  localLabels: Map<string, Reference> | null;
  columns: Map<string, { count: number; body: string }> | null;
  envStack: string[] | null;
  parserData: Map<string, unknown> | null;
  session: SessionSnapshot;
  consumed: number;
  tokenIndex: number;
  partialOnlyEffect: boolean;
}

interface ExposedEntry {
  node: MathMLNode;
  funcApps: number;
  hasTokenCellSpacing: boolean;
  finalPos: number;
  depth: number;
}

interface NodeExposeSlot {
  byForm: [
    ExposedEntry | undefined,
    ExposedEntry | undefined,
    ExposedEntry | undefined,
  ];
}

interface SeqCache {
  sequence: boolean;
  safeRawLen: number;
  exposed: MathMLNode[];
  funcApps: number;
  hasTokenCellSpacing: boolean;
  finalPos: number;
}

interface ExposeStats {
  createdNodes: number;
  reusedNodes: number;
}

function isSequenceKind(kind: K): boolean {
  return (
    kind === K.math ||
    kind === K.mrow ||
    kind === K.mtd ||
    kind === K.mstyle ||
    kind === K.mpadded ||
    kind === K.msqrt ||
    kind === K.mphantom ||
    kind === K.menclose
  );
}

function isFunctionArgument(node: Node): boolean {
  if (node.kind === K.mspace || node.text === "⁡") return false;
  if (node.kind === K.mstyle && node.children[0]?.kind === K.mspace)
    return false;
  let core = node;
  while (
    core.kind === K.msub ||
    core.kind === K.msup ||
    core.kind === K.msubsup ||
    core.kind === K.munder ||
    core.kind === K.mover ||
    core.kind === K.munderover
  ) {
    core = core.children[0];
  }
  if (core.kind !== K.mo) return true;
  const cls = core.attributes["data-mjx-texclass"];
  const texclass = cls
    ? ["ORD", "OP", "BIN", "REL", "OPEN", "CLOSE", "PUNCT", "INNER"].indexOf(cls)
    : (operator(core.text)?.[2] ?? 0);
  return texclass !== 2 && texclass !== 3 && texclass !== 5 && texclass !== 6;
}

function cleanAttrsInto(
  n: Node,
  a: Record<string, string>,
  form: Form,
): Record<string, string> {
  if (n.rawAttrs) return a;
  const formName = form === 1 ? "prefix" : form === 2 ? "postfix" : "infix";
  const defaults =
    n.kind === K.mo ? (operator(n.text, formName)?.[3] ?? {}) : {};
  if (n.kind === K.mo && a.stretchy === "true" && defaults.stretchy)
    delete a.stretchy;
  if (n.fixed) {
    if (defaults.stretchy) a.stretchy = "false";
    else if (n.text !== "|" && n.text !== "‖") delete a.stretchy;
  }
  if (!n.rawAttrs && n.kind === K.mo) {
    for (let i = 0; i < CLEAN_MO_KEYS.length; i++) {
      const key = CLEAN_MO_KEYS[i];
      if (a[key] === String(defaults[key] ?? false)) delete a[key];
    }
  }
  if (a.mathvariant?.startsWith("-tex-")) {
    a["data-mjx-variant"] = a.mathvariant;
    a.mathvariant = a.mathvariant.includes("calligraphic")
      ? a.mathvariant.includes("bold")
        ? "bold-script"
        : "script"
      : a.mathvariant === "-tex-oldstyle"
        ? "normal"
        : "italic";
  }
  if (
    a.mathvariant === "italic" &&
    n.kind === K.mi &&
    Array.from(n.text).length === 1 &&
    !a["data-mjx-variant"]
  )
    delete a.mathvariant;
  if (
    !n.rawAttrs &&
    !a["data-mjx-variant"] &&
    a.mathvariant === "normal" &&
    (n.kind === K.mo ||
      n.kind === K.mn ||
      n.kind === K.mtext ||
      (n.kind === K.mi && Array.from(n.text).length > 1))
  )
    delete a.mathvariant;
  return a;
}

function attrsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  let countA = 0;
  for (const k in a) {
    if (a[k] !== b[k]) return false;
    countA++;
  }
  let countB = 0;
  for (const _k in b) countB++;
  return countA === countB;
}

function formFor(index: number, length: number): Form {
  if (length <= 1) return 0;
  if (index === 0) return 1;
  if (index === length - 1) return 2;
  return 0;
}

function tokenStartOffset(t: Token): number {
  return t[0] === -1 ? t[1] - 1 : t[1];
}

function cloneParserData(
  data: Map<string, unknown> | undefined,
): Map<string, unknown> | null {
  if (!data || !data.size) return null;
  const copy = new Map<string, unknown>();
  for (const [k, v] of data) {
    if (Array.isArray(v)) copy.set(k, v.slice());
    else if (v && typeof v === "object") copy.set(k, { ...(v as object) });
    else copy.set(k, v);
  }
  return copy;
}

function cloneInputOptions<T>(
  v: T,
  seen = new WeakMap<object, unknown>(),
  topLevel = true,
): T {
  if (!v || typeof v !== "object") return v;
  if (v instanceof RegExp) return new RegExp(v.source, v.flags) as T;
  if (seen.has(v as object)) return seen.get(v as object) as T;
  if (Array.isArray(v)) {
    const arr: unknown[] = [];
    seen.set(v, arr);
    for (let i = 0; i < v.length; i++)
      arr.push(cloneInputOptions(v[i], seen, false));
    return arr as T;
  }
  const proto = Object.getPrototypeOf(v);
  if (!topLevel && proto !== Object.prototype && proto !== null) return v;
  const result: Record<string, unknown> =
    proto === null ? Object.create(null) : {};
  seen.set(v as object, result);
  for (const key of Object.keys(v)) {
    const value = cloneInputOptions(
      (v as Record<string, unknown>)[key],
      seen,
      false,
    );
    if (key === "__proto__") {
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

function countMathMLNodes(root: MathMLNode): number {
  let count = 0;
  const stack: MathMLNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    count++;
    for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
  }
  return count;
}

interface ReconcileFrame {
  prev: MathMLNode | null;
  next: MathMLNode;
  childIdx: number;
  allChildrenSame: boolean;
}

/**
 * Reconcile a freshly lowered batch MathML tree against the previous version
 * without mutating `prevRoot`, preserving === object identity for unchanged subtrees.
 */
function reconcileMathML(
  prevRoot: MathMLNode | null,
  nextRoot: MathMLNode,
): { node: MathMLNode; totalNodes: number; reusedNodes: number } {
  if (!prevRoot) {
    return {
      node: nextRoot,
      totalNodes: countMathMLNodes(nextRoot),
      reusedNodes: 0,
    };
  }
  let totalNodes = 0;
  let reusedNodes = 0;
  const stack: ReconcileFrame[] = [
    { prev: prevRoot, next: nextRoot, childIdx: 0, allChildrenSame: true },
  ];
  let lastResult: MathMLNode = nextRoot;

  while (stack.length) {
    const frame = stack[stack.length - 1];
    const { prev, next } = frame;
    if (frame.childIdx < next.children.length) {
      const idx = frame.childIdx++;
      const nextChild = next.children[idx];
      const prevChild =
        prev && idx < prev.children.length ? prev.children[idx] : null;
      if (!prevChild) {
        totalNodes += countMathMLNodes(nextChild);
        frame.allChildrenSame = false;
        continue;
      }
      stack.push({
        prev: prevChild,
        next: nextChild,
        childIdx: 0,
        allChildrenSame: true,
      });
      continue;
    }

    stack.pop();
    totalNodes++;
    let resolved: MathMLNode = next;
    if (
      prev &&
      frame.allChildrenSame &&
      prev.kind === next.kind &&
      prev.text === next.text &&
      prev.start === next.start &&
      prev.children.length === next.children.length &&
      attrsEqual(prev.attributes, next.attributes)
    ) {
      resolved = prev;
      reusedNodes++;
    }

    if (stack.length) {
      const parent = stack[stack.length - 1];
      const idx = parent.childIdx - 1;
      const expectedPrevChild =
        parent.prev && idx < parent.prev.children.length
          ? parent.prev.children[idx]
          : null;
      if (resolved !== parent.next.children[idx]) {
        if (Object.isFrozen(parent.next.children)) {
          parent.next.children = parent.next.children.slice();
        }
        parent.next.children[idx] = resolved;
      }
      if (resolved !== expectedPrevChild) {
        parent.allChildrenSame = false;
      }
    } else {
      lastResult = resolved;
    }
  }

  return { node: lastResult, totalNodes, reusedNodes };
}

function allFramesSnapshottable(frames: readonly Frame[]): boolean {
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!f.snapshottable || f.single || f.table !== null) return false;
  }
  return true;
}

function snapshotFrames(frames: readonly Frame[]): FrameSnapshot[] {
  const out = new Array<FrameSnapshot>(frames.length);
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const len = f.nodes.length;
    out[i] = {
      frame: f,
      nodesRef: f.nodes,
      nodesLen: len,
      lastNode: len > 0 ? f.nodes[len - 1] : undefined,
      stop: f.stop,
      single: f.single,
      done: f.done,
      font: f.font,
      multi: f.multi,
      level: f.level,
      display: f.display,
      env: f.env,
      fraction: f.fraction,
      tokenTransform: f.tokenTransform,
      missingMessage: f.missingMessage,
      argumentScope: f.argumentScope,
      snapshottable: f.snapshottable,
    };
  }
  return out;
}

function saveCheckpoint(
  p: Parser,
  tokenIndex: number,
  consumed: number,
): ParserCheckpoint {
  return {
    frames: snapshotFrames(p.frames),
    nodes: p.nodes,
    expansions: p.expansions,
    position: p.position,
    label: p.label,
    numbered: p.numbered,
    hasTaggableEnvironment: p.hasTaggableEnvironment,
    hasExplicitTag: p.hasExplicitTag,
    hsize: p.hsize,
    inline: p.inline,
    nonscript: p.nonscript,
    pendingBreak: p.pendingBreak,
    currentCommand: p.currentCommand,
    localLabels: p.localLabels.size ? new Map(p.localLabels) : null,
    columns: p.columns.size ? new Map(p.columns) : null,
    envStack: p.envStack.length ? p.envStack.slice() : null,
    parserData: cloneParserData(p.parserData),
    session: snapshotSessionState(p.session),
    consumed,
    tokenIndex,
    partialOnlyEffect: p.stream.partialOnlyEffect,
  };
}

function restoreCheckpoint(p: Parser, cp: ParserCheckpoint): void {
  p.frames.length = cp.frames.length;
  for (let i = 0; i < cp.frames.length; i++) {
    const s = cp.frames[i];
    const f = s.frame;
    f.nodes = s.nodesRef;
    s.nodesRef.length = s.nodesLen;
    if (s.nodesLen > 0) s.nodesRef[s.nodesLen - 1] = s.lastNode!;
    f.stop = s.stop;
    f.single = s.single;
    f.done = s.done;
    f.font = s.font;
    f.multi = s.multi;
    f.level = s.level;
    f.display = s.display;
    f.env = s.env;
    f.fraction = s.fraction;
    f.tokenTransform = s.tokenTransform;
    f.missingMessage = s.missingMessage;
    f.argumentScope = s.argumentScope;
    f.snapshottable = s.snapshottable;
    p.frames[i] = f;
  }
  p.nodes = cp.nodes;
  p.expansions = cp.expansions;
  p.position = cp.position;
  p.label = cp.label;
  p.numbered = cp.numbered;
  p.hasTaggableEnvironment = cp.hasTaggableEnvironment;
  p.hasExplicitTag = cp.hasExplicitTag;
  p.hsize = cp.hsize;
  p.inline = cp.inline;
  p.nonscript = cp.nonscript;
  p.pendingBreak = cp.pendingBreak;
  p.currentCommand = cp.currentCommand;
  p.result = [];

  if (cp.localLabels) {
    p.localLabels.clear();
    for (const [k, v] of cp.localLabels) p.localLabels.set(k, v);
  } else if (p.localLabels.size) {
    p.localLabels.clear();
  }

  if (cp.columns) {
    p.columns.clear();
    for (const [k, v] of cp.columns) p.columns.set(k, v);
  } else if (p.columns.size) {
    p.columns.clear();
  }

  if (cp.envStack) {
    p.envStack.length = cp.envStack.length;
    for (let i = 0; i < cp.envStack.length; i++) p.envStack[i] = cp.envStack[i];
  } else if (p.envStack.length) {
    p.envStack.length = 0;
  }

  if (cp.parserData) {
    p.parserData = cloneParserData(cp.parserData) ?? undefined;
  } else if (p.parserData?.size) {
    p.parserData.clear();
  }

  restoreSessionState(p.session, cp.session);
}

/** Persistent incremental finish() + expose() without mutating internal Nodes. */
function createIncrementalExposer() {
  const nodeCache = new WeakMap<Node, NodeExposeSlot>();
  const seqCache = new WeakMap<Node[], SeqCache>();
  const committedLengths = new WeakMap<Node[], number>();

  function getCachedNode(
    n: Node,
    effectiveForm: Form,
    depth: number,
    finalPos: number,
  ): ExposedEntry | undefined {
    const slot = nodeCache.get(n);
    if (!slot) return undefined;
    const entry = slot.byForm[effectiveForm];
    if (!entry) return undefined;
    if (entry.funcApps > 0 && entry.finalPos !== finalPos) return undefined;
    if (entry.hasTokenCellSpacing && entry.depth !== depth) return undefined;
    return entry;
  }

  function setCachedNode(
    n: Node,
    effectiveForm: Form,
    entry: ExposedEntry,
  ): void {
    let slot = nodeCache.get(n);
    if (!slot) {
      slot = { byForm: [undefined, undefined, undefined] };
      nodeCache.set(n, slot);
    }
    slot.byForm[effectiveForm] = entry;
  }

  function findLeafFormReuse(
    n: Node,
    cleanedAttrs: Record<string, string>,
  ): ExposedEntry | undefined {
    const slot = nodeCache.get(n);
    if (!slot) return undefined;
    for (let f = 0; f < 3; f++) {
      const existing = slot.byForm[f];
      if (existing && attrsEqual(existing.node.attributes, cleanedAttrs)) {
        return existing;
      }
    }
    return undefined;
  }

  type ExposeWorkFrame = {
    parentNode: Node | null;
    parentForm: Form;
    parentCleanedAttrs: Record<string, string> | null;
    parentTextOverride: string | null;
    parentCacheable: boolean;
    raw: Node[];
    sequence: boolean;
    tokenCellSpacing: boolean;
    depth: number;
    rawIdx: number;
    outIdx: number;
    out: MathMLNode[];
    funcApps: number;
    hasTokenCellSpacing: boolean;
    /** Pending relation attributes carried from an incompatible previous relation. */
    pendingRelAttrs: Record<string, string> | null;
    /** SeqCache bookkeeping for growing committed arrays. */
    canUpdateSeqCache: boolean;
    committedLimit: number;
    nextSafeRawLen: number;
    nextSafeOutLen: number;
    nextSafeFuncApps: number;
    nextSafeHasSpacing: boolean;
    /** When waiting for a child node's recursive exposure to finish. */
    waitingChildNode: Node | null;
    waitingChildForm: Form;
    waitingAfterRawIdx: number;
    waitingSkipFuncApp: boolean;
    waitingMergedRelation: boolean;
  };

  function resolveLeafOrCached(
    n: Node,
    form: Form,
    depth: number,
    finalPos: number,
    stats: ExposeStats,
  ): ExposedEntry | null {
    if (n.html) {
      stats.reusedNodes++;
      return {
        node: n.html,
        funcApps: 0,
        hasTokenCellSpacing: false,
        finalPos,
        depth,
      };
    }
    const effectiveForm: Form = n.kind === K.mo && !n.rawAttrs ? form : 0;
    const hit = getCachedNode(n, effectiveForm, depth, finalPos);
    if (hit) {
      stats.reusedNodes++;
      return hit;
    }
    if (n.children.length === 0) {
      const cleaned = cleanAttrsInto(n, { ...n.attributes }, effectiveForm);
      if (n.kind === K.mo && !n.rawAttrs) {
        const reused = findLeafFormReuse(n, cleaned);
        if (reused) {
          setCachedNode(n, effectiveForm, reused);
          stats.reusedNodes++;
          return reused;
        }
      }
      const mathml: MathMLNode = {
        kind: tags[n.kind],
        attributes: cleaned,
        children: EMPTY_CHILDREN,
        text: n.text,
        start: n.start,
      };
      copyPackageMark(n, mathml);
      stats.createdNodes++;
      const entry: ExposedEntry = {
        node: mathml,
        funcApps: 0,
        hasTokenCellSpacing: false,
        finalPos,
        depth,
      };
      setCachedNode(n, effectiveForm, entry);
      return entry;
    }
    return null;
  }

  function makeFrame(
    parentNode: Node | null,
    parentForm: Form,
    parentCleanedAttrs: Record<string, string> | null,
    raw: Node[],
    sequence: boolean,
    tokenCellSpacing: boolean,
    depth: number,
    finalPos: number,
    stats: ExposeStats,
    parentTextOverride: string | null = null,
    parentCacheable = true,
  ): ExposeWorkFrame {
    const committedLen = committedLengths.get(raw) ?? 0;
    const committedLimit = committedLen >= 2 ? committedLen - 1 : 0;
    let rawIdx = 0;
    let outIdx = 0;
    let out: MathMLNode[] = [];
    let funcApps = 0;
    let hasSpacing = tokenCellSpacing;
    let nextSafeRawLen = 0;
    let nextSafeOutLen = 0;
    let nextSafeFuncApps = 0;
    let nextSafeHasSpacing = tokenCellSpacing;

    const canUseSeqCache = !tokenCellSpacing && raw.length >= 2 && committedLimit >= 1;
    if (canUseSeqCache) {
      const cached = seqCache.get(raw);
      if (
        cached &&
        cached.sequence === sequence &&
        cached.safeRawLen > 0 &&
        cached.safeRawLen <= committedLimit &&
        cached.safeRawLen < raw.length &&
        (cached.funcApps === 0 || cached.finalPos === finalPos) &&
        !cached.hasTokenCellSpacing
      ) {
        rawIdx = cached.safeRawLen;
        outIdx = cached.exposed.length;
        out = cached.exposed.slice();
        funcApps = cached.funcApps;
        hasSpacing = cached.hasTokenCellSpacing;
        nextSafeRawLen = cached.safeRawLen;
        nextSafeOutLen = cached.exposed.length;
        nextSafeFuncApps = cached.funcApps;
        nextSafeHasSpacing = cached.hasTokenCellSpacing;
        stats.reusedNodes += cached.exposed.length;
      }
    }

    return {
      parentNode,
      parentForm,
      parentCleanedAttrs,
      parentTextOverride,
      parentCacheable,
      raw,
      sequence,
      tokenCellSpacing,
      depth,
      rawIdx,
      outIdx,
      out,
      funcApps,
      hasTokenCellSpacing: hasSpacing,
      pendingRelAttrs: null,
      canUpdateSeqCache: canUseSeqCache,
      committedLimit,
      nextSafeRawLen,
      nextSafeOutLen,
      nextSafeFuncApps,
      nextSafeHasSpacing,
      waitingChildNode: null,
      waitingChildForm: 0,
      waitingAfterRawIdx: 0,
      waitingSkipFuncApp: false,
      waitingMergedRelation: false,
    };
  }

  function finishExposedChild(
    frame: ExposeWorkFrame,
    childNode: Node,
    entry: ExposedEntry,
    finalPos: number,
    stats: ExposeStats,
  ): void {
    frame.out.push(entry.node);
    frame.outIdx++;
    frame.funcApps += entry.funcApps;
    if (entry.hasTokenCellSpacing) frame.hasTokenCellSpacing = true;

    const rawIdxAfter = frame.waitingAfterRawIdx;
    const skipFuncApp = frame.waitingSkipFuncApp;
    const mergedRelation = frame.waitingMergedRelation;
    frame.waitingSkipFuncApp = false;
    frame.waitingMergedRelation = false;

    // Check function application after childNode (mirrors Parser.finish lines 1797-1813).
    if (
      !skipFuncApp &&
      frame.sequence &&
      childNode.op &&
      rawIdxAfter < frame.raw.length &&
      (childNode.text || hasContent(childNode)) &&
      isFunctionArgument(frame.raw[rawIdxAfter])
    ) {
      const appNode: MathMLNode = {
        kind: "mo",
        attributes: { "data-mjx-texclass": "NONE" },
        children: EMPTY_CHILDREN,
        text: "⁡",
        start: finalPos,
      };
      frame.out.push(appNode);
      frame.outIdx++;
      frame.funcApps++;
      stats.createdNodes++;
    }

    frame.rawIdx = rawIdxAfter;
    // Advance SeqCache safe frontier only when neither this node nor any neighbor
    // it inspected (op lookahead or relation merge lookahead) can mutate on future chunks.
    // Indices `< committedLimit` are deeply immutable; `raw[committedLimit]` is the
    // last committed node and may still be wrapped/mutated by ^, _, ', or \limits.
    const canAdvance = mergedRelation
      ? frame.canUpdateSeqCache &&
        !frame.pendingRelAttrs &&
        rawIdxAfter < frame.committedLimit &&
        rawIdxAfter < frame.raw.length &&
        !frame.raw[rawIdxAfter].relation &&
        !frame.hasTokenCellSpacing
      : frame.canUpdateSeqCache &&
        !frame.pendingRelAttrs &&
        rawIdxAfter <= frame.committedLimit &&
        rawIdxAfter < frame.raw.length &&
        !childNode.relation &&
        !(frame.sequence && childNode.op && rawIdxAfter >= frame.committedLimit) &&
        !frame.hasTokenCellSpacing;
    if (canAdvance) {
      frame.nextSafeRawLen = rawIdxAfter;
      frame.nextSafeOutLen = frame.out.length;
      frame.nextSafeFuncApps = frame.funcApps;
      frame.nextSafeHasSpacing = frame.hasTokenCellSpacing;
    }
  }

  function exposeRoot(
    resultNodes: Node[],
    rootAttrs: Record<string, string>,
    finalPos: number,
    parserNodes: number,
    maxNodes: number,
    stats: ExposeStats,
  ): MathMLNode {
    const stack: ExposeWorkFrame[] = [
      makeFrame(null, 0, null, resultNodes, true, false, 0, finalPos, stats),
    ];
    let rootChildren: MathMLNode[] = EMPTY_CHILDREN;
    let totalFuncApps = 0;

    while (stack.length) {
      const frame = stack[stack.length - 1];
      let paused = false;

      while (frame.rawIdx < frame.raw.length) {
        const i = frame.rawIdx;
        const n = frame.raw[i];
        const curLen = frame.outIdx + (frame.raw.length - i);
        const form = formFor(frame.outIdx, curLen);

        if (frame.tokenCellSpacing && n.kind === K.mtd) {
          frame.out.push({
            kind: "#text",
            attributes: {},
            children: EMPTY_CHILDREN,
            text: " ".repeat(2 * (frame.depth + 1)),
            start: n.start,
          });
          stats.createdNodes++;
        }

        // Relation merging path: only triggers when in a sequence and n is a relation
        // that either carries pendingRelAttrs from a prior incompatible relation OR
        // is followed immediately by another relation (and doesn't emit funcApp in between).
        const willInsertFuncApp =
          frame.sequence &&
          n.op !== 0 &&
          i + 1 < frame.raw.length &&
          (n.text || hasContent(n)) &&
          isFunctionArgument(frame.raw[i + 1]);

        const nextIsRelation =
          frame.sequence &&
          n.kind === K.mo &&
          n.relation &&
          !willInsertFuncApp &&
          i + 1 < frame.raw.length &&
          frame.raw[i + 1].relation;

        if (
          frame.sequence &&
          n.kind === K.mo &&
          n.relation &&
          (frame.pendingRelAttrs !== null || nextIsRelation)
        ) {
          const baseAttrs = frame.pendingRelAttrs ?? { ...n.attributes };
          frame.pendingRelAttrs = null;
          const attrs = cleanAttrsInto(n, baseAttrs, form);
          let text = n.text;
          let j = i + 1;

          if (willInsertFuncApp) {
            // Rare edge: op && relation both set; preserve n.children if present, then emit funcApp.
            if (n.children.length > 0) {
              frame.waitingAfterRawIdx = j;
              frame.waitingChildNode = n;
              frame.waitingChildForm = 0;
              frame.waitingSkipFuncApp = false;
              frame.waitingMergedRelation = false;
              stack.push(
                makeFrame(
                  n,
                  0,
                  attrs,
                  n.children,
                  isSequenceKind(n.kind),
                  Boolean(n.tokenCellSpacing),
                  frame.depth + 1,
                  finalPos,
                  stats,
                  text,
                  false,
                ),
              );
              paused = true;
              break;
            }
            const mathml: MathMLNode = {
              kind: tags[n.kind],
              attributes: attrs,
              children: EMPTY_CHILDREN,
              text,
              start: n.start,
            };
            copyPackageMark(n, mathml);
            frame.out.push(mathml);
            frame.outIdx++;
            stats.createdNodes++;
            frame.out.push({
              kind: "mo",
              attributes: { "data-mjx-texclass": "NONE" },
              children: EMPTY_CHILDREN,
              text: "⁡",
              start: finalPos,
            });
            frame.outIdx++;
            frame.funcApps++;
            stats.createdNodes++;
            frame.rawIdx = j;
            continue;
          }

          while (j < frame.raw.length) {
            const next = frame.raw[j];
            if (!next.relation) break;
            const mergeCurLen = frame.outIdx + 1 + (frame.raw.length - j);
            const nextForm = formFor(frame.outIdx + 1, mergeCurLen);
            const nextAttrs = cleanAttrsInto(
              next,
              { ...next.attributes },
              nextForm,
            );
            if (!compatible(attrs, nextAttrs)) {
              attrs.rspace ??= "0pt";
              nextAttrs.lspace ??= "0pt";
              frame.pendingRelAttrs = nextAttrs;
              break;
            }
            if (nextAttrs.stretchy === "false") attrs.stretchy = "false";
            text += next.text;
            attrs["data-mjx-texclass"] = "REL";
            j++;
          }

          // Decorated relation nodes (e.g. empheq) can carry children and tokenCellSpacing.
          if (n.children.length > 0) {
            frame.waitingAfterRawIdx = j;
            frame.waitingChildNode = n;
            frame.waitingChildForm = 0;
            frame.waitingSkipFuncApp = true;
            frame.waitingMergedRelation = true;
            stack.push(
              makeFrame(
                n,
                0,
                attrs,
                n.children,
                isSequenceKind(n.kind),
                Boolean(n.tokenCellSpacing),
                frame.depth + 1,
                finalPos,
                stats,
                text,
                false,
              ),
            );
            paused = true;
            break;
          }

          const mathml: MathMLNode = {
            kind: tags[n.kind],
            attributes: attrs,
            children: EMPTY_CHILDREN,
            text,
            start: n.start,
          };
          copyPackageMark(n, mathml);
          frame.out.push(mathml);
          frame.outIdx++;
          stats.createdNodes++;
          frame.rawIdx = j;
          if (
            frame.canUpdateSeqCache &&
            !frame.pendingRelAttrs &&
            j < frame.committedLimit &&
            j < frame.raw.length &&
            !frame.raw[j].relation &&
            !frame.hasTokenCellSpacing
          ) {
            frame.nextSafeRawLen = j;
            frame.nextSafeOutLen = frame.out.length;
            frame.nextSafeFuncApps = frame.funcApps;
            frame.nextSafeHasSpacing = frame.hasTokenCellSpacing;
          }
          continue;
        }

        // Standard (non-merged) child node exposure: check leaf / cache first.
        frame.waitingAfterRawIdx = i + 1;
        const immediate = resolveLeafOrCached(
          n,
          form,
          frame.depth + 1,
          finalPos,
          stats,
        );
        if (immediate !== null) {
          finishExposedChild(frame, n, immediate, finalPos, stats);
          continue;
        }

        // Recurse via explicit stack into n.children.
        const effectiveForm: Form = n.kind === K.mo && !n.rawAttrs ? form : 0;
        const cleaned = cleanAttrsInto(n, { ...n.attributes }, effectiveForm);
        frame.waitingChildNode = n;
        frame.waitingChildForm = effectiveForm;
        stack.push(
          makeFrame(
            n,
            effectiveForm,
            cleaned,
            n.children,
            isSequenceKind(n.kind),
            Boolean(n.tokenCellSpacing),
            frame.depth + 1,
            finalPos,
            stats,
          ),
        );
        paused = true;
        break;
      }

      if (paused) continue;
      stack.pop();

      if (frame.canUpdateSeqCache && frame.nextSafeRawLen > 0) {
        const existing = seqCache.get(frame.raw);
        if (
          !existing ||
          frame.nextSafeRawLen > existing.safeRawLen ||
          existing.finalPos !== finalPos
        ) {
          seqCache.set(frame.raw, {
            sequence: frame.sequence,
            safeRawLen: frame.nextSafeRawLen,
            exposed: frame.out.slice(0, frame.nextSafeOutLen),
            funcApps: frame.nextSafeFuncApps,
            hasTokenCellSpacing: frame.nextSafeHasSpacing,
            finalPos,
          });
        }
      }

      if (frame.parentNode === null) {
        rootChildren = frame.out;
        totalFuncApps = frame.funcApps;
      } else {
        const pNode = frame.parentNode;
        const mathml: MathMLNode = {
          kind: tags[pNode.kind],
          attributes: frame.parentCleanedAttrs!,
          children: frame.out,
          text: frame.parentTextOverride ?? pNode.text,
          start: pNode.start,
        };
        copyPackageMark(pNode, mathml);
        stats.createdNodes++;
        const entry: ExposedEntry = {
          node: mathml,
          funcApps: frame.funcApps,
          hasTokenCellSpacing: frame.hasTokenCellSpacing,
          finalPos,
          depth: frame.depth,
        };
        if (frame.parentCacheable) {
          setCachedNode(pNode, frame.parentForm, entry);
        }
        const parent = stack[stack.length - 1];
        const waiting = parent.waitingChildNode!;
        parent.waitingChildNode = null;
        finishExposedChild(parent, waiting, entry, finalPos, stats);
      }
    }

    if (parserNodes + totalFuncApps + 1 > maxNodes) {
      throw new ParseError("Node limit exceeded", finalPos);
    }

    stats.createdNodes++;
    return {
      kind: "math",
      attributes: rootAttrs,
      children: rootChildren,
      text: "",
      start: finalPos,
    };
  }

  function recordCommittedArray(nodes: Node[], len: number): void {
    committedLengths.set(nodes, len);
  }

  function recordCommittedFrames(frames: readonly Frame[]): void {
    for (let i = 0; i < frames.length; i++) {
      committedLengths.set(frames[i].nodes, frames[i].nodes.length);
    }
  }

  return { exposeRoot, recordCommittedArray, recordCommittedFrames };
}

export function createStreamParser(input: ParseOptions = {}): StreamParser {
  const { options: resolvedOptions, configuration: baseConfiguration } =
    configure(input);
  const lowerer: OutputLowerer = createOutputLowerer(resolvedOptions);

  // Structural correctness gate:
  // Only `prior` and the three configuration/option-mutating packages
  // (`setoptions`, `require`, `autoload`) can alter `p.configuration`,
  // `p.options` (including `output`, `tagSide`, `maxNodes`, `numberPattern`),
  // or carry cross-parse prior session side effects that diverge under partial
  // vs strict mode. When none of those are active, `p.configuration` and all
  // non-`partial` options are immutable by construction, so the incremental
  // fast path runs with exact parity; otherwise we delegate directly to batch
  // `parseToMathMLAst` with structural reconciliation to preserve === identity.
  const useBatchFallback =
    Boolean(resolvedOptions.prior?.length) ||
    baseConfiguration.packages.some(
      (pkg) =>
        pkg.name === "setoptions" ||
        pkg.name === "require" ||
        pkg.name === "autoload",
    );

  const inputCopy = cloneInputOptions(input);
  const finishPartial = Boolean(resolvedOptions.partial);
  const maxTokens = resolvedOptions.maxTokens ?? 200000;
  const maxNodes = resolvedOptions.maxNodes ?? 100000;
  const exposer = useBatchFallback ? null : createIncrementalExposer();

  let buffer = "";
  let committedOffset = 0;
  let committedScannedTokens = 0;
  let committedConsumed = 0;
  // True if a committed partial:true step ran a partial-only branch (e.g. tagText
  // inner parse or Stream.push flushing a partial-peeked token) that can differ
  // from strict partial:false on finish().
  let committedPartialRisk = false;

  // Incremental scan verification state (matches batch scan() error precedence).
  let scanVerifiedOffset = 0;
  let scanVerifiedTokens = 0;
  let permanentScanError: ParseError | null = null;

  // Permanent parse error state (errors raised strictly before touching EOF).
  let permanentParseError: unknown = null;

  // Lazy-initialized persistent committed parser (fast incremental path only).
  let parser: Parser | null = null;

  // Cache for identical no-op updates (fast path) and previous AST (fallback path).
  let lastResultKey: { effectiveLen: number; partial: boolean; hasError: boolean } | null = null;
  let lastResultAst: MathMLNode | null = null;
  let lastFallbackAst: MathMLNode | null = null;

  const stats: StreamParserStats = {
    updates: 0,
    last: {
      rereadChars: 0,
      rereadTokens: 0,
      createdNodes: 0,
      reusedNodes: 0,
      inputLength: 0,
      committedOffset: 0,
    },
    totalRereadChars: 0,
    totalRereadTokens: 0,
    totalCreatedNodes: 0,
    totalReusedNodes: 0,
    maxRereadChars: 0,
    maxCreatedNodes: 0,
    inputLength: 0,
    committedOffset: 0,
  };

  function recordUpdate(update: StreamUpdateStats): void {
    stats.updates++;
    stats.last = update;
    stats.totalRereadChars += update.rereadChars;
    stats.totalRereadTokens += update.rereadTokens;
    stats.totalCreatedNodes += update.createdNodes;
    stats.totalReusedNodes += update.reusedNodes;
    if (update.rereadChars > stats.maxRereadChars)
      stats.maxRereadChars = update.rereadChars;
    if (update.createdNodes > stats.maxCreatedNodes)
      stats.maxCreatedNodes = update.createdNodes;
    stats.inputLength = update.inputLength;
    stats.committedOffset = update.committedOffset;
  }

  function runBatchFallback(forcePartial: boolean | null): MathMLNode {
    const cloned = cloneInputOptions(inputCopy);
    const opts =
      forcePartial === null ? cloned : { ...cloned, partial: forcePartial };
    let freshAst: MathMLNode;
    try {
      freshAst = parseToMathMLAst(buffer, opts);
    } catch (error) {
      lastFallbackAst = null;
      lastResultAst = null;
      lastResultKey = null;
      throw error;
    }
    const reconciled = reconcileMathML(lastFallbackAst ?? lastResultAst, freshAst);
    lastFallbackAst = reconciled.node;
    lastResultAst = reconciled.node;
    lastResultKey = null;
    recordUpdate({
      rereadChars: buffer.length,
      rereadTokens: 0,
      createdNodes: reconciled.totalNodes,
      reusedNodes: reconciled.reusedNodes,
      inputLength: buffer.length,
      committedOffset: 0,
    });
    return reconciled.node;
  }

  function ensureParser(): Parser {
    if (parser) return parser;
    const initOpts = cloneInputOptions(resolvedOptions);
    const created = new Parser("", initOpts, baseConfiguration, sessionState());
    parser = created;
    exposer!.recordCommittedFrames(created.frames);
    return created;
  }

  /** Incrementally verify newly arrived chars for scan() errors & token limits. */
  function verifyScan(effectiveLen: number, partial: boolean): ParseError | null {
    if (permanentScanError) return permanentScanError;
    let i = scanVerifiedOffset;
    let count = scanVerifiedTokens;
    while (i < effectiveLen) {
      const start = i;
      const c = buffer.charCodeAt(i++);
      if (count >= maxTokens) {
        permanentScanError = new ParseError("Token limit exceeded", start);
        return permanentScanError;
      }
      if (
        (c < 32 && c !== 9 && c !== 10 && c !== 13) ||
        (c >= 0xdc00 && c <= 0xdfff) ||
        c === 0xfffe ||
        c === 0xffff
      ) {
        permanentScanError = new ParseError("Invalid XML character", start);
        return permanentScanError;
      }
      if (c === 92) {
        if (i < effectiveLen && letter(buffer.charCodeAt(i))) {
          while (i < effectiveLen && letter(buffer.charCodeAt(i))) i++;
          if (i === effectiveLen) {
            // Extendable control word at end: verified for now, re-checked next chunk.
            count++;
            break;
          }
        } else if (i < effectiveLen) {
          const next = buffer.charCodeAt(i);
          if (
            (next < 32 && next !== 9 && next !== 10 && next !== 13) ||
            (next >= 0xd800 && next <= 0xdfff) ||
            next === 0xfffe ||
            next === 0xffff
          ) {
            permanentScanError = new ParseError(
              "Invalid control sequence character",
              start,
            );
            return permanentScanError;
          }
          i++;
        } else {
          // Bare trailing backslash: extendable on next chunk.
          count++;
          break;
        }
        count++;
        scanVerifiedOffset = i;
        scanVerifiedTokens = count;
      } else {
        if (c >= 0xd800 && c <= 0xdbff) {
          const low = i < effectiveLen ? buffer.charCodeAt(i) : 0;
          if (!(low >= 0xdc00 && low <= 0xdfff)) {
            const err = new ParseError("Invalid XML character", start);
            if (!partial && i >= buffer.length) return err;
            permanentScanError = err;
            return err;
          }
          i++;
        }
        count++;
        scanVerifiedOffset = i;
        scanVerifiedTokens = count;
      }
    }
    return null;
  }

  function runUpdate(partial: boolean, chunkLen: number): MathMLNode {
    const lastCode = buffer.length ? buffer.charCodeAt(buffer.length - 1) : 0;
    const effectiveLen =
      partial && lastCode >= 0xd800 && lastCode <= 0xdbff
        ? buffer.length - 1
        : buffer.length;

    // 1. Scan verification always runs before initializers/parsing and formats with baseConfiguration.
    const scanErr = verifyScan(effectiveLen, partial);
    if (scanErr) {
      lastResultKey = null;
      lastResultAst = null;
      const errAst = lowerer.lower(
        formatParseError(
          scanErr,
          buffer,
          { ...resolvedOptions, partial },
          baseConfiguration,
        ),
      );
      recordUpdate({
        rereadChars: chunkLen,
        rereadTokens: 0,
        createdNodes: 3,
        reusedNodes: 0,
        inputLength: buffer.length,
        committedOffset,
      });
      return errAst;
    }

    // 2. Fast-path no-op when effective input and partial mode didn't change.
    if (
      lastResultAst &&
      lastResultKey &&
      lastResultKey.effectiveLen === effectiveLen &&
      lastResultKey.partial === partial &&
      !lastResultKey.hasError
    ) {
      recordUpdate({
        rereadChars: 0,
        rereadTokens: 0,
        createdNodes: 0,
        reusedNodes: 1,
        inputLength: buffer.length,
        committedOffset,
      });
      return lastResultAst;
    }

    // 3. Permanent parse error raised strictly before EOF on an earlier prefix.
    if (permanentParseError !== null) {
      lastResultKey = null;
      lastResultAst = null;
      const errAst = lowerer.lower(
        formatParseError(
          permanentParseError,
          buffer,
          { ...resolvedOptions, partial },
          baseConfiguration,
        ),
      );
      recordUpdate({
        rereadChars: 0,
        rereadTokens: 0,
        createdNodes: 3,
        reusedNodes: 0,
        inputLength: buffer.length,
        committedOffset,
      });
      return errAst;
    }

    let p: Parser | undefined;
    let lastCheckpoint: ParserCheckpoint | null = null;
    let committedTokenIndex = 0;
    let suffixTokens: Token[] = [];
    let rereadChars = 0;
    let rereadTokens = 0;
    const exposeStats: ExposeStats = { createdNodes: 0, reusedNodes: 0 };
    let finalAst: MathMLNode;
    let hadError = false;

    try {
      p = ensureParser();
      const effectiveSource =
        effectiveLen === buffer.length ? buffer : buffer.slice(0, effectiveLen);

      // 4. Scan only the uncommitted suffix starting from committedOffset.
      rereadChars = effectiveLen - committedOffset;
      suffixTokens = scanRange(
        effectiveSource,
        committedOffset,
        effectiveLen,
        committedScannedTokens,
        maxTokens,
      );
      rereadTokens = suffixTokens.length;

      // Trailing bare `\`, control word, or any control sequence that can match a longer
      // registered macro/extension/command name (per Parser.unfinishedControl) waits at EOF.
      p.source = effectiveSource;
      p.options.partial = partial;
      const lastTok = suffixTokens.length
        ? suffixTokens[suffixTokens.length - 1]
        : undefined;
      const hasExtendableTail =
        partial &&
        lastTok !== undefined &&
        lastTok[0] === -1 &&
        lastTok[2] === effectiveLen &&
        (lastTok[1] === lastTok[2] ||
          letter(effectiveSource.charCodeAt(lastTok[1])) ||
          p.unfinishedControl(lastTok));
      const eofLimit = hasExtendableTail
        ? suffixTokens.length - 1
        : suffixTokens.length;

      // 5. Save resting checkpoint, step forward committing safe prefix, then snapshot EOF.
      p.stream.resetStreaming(suffixTokens, eofLimit, committedConsumed);

      lastCheckpoint = saveCheckpoint(p, 0, committedConsumed);

      const activeParser = p;
      const onStep = partial
        ? () => {
            if (activeParser.stream.touchedEOF) return;
            if (!allFramesSnapshottable(activeParser.frames)) return;
            const pos = activeParser.stream.basePosition(suffixTokens);
            if (!pos || pos.index <= committedTokenIndex) return;
            committedTokenIndex = pos.index;
            lastCheckpoint = saveCheckpoint(activeParser, pos.index, pos.consumed);
          }
        : undefined;

      p.runStreamTokens(onStep);
      const resultNodes = p.finalizeStreamResult();
      if (partial && committedTokenIndex > 0) {
        for (let i = 0; i < lastCheckpoint.frames.length; i++) {
          const fs = lastCheckpoint.frames[i];
          exposer!.recordCommittedArray(fs.nodesRef, fs.nodesLen);
        }
      }
      const rootAttrs: Record<string, string> = {
        xmlns: NS,
        ...(p.options.display && !p.inline ? { display: "block" } : {}),
        ...(p.hsize ? { maxwidth: p.hsize, overflow: "linebreak" } : {}),
      };
      const rawAst = exposer!.exposeRoot(
        resultNodes,
        rootAttrs,
        p.position,
        p.nodes,
        maxNodes,
        exposeStats,
      );
      finalAst = lowerer.lower(rawAst);
    } catch (error) {
      hadError = true;
      const isParseErr =
        error instanceof ParseError ||
        (error instanceof Error && error.message === "Token limit exceeded");
      if (partial && p && !p.stream.touchedEOF && isParseErr) {
        permanentParseError = error;
      }
      finalAst = lowerer.lower(
        formatParseError(
          error,
          buffer,
          { ...resolvedOptions, partial },
          baseConfiguration,
        ),
      );
    } finally {
      // Restore committed parser back to the latest safe checkpoint.
      if (p && lastCheckpoint) {
        restoreCheckpoint(p, lastCheckpoint);
        if (partial && committedTokenIndex > 0) {
          committedOffset =
            committedTokenIndex < suffixTokens.length
              ? tokenStartOffset(suffixTokens[committedTokenIndex])
              : effectiveLen;
          committedScannedTokens += committedTokenIndex;
          committedConsumed = lastCheckpoint.consumed;
          if (lastCheckpoint.partialOnlyEffect) committedPartialRisk = true;
          // Unconditionally mark all committed stream tokens in the WeakSet so
          // any token retained across chunks (via macros, environments, begingroup,
          // or frame closures such as \sqrt[...]{...}) resolves live p.source
          // without leaking memory or colliding with options.macros.
          p.stream.registerInputTokens(suffixTokens, committedTokenIndex);
          exposer!.recordCommittedFrames(p.frames);
        }
      }
    }

    if (hadError) {
      lastResultKey = null;
      lastResultAst = null;
    } else {
      lastResultKey = { effectiveLen, partial, hasError: false };
      lastResultAst = finalAst;
    }

    recordUpdate({
      rereadChars,
      rereadTokens,
      createdNodes: exposeStats.createdNodes,
      reusedNodes: exposeStats.reusedNodes,
      inputLength: buffer.length,
      committedOffset,
    });
    return finalAst;
  }

  return {
    append(chunk: string): MathMLNode {
      if (typeof chunk !== "string") {
        throw new TypeError("TeX input must be a string");
      }
      buffer += chunk;
      return useBatchFallback ? runBatchFallback(true) : runUpdate(true, chunk.length);
    },
    finish(): MathMLNode {
      if (useBatchFallback) return runBatchFallback(null);
      if (
        !finishPartial &&
        (committedPartialRisk ||
          permanentParseError !== null ||
          (resolvedOptions.maxTokens !== undefined &&
            committedConsumed * 2 + 64 >= maxTokens))
      ) {
        return runBatchFallback(null);
      }
      return runUpdate(finishPartial, 0);
    },
    stats,
  };
}
