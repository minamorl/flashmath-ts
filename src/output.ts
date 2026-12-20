import type {MathMLNode, OutputOptions} from './ast.js';
import {packageMark} from './package-mark.js';
type PackageMark = ReturnType<typeof packageMark>;
import {variantName, variantText} from './native-variants.js';
import {addStyle, isCenterOver, nativeBBox, nativeCenterOver, nativeEnclosure, nativeTable, needsNativeTable, nativeHorizontalArrow, nativeCDVertical} from './native-layout.js';

// MathJax's mhchem glyph slots belong to its own font. Native MathML uses
// standard Unicode and MathML accents instead; see docs/packages-pkg-chem.md.
function glyph(code: number): string {
  switch (code) {
    case 0xe408: return '\u21cc';
    case 0xe410: return '\u2504';
    case 0xe428: return '\u27f5'; case 0xe429: return '\u27f6';
    case 0xe42a: return '\u27f7'; case 0xe42b: return '\u21c6';
    case 0xe42c: return '\u2190'; case 0xe42d: return '\u2192'; case 0xe42e: return '\u2194';
    default: return '';
  }
}
function compound(code: number) {
  return code === 0xe409 || code === 0xe40a || code >= 0xe411 && code <= 0xe413;
}
function codeOf(n: MathMLNode, mark = packageMark(n)) {
  return n.kind === 'mo' && n.text.length === 1 && mark === 'glyph' ? n.text.charCodeAt(0) : 0;
}
function arrowLabel(n: MathMLNode, mark = packageMark(n)) {
  if (n.kind !== 'mpadded' || mark !== 'arrow-label' && mark !== 'xarrow-label') return false;
  const kids = n.children;
  const len = kids.length;
  if (!len || kids[len - 1].kind !== 'mspace') return false;
  if (mark === 'xarrow-label' && len === 1) return false;
  const a = n.attributes, strut = kids[len - 1].attributes;
  return a.voffset === '-.2em' && a.height === '-.2em' && strut.depth === '.2em'
    || a.voffset === '.15em' && a.depth === '-.15em' && strut.height === '.75em';
}
function overline(n: MathMLNode): boolean {
  const kind = n.kind;
  if (kind !== 'mover' && kind !== 'munder') return false;
  const accent = n.children[1];
  return accent !== undefined && accent.kind === 'mo' && accent.text === '―' && accent.attributes.accent === 'true';
}
const nativeLongArrows: Record<string, string> = {'⟶': '→', '⟵': '←', '⟹': '⇒', '⟸': '⇐'};
function nativeGlyph(n: MathMLNode, code = codeOf(n)): MathMLNode {
  const text = glyph(code);
  const attributes = {...n.attributes};
  delete attributes['data-mjx-variant'];
  if (text) return {...n, text, attributes, children: []};
  // Fixed bond geometry follows the source font's em metrics. Accenting a
  // Unicode '=' or dash lets the browser choose incompatible glyph bearings.
  const arrow = code === 0xe409 || code === 0xe40a;
  const height = arrow ? .692 : code === 0xe411 ? .238 : .428;
  const result: MathMLNode = {...n, kind: 'mrow', text: '', attributes: {...attributes,
    'data-flashmath-chem': arrow ? 'harpoons' : 'bond',
    'aria-label': arrow ? '⇌' : code === 0xe411 ? '~-' : code === 0xe412 ? '~--' : '-~-',
  }, children: []};
  delete result.attributes.stretchy;
  addStyle(result, `display:inline-block;position:relative;${arrow ? 'min-width:1.463em;width:100%' : 'width:.828em'};height:${height}em;transform:translateY(${arrow ? '.098' : code === 0xe411 ? '-.131' : '-.036'}em);`);
  const stroke = (top: string, left: string, width: string, dashed = false) => {
    const child: MathMLNode = {kind: 'mrow', text: '', children: [], start: n.start, attributes: {'aria-hidden': 'true', 'data-flashmath-chem-stroke': dashed ? 'dashed' : 'solid', style: `display:block;position:absolute;top:${top};left:${left};width:${width};height:.048em;border-radius:.024em;${dashed ? 'background:repeating-linear-gradient(to right,currentColor 0em,currentColor .198em,transparent .198em,transparent .258em)' : 'background-color:currentColor'}`}};
    result.children.push(child); return child;
  };
  if (arrow) {
    const upperShort = code === 0xe40a;
    const upper = stroke('.226em', upperShort ? '.282em' : '.056em', upperShort ? 'calc(100% - .563em)' : 'calc(100% - .112em)');
    const lower = stroke('.419em', upperShort ? '.056em' : '.282em', upperShort ? 'calc(100% - .112em)' : 'calc(100% - .563em)');
    for (const [line, right] of [[upper, true], [lower, false]] as const) {
      line.children.push({kind: 'mrow', text: '', children: [], start: n.start, attributes: {'aria-hidden': 'true', 'data-flashmath-chem-head': right ? 'right' : 'left', style: `display:block;position:absolute;${right ? 'right:0;bottom:0' : 'left:0;top:0'};width:.25em;height:.273em;background-color:currentColor;clip-path:polygon(${right ? '100% 100%,0 0,28% 100%' : '0 0,100% 100%,72% 0'})`}});
    }
  } else {
    const count = code === 0xe411 ? 2 : 3;
    for (let i = 0; i < count; i++) stroke(`${i * .19}em`, '.057em', '.714em', code === 0xe413 ? i === 1 : i === 0);
  }
  if (arrow) {
    result.attributes.style = 'display:block;position:absolute;left:.2778em;right:.2778em;top:0;height:.692em;transform:translateY(.098em)';
    return {kind: 'mrow', text: '', start: n.start, attributes: {style: 'display:inline-block;position:relative;min-width:2.019em;width:100%;height:.692em'}, children: [result]};
  }
  return result;
}

function selfNeedsLowering(n: MathMLNode): boolean {
  const attrs = n.attributes;
  const variant = attrs['data-mjx-variant'] ?? attrs.mathvariant;
  const kind = n.kind;
  if (variant && (variant !== 'normal' && (variant !== 'italic' || kind !== 'mi' || !(n.text.length === 1 || n.text.length === 2 && n.text.codePointAt(0)! > 0xffff)) || kind === 'mstyle')) return true;
  // Package provenance belongs to layout nodes and private-slot operators.
  // Ordinary leaf tokens need only the variant check above.
  if (!n.children.length && (kind === 'mi' || kind === 'mn' || kind === 'mtext' || kind === 'mo' && !(n.text.length === 1 && n.text.charCodeAt(0) >= 0xe400 && n.text.charCodeAt(0) <= 0xe42e))) return false;
  const mark = packageMark(n);
  if (mark !== undefined) {
    const code = kind === 'mo' && n.text.length === 1 && mark === 'glyph' ? n.text.charCodeAt(0) : 0;
    if (glyph(code) || compound(code) || (mark === 'arrow-label' || mark === 'xarrow-label') && arrowLabel(n, mark) || mark === 'prescript' || mark === 'bbox-padding' || mark === 'cd-label' || mark === 'cd-vertical' || mark === 'cd-table') return true;
  }
  return Boolean(
    kind === 'menclose' || kind === 'mlabeledtr' || isCenterOver(n)
    || overline(n)
    || kind === 'mspace' && attrs.width?.startsWith('-')
    || needsNativeTable(n)
  );
}

function copyNode(n: MathMLNode, mark = packageMark(n)): MathMLNode {
  if (mark !== undefined) {
    if ((mark === 'arrow-label' || mark === 'xarrow-label') && arrowLabel(n, mark)) {
      // MathML Core treats +Nem as an absolute width, not added content width.
      // Keep the label's natural size and horizontal clearance; Core then
      // stretches the base operator to the widest over/underscript. Keep the
      // upper depth strut: italic ink can descend beyond its Core token box.
      return {...n, kind: 'mrow', attributes: n.children.length === 1 ? {} : {'data-flashmath-arrow-label': 'true', style: `padding-inline:${n.attributes.lspace ?? '0em'} calc(${n.attributes.width.slice(1)} - ${n.attributes.lspace ?? '0em'})`}, children: []};
    }
    if (mark === 'cd-label') {
      return {...n, kind: 'mrow', attributes: {'data-flashmath-arrow-label': 'true', style: 'padding-inline:.33em .34em'}, children: []};
    }
  }
  return {...n, attributes: {...n.attributes}, children: []};
}

function buildPrescriptNode(sourceChild: MathMLNode, base: MathMLNode): MathMLNode {
  const script = (which: number): MathMLNode => {
    const stack = [sourceChild.children[which]];
    while (stack.length) {
      const n = stack.pop();
      if (!n) continue;
      if (n.kind === 'mphantom') return {kind: n.children.length ? 'mrow' : 'none', attributes: {}, children: n.children, text: '', start: sourceChild.start};
      for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
    }
    return {kind: 'none', attributes: {}, children: [], text: '', start: sourceChild.start};
  };
  return {kind: 'mmultiscripts', attributes: {}, children: [base, {kind: 'mprescripts', attributes: {}, children: [], text: '', start: sourceChild.start}, script(1), script(2)], text: '', start: sourceChild.start};
}

function isOpBeforeNegSpace(child: MathMLNode, next: MathMLNode | undefined): boolean {
  return child.kind === 'mo' && next !== undefined && next.kind === 'mspace' && child.attributes['data-mjx-texclass'] === 'OP' && Boolean(next.attributes.width?.startsWith('-'));
}

function hasArrowOrCdLabel(children: readonly MathMLNode[]): boolean {
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    const m = packageMark(c);
    if (m === 'cd-label' || (m === 'arrow-label' || m === 'xarrow-label') && arrowLabel(c, m)) return true;
  }
  return false;
}

function applyPostOrder(input: MathMLNode, output: MathMLNode, variant: string, defaultSide: 'left' | 'right', isolateChildren: boolean, mark = packageMark(input)): boolean {
  // Use font-assemblable glyphs for annotated long arrows, preserving minsize.
  if (mark === 'glyph') output.text = nativeLongArrows[output.text] ?? output.text;
  const kind = output.kind;
  if (kind === 'mspace' && output.attributes.width?.startsWith('-')) {
    addStyle(output, `margin-inline-start:${output.attributes.width};`); output.attributes.width = '0em';
  }
  if ((kind === 'mover' || kind === 'munder' || kind === 'munderover') && hasArrowOrCdLabel(input.children)
    && output.children[0]?.kind === 'mo' && (output.children[0].text === '→' || output.children[0].text === '←')) {
    output.children[0] = nativeHorizontalArrow(output.children[0]);
  }
  if (variant) {
    const name = variantName(variant);
    if (kind === 'mi' || kind === 'mn' || kind === 'mo' || kind === 'mtext') {
      const mapped = kind === 'mtext' ? output.text : variantText(output.text, variant);
      // Remove variant keys before adding CSS, retaining fast attribute shapes
      // for text tokens such as verb's monospace output.
      delete output.attributes['data-mjx-variant'];
      if (kind === 'mi') output.attributes.mathvariant = 'normal';
      else delete output.attributes.mathvariant;
      if (name !== 'normal' && mapped === output.text && name !== 'script' && name !== 'bold-script') {
        if (name.includes('bold')) addStyle(output, 'font-weight:bold;');
        if (name.includes('italic') || name.includes('script')) addStyle(output, 'font-style:italic;');
        if (name.includes('sans-serif')) addStyle(output, 'font-family:sans-serif;');
        if (name === 'monospace') addStyle(output, 'font-family:monospace;');
      }
      // Distinct upstream NewCM calligraphic/script faces; load fonts.css for
      // deterministic glyphs. Other characters fall back to the math font.
      if (variant === '-tex-calligraphic' || variant === '-tex-bold-calligraphic')
        addStyle(output, `font-family:'Flashmath Calligraphic',math;font-style:normal;font-weight:${variant.includes('bold') ? 'bold' : 'normal'};`);
      else if (name === 'script' || name === 'bold-script')
        addStyle(output, `font-family:'Flashmath Script',math;font-style:normal;font-weight:${name.includes('bold') ? 'bold' : 'normal'};`);
      output.text = mapped;
    } else delete output.attributes.mathvariant;
  }
  const sem = output.attributes.semantics;
  if (sem !== undefined && sem.includes('bspr_prooflabel:')) {
    const right = sem.includes('bspr_prooflabel:right');
    output.kind = 'mrow';
    const attrs = output.attributes;
    delete attrs.width; delete attrs.height; delete attrs.depth; delete attrs.voffset; delete attrs.lspace;
    addStyle(output, `display:inline-flex;align-items:baseline;padding-${right ? 'left' : 'right'}:.5ex;transform:translateY(.25em);`);
  }
  let labeled = false;
  if (mark === 'cd-vertical') {
    if (isolateChildren) {
      const arrowIndex = output.children.findIndex(c => c.kind === 'mo');
      if (arrowIndex >= 0) {
        const arrow = output.children[arrowIndex];
        output.children[arrowIndex] = {...arrow, attributes: {...arrow.attributes}};
      }
    }
    nativeCDVertical(output);
  }
  else if (mark === 'bbox-padding') nativeBBox(output);
  else if (output.kind === 'menclose') Object.assign(output, nativeEnclosure(output));
  else if (isCenterOver(output)) nativeCenterOver(output);
  else if (output.kind === 'mtable') {
    labeled = output.children.some(n => n.kind === 'mlabeledtr');
    if (needsNativeTable(output)) {
      if (isolateChildren) {
        output.children = output.children.map(row => ({
          ...row,
          attributes: {...row.attributes},
          children: row.children.map(cell => ({...cell, attributes: {...cell.attributes}, children: [...cell.children]})),
        }));
      }
      nativeTable(output, defaultSide, mark === 'cd-table');
    }
  }
  if (overline(output)) {
    const under = output.kind === 'munder';
    Object.assign(output, nativeEnclosure({...output, attributes: {...output.attributes, notation: under ? 'bottom' : 'top', 'data-padding': '.1em', 'data-thickness': '.04em'}, children: [output.children[0]]}));
    output.attributes['data-flashmath-accent'] = under ? 'underline' : 'overline';
  }
  return labeled;
}

function canSelfPassthrough(input: MathMLNode, effectiveVariant: string, opBeforeNegSpace: boolean, mark = packageMark(input)): boolean {
  if (effectiveVariant || opBeforeNegSpace || mark !== undefined) return false;
  const kind = input.kind;
  if (kind === 'mspace' && input.attributes.width?.startsWith('-')) return false;
  if (input.attributes.semantics !== undefined && input.attributes.semantics.includes('bspr_prooflabel:')) return false;
  if (kind === 'menclose' || isCenterOver(input) || overline(input)) return false;
  if (kind === 'mtable' && (needsNativeTable(input) || input.children.some(c => c.kind === 'mlabeledtr'))) return false;
  if ((kind === 'mover' || kind === 'munder' || kind === 'munderover') && hasArrowOrCdLabel(input.children)) return false;
  return true;
}

/** Native output lowers renderer-specific layout to MathML Core and inline CSS.
 * MathJax output returns the original tree verbatim. Neither mode mutates input. */
export function mathMLForOutput(root: MathMLNode, options: OutputOptions = {}): MathMLNode {
  const mode = options.output === undefined ? 'native' : options.output;
  if (mode !== 'native' && mode !== 'mathjax') throw new TypeError('output must be native or mathjax');
  if (mode === 'mathjax') return root;
  const pending: MathMLNode[] = [root];
  let found = false;
  while (pending.length) {
    const n = pending.pop()!;
    const attrs = n.attributes;
    const variant = attrs['data-mjx-variant'] ?? attrs.mathvariant;
    const kind = n.kind;
    if (variant && (variant !== 'normal' && (variant !== 'italic' || kind !== 'mi' || !(n.text.length === 1 || n.text.length === 2 && n.text.codePointAt(0)! > 0xffff)) || kind === 'mstyle')) {
      found = true; break;
    }
    const kids = n.children;
    const len = kids.length;
    if (len === 0 && (kind === 'mi' || kind === 'mn' || kind === 'mtext' || kind === 'mo' && !(n.text.length === 1 && n.text.charCodeAt(0) >= 0xe400 && n.text.charCodeAt(0) <= 0xe42e))) continue;
    const mark = packageMark(n);
    if (mark !== undefined) {
      const code = kind === 'mo' && n.text.length === 1 && mark === 'glyph' ? n.text.charCodeAt(0) : 0;
      if (glyph(code) || compound(code) || (mark === 'arrow-label' || mark === 'xarrow-label') && arrowLabel(n, mark) || mark === 'prescript' || mark === 'bbox-padding' || mark === 'cd-label' || mark === 'cd-vertical' || mark === 'cd-table') {
        found = true; break;
      }
    }
    if (kind === 'menclose' || kind === 'mlabeledtr' || isCenterOver(n) || overline(n) || kind === 'mspace' && attrs.width?.startsWith('-') || needsNativeTable(n)) {
      found = true; break;
    }
    for (let i = 0; i < len; i++) pending.push(kids[i]);
  }
  if (!found) return root;
  const rootMark = packageMark(root);
  const result = copyNode(root, rootMark);
  const defaultSide = 'tagSide' in options && options.tagSide === 'left' ? 'left' : 'right';
  let hasLabels = false;
  type Job = {input: MathMLNode; output: MathMLNode; variant: string; mark: PackageMark; done: boolean};
  const work: Job[] = [{input: root, output: result, variant: '', mark: rootMark, done: false}];
  while (work.length) {
    const job = work[work.length - 1];
    const input = job.input, output = job.output;
    const variant = input.attributes['data-mjx-variant'] ?? input.attributes.mathvariant ?? job.variant;
    if (!job.done && input.children.length) {
      job.done = true;
      const sourceChildren = input.children;
      const isArrow = job.mark !== undefined && arrowLabel(input, job.mark);
      const childCount = sourceChildren.length - (isArrow && (sourceChildren.length === 1 || input.attributes.voffset === '.15em') ? 1 : 0);
      const outChildren = output.children;
      for (let i = 0; i < childCount; i++) {
        const sourceChild = sourceChildren[i];
        let child = sourceChild;
        let childMark = packageMark(child);
        // Native fallback italic glyphs can descend beyond their token boxes.
        // A .3em minimum depth clears them at text and script sizes.
        if (isArrow && i === sourceChildren.length - 1) {
          child = {...sourceChild, attributes: {depth: '.3em'}};
          childMark = undefined;
        }
        if (childMark === 'prescript' && sourceChildren[i + 3]) {
          child = buildPrescriptNode(sourceChild, sourceChildren[i + 3]);
          childMark = undefined;
          i += 3;
        }
        const cloned = copyNode(child, childMark);
        // A named TeX operator has a thin space before explicit negative
        // spacing. Core's generic multi-letter mo fallback uses 5mu instead.
        if (isOpBeforeNegSpace(child, sourceChildren[i + 1])) cloned.attributes.rspace = '0.1667em';
        outChildren.push(cloned);
        if (child.children.length) {
          work.push({input: child, output: cloned, variant, mark: childMark, done: false});
        } else {
          // Fast-path leaf completion without pushing/popping a second stack frame.
          const leafVariant = child.attributes['data-mjx-variant'] ?? child.attributes.mathvariant ?? variant;
          const leafCode = childMark === 'glyph' ? codeOf(child, childMark) : 0;
          if (leafCode && (glyph(leafCode) || compound(leafCode))) {
            Object.assign(cloned, nativeGlyph(child, leafCode));
          } else if (leafVariant || childMark !== undefined || cloned.kind === 'mspace' || cloned.attributes.semantics !== undefined || cloned.kind === 'menclose' || cloned.kind === 'mtable') {
            if (applyPostOrder(child, cloned, leafVariant, defaultSide, false, childMark)) hasLabels = true;
          }
        }
      }
      continue;
    }
    work.pop();
    const mark = job.mark;
    const code = mark === 'glyph' ? codeOf(input, mark) : 0;
    if (code && (glyph(code) || compound(code))) { Object.assign(output, nativeGlyph(input, code)); continue; }
    if (applyPostOrder(input, output, variant, defaultSide, false, mark)) hasLabels = true;
  }
  if (hasLabels && result.kind === 'math' && result.attributes.display === 'block') addStyle(result, 'width:100%;display:block;');
  return result;
}

export interface OutputLowerer {
  lower(root: MathMLNode): MathMLNode;
}

interface LoweredEntry {
  node: MathMLNode;
  hasLabels: boolean;
}

interface LowerCacheSlot {
  defaultEntry?: LoweredEntry;
  variants?: Map<string, LoweredEntry>;
}

interface PrescriptCacheEntry {
  base: MathMLNode;
  variant: string;
  entry: LoweredEntry;
}

interface NeedsPrefixMemo {
  children: MathMLNode[];
  firstNeedsIdx: number;
}

interface ContainerLowerMemo {
  kind: string;
  effectiveVariant: string;
  opBeforeNegSpace: boolean;
  sourceChildren: MathMLNode[];
  loweredChildren: MathMLNode[];
  hasPrescript: boolean;
  firstChangedIdx: number;
  firstLabelIdx: number;
}

const PREFIX_MEMO_THRESHOLD = 4;

/** Memoized incremental lowering for persistent path-copied AST versions.
 * Unchanged subtrees under the same lowering context return the exact same
 * lowered MathMLNode reference; lookahead dependencies invalidate cleanly. */
export function createOutputLowerer(options: OutputOptions & {tagSide?: string} = {}): OutputLowerer {
  const mode = options.output === undefined ? 'native' : options.output;
  if (mode !== 'native' && mode !== 'mathjax') throw new TypeError('output must be native or mathjax');
  if (mode === 'mathjax') return {lower: (root: MathMLNode) => root};
  const defaultSide: 'left' | 'right' = options.tagSide === 'left' ? 'left' : 'right';
  const needsCache = new WeakMap<MathMLNode, boolean>();
  const needsPrefixMemo = new WeakMap<MathMLNode, NeedsPrefixMemo>();
  const lowerCache = new WeakMap<MathMLNode, LowerCacheSlot>();
  const lowerPrefixMemo = new WeakMap<MathMLNode, ContainerLowerMemo>();
  const prescriptCache = new WeakMap<MathMLNode, PrescriptCacheEntry | PrescriptCacheEntry[]>();
  const labeledRootCache = new WeakMap<MathMLNode, MathMLNode>();

  function getCached(node: MathMLNode, effectiveVariant: string, opBeforeNegSpace: boolean): LoweredEntry | undefined {
    const slot = lowerCache.get(node);
    if (!slot) return undefined;
    if (!effectiveVariant && !opBeforeNegSpace) return slot.defaultEntry;
    return slot.variants?.get(`${opBeforeNegSpace ? '1' : '0'}:${effectiveVariant}`);
  }

  function setCached(node: MathMLNode, effectiveVariant: string, opBeforeNegSpace: boolean, entry: LoweredEntry): void {
    let slot = lowerCache.get(node);
    if (!slot) { slot = {}; lowerCache.set(node, slot); }
    if (!effectiveVariant && !opBeforeNegSpace) slot.defaultEntry = entry;
    else {
      if (!slot.variants) slot.variants = new Map();
      slot.variants.set(`${opBeforeNegSpace ? '1' : '0'}:${effectiveVariant}`, entry);
    }
  }

  function getPrescriptCached(owner: MathMLNode, base: MathMLNode, variant: string): LoweredEntry | undefined {
    const slot = prescriptCache.get(owner);
    if (!slot) return undefined;
    if (!Array.isArray(slot)) return slot.base === base && slot.variant === variant ? slot.entry : undefined;
    for (let i = 0; i < slot.length; i++) {
      const item = slot[i];
      if (item.base === base && item.variant === variant) return item.entry;
    }
    return undefined;
  }

  function setPrescriptCached(owner: MathMLNode, base: MathMLNode, variant: string, entry: LoweredEntry): void {
    const record: PrescriptCacheEntry = {base, variant, entry};
    const slot = prescriptCache.get(owner);
    if (!slot) { prescriptCache.set(owner, record); return; }
    if (!Array.isArray(slot)) {
      if (slot.base === base && slot.variant === variant) prescriptCache.set(owner, record);
      else prescriptCache.set(owner, [slot, record]);
      return;
    }
    const existing = slot.findIndex(item => item.base === base && item.variant === variant);
    if (existing >= 0) slot[existing] = record;
    else { if (slot.length >= 8) slot.shift(); slot.push(record); }
  }

  function subtreeNeedsLowering(root: MathMLNode): boolean {
    const rootKids = root.children;
    if (rootKids.length > PREFIX_MEMO_THRESHOLD) {
      const prev = needsPrefixMemo.get(rootKids[0]);
      if (prev !== undefined) {
        const firstIdx = prev.firstNeedsIdx;
        if (firstIdx < rootKids.length && rootKids[firstIdx] === prev.children[firstIdx]) {
          return true;
        }
      }
    }
    const rootHit = needsCache.get(root);
    if (rootHit !== undefined) return rootHit;
    const stack: {node: MathMLNode; index: number; memoAnchor: MathMLNode | null; prevMemo: NeedsPrefixMemo | null}[] = [{node: root, index: 0, memoAnchor: null, prevMemo: null}];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const n = top.node;
      const kids = n.children;
      if (top.index === 0 && top.memoAnchor === null) {
        const hit = needsCache.get(n);
        if (hit !== undefined) { stack.pop(); continue; }
        if (selfNeedsLowering(n)) { needsCache.set(n, true); stack.pop(); continue; }
        if (kids.length > PREFIX_MEMO_THRESHOLD) {
          const anchor = kids[0];
          const prev = needsPrefixMemo.get(anchor);
          if (prev !== undefined) {
            const firstIdx = prev.firstNeedsIdx;
            if (prev.children === kids) {
              needsCache.set(n, firstIdx < kids.length);
              stack.pop();
              continue;
            }
            if (firstIdx < kids.length && kids[firstIdx] === prev.children[firstIdx]) {
              needsCache.set(n, true);
              stack.pop();
              continue;
            }
            const maxP = kids.length < prev.children.length ? kids.length : prev.children.length;
            let p = 0;
            while (p < maxP && kids[p] === prev.children[p]) p++;
            top.index = p;
          }
          top.memoAnchor = anchor;
          top.prevMemo = prev ?? null;
        }
      } else if (top.index > 0 && needsCache.get(kids[top.index - 1])) {
        needsCache.set(n, true);
        if (top.memoAnchor !== null) {
          if (top.prevMemo !== null) { top.prevMemo.children = kids; top.prevMemo.firstNeedsIdx = top.index - 1; }
          else needsPrefixMemo.set(top.memoAnchor, {children: kids, firstNeedsIdx: top.index - 1});
        }
        stack.pop();
        continue;
      }
      let pushed = false;
      while (top.index < kids.length) {
        const child = kids[top.index++];
        if (!child.children.length) {
          const attrs = child.attributes;
          const ck = child.kind;
          if (
            attrs['data-mjx-variant'] === undefined &&
            attrs.mathvariant === undefined &&
            (ck === 'mi' || ck === 'mn' || ck === 'mtext' || (ck === 'mo' && (child.text.length !== 1 || child.text.charCodeAt(0) < 0xe400 || child.text.charCodeAt(0) > 0xe42e)))
          ) {
            continue;
          }
          if (selfNeedsLowering(child)) {
            needsCache.set(n, true);
            if (top.memoAnchor !== null) {
              if (top.prevMemo !== null) { top.prevMemo.children = kids; top.prevMemo.firstNeedsIdx = top.index - 1; }
              else needsPrefixMemo.set(top.memoAnchor, {children: kids, firstNeedsIdx: top.index - 1});
            }
            stack.pop();
            pushed = true;
            break;
          }
          continue;
        }
        const hit = needsCache.get(child);
        if (hit === true) {
          needsCache.set(n, true);
          if (top.memoAnchor !== null) {
            if (top.prevMemo !== null) { top.prevMemo.children = kids; top.prevMemo.firstNeedsIdx = top.index - 1; }
            else needsPrefixMemo.set(top.memoAnchor, {children: kids, firstNeedsIdx: top.index - 1});
          }
          stack.pop();
          pushed = true;
          break;
        }
        if (hit === undefined) {
          stack.push({node: child, index: 0, memoAnchor: null, prevMemo: null});
          pushed = true;
          break;
        }
      }
      if (!pushed) {
        needsCache.set(n, false);
        if (top.memoAnchor !== null) {
          if (top.prevMemo !== null) { top.prevMemo.children = kids; top.prevMemo.firstNeedsIdx = Infinity; }
          else needsPrefixMemo.set(top.memoAnchor, {children: kids, firstNeedsIdx: Infinity});
        }
        stack.pop();
      }
    }
    return needsCache.get(root)!;
  }

  type LowerFrame = {
    input: MathMLNode;
    mark: PackageMark;
    effectiveVariant: string;
    opBeforeNegSpace: boolean;
    cacheKeyNode: MathMLNode | null;
    prescriptOwner?: MathMLNode;
    prescriptBase?: MathMLNode;
    arrowParent: boolean;
    sourceChildren: MathMLNode[];
    childCount: number;
    nextIndex: number;
    prefixMemoSource: MathMLNode[] | null;
    prefixSafeLen: number;
    loweredChildren: MathMLNode[] | null;
    childrenChanged: boolean;
    childHasLabels: boolean;
    firstChangedIdx: number;
    firstLabelIdx: number;
    hasPrescript: boolean;
    canMemoPrefix: boolean;
    passthroughCandidate: boolean;
    waitingOriginal: MathMLNode | null;
    waitingIndex: number;
  };

  function materializeChildren(frame: LowerFrame, upTo: number): MathMLNode[] {
    if (frame.loweredChildren !== null) return frame.loweredChildren;
    const out = new Array<MathMLNode>(upTo);
    const src = frame.prefixMemoSource;
    const safe = frame.prefixSafeLen;
    if (src !== null) {
      const lim = safe < upTo ? safe : upTo;
      for (let i = 0; i < lim; i++) out[i] = src[i];
      for (let i = lim; i < upTo; i++) out[i] = frame.sourceChildren[i];
    } else {
      for (let i = 0; i < upTo; i++) out[i] = frame.sourceChildren[i];
    }
    frame.loweredChildren = out;
    return out;
  }

  function recordFrameChild(frame: LowerFrame, idx: number, entry: LoweredEntry): void {
    const changed = entry.node !== frame.waitingOriginal;
    if (changed) {
      if (!frame.childrenChanged) {
        frame.childrenChanged = true;
        if (idx < frame.firstChangedIdx) frame.firstChangedIdx = idx;
      }
      const arr = materializeChildren(frame, idx);
      arr.push(entry.node);
    } else if (frame.loweredChildren !== null) {
      frame.loweredChildren.push(entry.node);
    }
    if (entry.hasLabels) {
      if (!frame.childHasLabels && idx < frame.firstLabelIdx) frame.firstLabelIdx = idx;
      frame.childHasLabels = true;
    }
  }

  function resolveImmediateOrPush(
    stack: LowerFrame[],
    input: MathMLNode,
    inheritedVariant: string,
    opBeforeNegSpace: boolean,
    cacheKeyNode: MathMLNode | null,
    prescriptOwner?: MathMLNode,
    prescriptBase?: MathMLNode,
  ): LoweredEntry | null {
    const effectiveVariant = input.attributes['data-mjx-variant'] ?? input.attributes.mathvariant ?? inheritedVariant;
    if (cacheKeyNode) {
      const hit = getCached(cacheKeyNode, effectiveVariant, opBeforeNegSpace);
      if (hit) return hit;
    }
    const mark = packageMark(input);
    const code = mark === 'glyph' ? codeOf(input, mark) : 0;
    if (code && (glyph(code) || compound(code))) {
      const entry: LoweredEntry = {node: nativeGlyph(input, code), hasLabels: false};
      if (cacheKeyNode) setCached(cacheKeyNode, effectiveVariant, opBeforeNegSpace, entry);
      return entry;
    }
    const kids = input.children;
    if (!kids.length) {
      let entry: LoweredEntry;
      if (canSelfPassthrough(input, effectiveVariant, opBeforeNegSpace, mark)) {
        entry = {node: input, hasLabels: false};
      } else {
        const output = copyNode(input, mark);
        if (opBeforeNegSpace) output.attributes.rspace = '0.1667em';
        const labeled = applyPostOrder(input, output, effectiveVariant, defaultSide, true, mark);
        entry = {node: output, hasLabels: labeled};
      }
      if (cacheKeyNode) setCached(cacheKeyNode, effectiveVariant, opBeforeNegSpace, entry);
      if (prescriptOwner && prescriptBase) setPrescriptCached(prescriptOwner, prescriptBase, effectiveVariant, entry);
      return entry;
    }
    const arrowParent = mark !== undefined && arrowLabel(input, mark);
    const childCount = kids.length - (arrowParent && (kids.length === 1 || input.attributes.voffset === '.15em') ? 1 : 0);
    const kind = input.kind;
    const canMemoPrefix = childCount > PREFIX_MEMO_THRESHOLD
      && !arrowParent
      && mark === undefined
      && kind !== 'mtable'
      && kind !== 'menclose'
      && kind !== 'mover'
      && kind !== 'munder'
      && kind !== 'munderover';

    let nextIndex = 0;
    let prefixMemoSource: MathMLNode[] | null = null;
    let prefixSafeLen = 0;
    let loweredChildren: MathMLNode[] | null = null;
    let childrenChanged = childCount !== kids.length;
    let childHasLabels = false;
    let firstChangedIdx = childrenChanged ? 0 : Infinity;
    let firstLabelIdx = Infinity;

    if (canMemoPrefix) {
      const prev = lowerPrefixMemo.get(kids[0]);
      if (
        prev !== undefined
        && prev.sourceChildren !== kids
        && prev.kind === kind
        && prev.effectiveVariant === effectiveVariant
        && prev.opBeforeNegSpace === opBeforeNegSpace
        && !prev.hasPrescript
      ) {
        const prevSrc = prev.sourceChildren;
        const maxP = childCount < prevSrc.length ? childCount : prevSrc.length;
        let p = 0;
        while (p < maxP && kids[p] === prevSrc[p]) p++;
        let safeP = p;
        if ((p < prevSrc.length || p < childCount) && safeP > 0 && kids[safeP - 1].kind === 'mo') {
          safeP--;
        }
        if (safeP > 0) {
          nextIndex = safeP;
          prefixMemoSource = prev.loweredChildren;
          prefixSafeLen = safeP;
          if (prev.firstChangedIdx < safeP) {
            childrenChanged = true;
            firstChangedIdx = prev.firstChangedIdx;
            loweredChildren = prev.loweredChildren.slice(0, safeP);
          }
          if (prev.firstLabelIdx < safeP) {
            childHasLabels = true;
            firstLabelIdx = prev.firstLabelIdx;
          }
        }
      }
    }

    stack.push({
      input,
      mark,
      effectiveVariant,
      opBeforeNegSpace,
      cacheKeyNode,
      prescriptOwner,
      prescriptBase,
      arrowParent,
      sourceChildren: kids,
      childCount,
      nextIndex,
      prefixMemoSource,
      prefixSafeLen,
      loweredChildren,
      childrenChanged,
      childHasLabels,
      firstChangedIdx,
      firstLabelIdx,
      hasPrescript: false,
      canMemoPrefix,
      passthroughCandidate: !arrowParent && canSelfPassthrough(input, effectiveVariant, opBeforeNegSpace, mark),
      waitingOriginal: null,
      waitingIndex: 0,
    });
    return null;
  }

  function lower(root: MathMLNode): MathMLNode {
    if (!subtreeNeedsLowering(root)) return root;
    const stack: LowerFrame[] = [];
    let rootResult = resolveImmediateOrPush(stack, root, '', false, root);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      let paused = false;
      const src = frame.sourceChildren;
      while (frame.nextIndex < frame.childCount) {
        const i = frame.nextIndex;
        const sourceChild = src[i];
        let entry: LoweredEntry | null;
        if (frame.arrowParent && i === src.length - 1) {
          const replacement: MathMLNode = {...sourceChild, attributes: {depth: '.3em'}};
          frame.nextIndex = i + 1;
          frame.waitingOriginal = null;
          frame.waitingIndex = i;
          entry = resolveImmediateOrPush(stack, replacement, frame.effectiveVariant, false, null);
        } else {
          const childMark = packageMark(sourceChild);
          if (childMark === 'prescript') {
            frame.hasPrescript = true;
            if (src[i + 3]) {
              const base = src[i + 3];
              frame.nextIndex = i + 4;
              if (!frame.childrenChanged) {
                frame.childrenChanged = true;
                if (i < frame.firstChangedIdx) frame.firstChangedIdx = i;
                materializeChildren(frame, i);
              }
              frame.passthroughCandidate = false;
              frame.waitingOriginal = null;
              frame.waitingIndex = i;
              const hit = getPrescriptCached(sourceChild, base, frame.effectiveVariant);
              entry = hit ?? resolveImmediateOrPush(stack, buildPrescriptNode(sourceChild, base), frame.effectiveVariant, false, null, sourceChild, base);
            } else {
              const childOpNeg = isOpBeforeNegSpace(sourceChild, src[i + 1]);
              frame.nextIndex = i + 1;
              frame.waitingOriginal = childOpNeg ? null : sourceChild;
              frame.waitingIndex = i;
              entry = resolveImmediateOrPush(stack, sourceChild, frame.effectiveVariant, childOpNeg, sourceChild);
            }
          } else {
            const childOpNeg = isOpBeforeNegSpace(sourceChild, src[i + 1]);
            frame.nextIndex = i + 1;
            frame.waitingOriginal = childOpNeg ? null : sourceChild;
            frame.waitingIndex = i;
            entry = resolveImmediateOrPush(stack, sourceChild, frame.effectiveVariant, childOpNeg, sourceChild);
          }
        }
        if (entry === null) { paused = true; break; }
        recordFrameChild(frame, i, entry);
      }
      if (paused) continue;
      stack.pop();
      let entry: LoweredEntry;
      let prePostChildren: MathMLNode[];
      if (frame.passthroughCandidate && !frame.childrenChanged) {
        prePostChildren = frame.input.children;
        entry = {node: frame.input, hasLabels: frame.childHasLabels};
      } else {
        const output = copyNode(frame.input, frame.mark);
        prePostChildren = frame.loweredChildren ?? materializeChildren(frame, frame.childCount);
        output.children = prePostChildren;
        if (frame.opBeforeNegSpace) output.attributes.rspace = '0.1667em';
        const selfLabeled = applyPostOrder(frame.input, output, frame.effectiveVariant, defaultSide, true, frame.mark);
        entry = {node: output, hasLabels: frame.childHasLabels || selfLabeled};
      }
      if (frame.canMemoPrefix && !frame.hasPrescript && entry.node.children === prePostChildren && prePostChildren.length === frame.sourceChildren.length) {
        lowerPrefixMemo.set(frame.sourceChildren[0], {
          kind: frame.input.kind,
          effectiveVariant: frame.effectiveVariant,
          opBeforeNegSpace: frame.opBeforeNegSpace,
          sourceChildren: frame.sourceChildren,
          loweredChildren: entry.node.children,
          hasPrescript: false,
          firstChangedIdx: frame.firstChangedIdx,
          firstLabelIdx: frame.firstLabelIdx,
        });
      }
      if (frame.cacheKeyNode) setCached(frame.cacheKeyNode, frame.effectiveVariant, frame.opBeforeNegSpace, entry);
      else if (frame.prescriptOwner && frame.prescriptBase) setPrescriptCached(frame.prescriptOwner, frame.prescriptBase, frame.effectiveVariant, entry);
      if (stack.length) {
        const parent = stack[stack.length - 1];
        recordFrameChild(parent, parent.waitingIndex, entry);
      } else {
        rootResult = entry;
      }
    }
    let finalRoot = rootResult!.node;
    if (rootResult!.hasLabels && finalRoot.kind === 'math' && finalRoot.attributes.display === 'block') {
      let labeledRoot = labeledRootCache.get(finalRoot);
      if (!labeledRoot) {
        labeledRoot = {...finalRoot, attributes: {...finalRoot.attributes}};
        addStyle(labeledRoot, 'width:100%;display:block;');
        labeledRootCache.set(finalRoot, labeledRoot);
      }
      finalRoot = labeledRoot;
    }
    return finalRoot;
  }

  return {lower};
}
