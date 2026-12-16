import type {MathMLNode, OutputOptions} from './ast.js';
import {packageMark} from './package-mark.js';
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
function codeOf(n: MathMLNode) {
  return n.kind === 'mo' && n.text.length === 1 && packageMark(n)==='glyph' ? n.text.charCodeAt(0) : 0;
}
function arrowLabel(n: MathMLNode) {
  const mark=packageMark(n);
  if (n.kind !== 'mpadded' || mark!=='arrow-label'&&mark!=='xarrow-label' || n.children.at(-1)?.kind !== 'mspace') return false;
  if(mark==='xarrow-label'&&n.children.length===1)return false;
  const a = n.attributes, strut = n.children.at(-1)!.attributes;
  return a.voffset === '-.2em' && a.height === '-.2em' && strut.depth === '.2em'
    || a.voffset === '.15em' && a.depth === '-.15em' && strut.height === '.75em';
}
function overline(n:MathMLNode):boolean {
  const accent=n.children[1];
  return (n.kind==='mover'||n.kind==='munder')&&accent?.kind==='mo'&&accent.text==='―'&&accent.attributes.accent==='true';
}
const nativeLongArrows:Record<string,string>={'⟶':'→','⟵':'←','⟹':'⇒','⟸':'⇐'};
function nativeGlyph(n: MathMLNode): MathMLNode {
  const code = codeOf(n), text = glyph(code);
  const attributes = {...n.attributes};
  delete attributes['data-mjx-variant'];
  if (text) return {...n, text, attributes, children: []};
  // Fixed bond geometry follows the source font's em metrics. Accenting a
  // Unicode '=' or dash lets the browser choose incompatible glyph bearings.
  const arrow=code===0xe409||code===0xe40a;
  const height=arrow?.692:code===0xe411?.238:.428;
  const result:MathMLNode={...n,kind:'mrow',text:'',attributes:{...attributes,
    'data-flashmath-chem':arrow?'harpoons':'bond',
    'aria-label':arrow?'⇌':code===0xe411?'~-':code===0xe412?'~--':'-~-',
  },children:[]};
  delete result.attributes.stretchy;
  addStyle(result,`display:inline-block;position:relative;${arrow?'min-width:1.463em;width:100%':'width:.828em'};height:${height}em;transform:translateY(${arrow?'.098':code===0xe411?'-.131':'-.036'}em);`);
  const stroke=(top:string,left:string,width:string,dashed=false)=>{
    const child:MathMLNode={kind:'mrow',text:'',children:[],start:n.start,attributes:{'aria-hidden':'true','data-flashmath-chem-stroke':dashed?'dashed':'solid',style:`display:block;position:absolute;top:${top};left:${left};width:${width};height:.048em;border-radius:.024em;${dashed?'background:repeating-linear-gradient(to right,currentColor 0em,currentColor .198em,transparent .198em,transparent .258em)':'background-color:currentColor'}`}};
    result.children.push(child);return child;
  };
  if(arrow){
    const upperShort=code===0xe40a;
    const upper=stroke('.226em',upperShort?'.282em':'.056em',upperShort?'calc(100% - .563em)':'calc(100% - .112em)');
    const lower=stroke('.419em',upperShort?'.056em':'.282em',upperShort?'calc(100% - .112em)':'calc(100% - .563em)');
    for(const [line,right]of [[upper,true],[lower,false]] as const){
      line.children.push({kind:'mrow',text:'',children:[],start:n.start,attributes:{'aria-hidden':'true','data-flashmath-chem-head':right?'right':'left',style:`display:block;position:absolute;${right?'right:0;bottom:0':'left:0;top:0'};width:.25em;height:.273em;background-color:currentColor;clip-path:polygon(${right?'100% 100%,0 0,28% 100%':'0 0,100% 100%,72% 0'})`}});
    }
  }else{
    const count=code===0xe411?2:3;
    for(let i=0;i<count;i++)stroke(`${i*.19}em`,'.057em','.714em',code===0xe413?i===1:i===0);
  }
  if(arrow){
    result.attributes.style='display:block;position:absolute;left:.2778em;right:.2778em;top:0;height:.692em;transform:translateY(.098em)';
    return {kind:'mrow',text:'',start:n.start,attributes:{style:'display:inline-block;position:relative;min-width:2.019em;width:100%;height:.692em'},children:[result]};
  }
  return result;
}

function selfNeedsLowering(n: MathMLNode): boolean {
  const variant = n.attributes['data-mjx-variant'] ?? n.attributes.mathvariant;
  if (variant && (variant !== 'normal' && (variant !== 'italic' || n.kind !== 'mi' || !(n.text.length === 1 || n.text.length === 2 && n.text.codePointAt(0)! > 0xffff)) || n.kind === 'mstyle')) return true;
  // Package provenance belongs to layout nodes and private-slot operators.
  // Ordinary leaf tokens need only the variant check above.
  if (!n.children.length && (n.kind === 'mi' || n.kind === 'mn' || n.kind === 'mtext' || n.kind === 'mo' && !(n.text.length === 1 && n.text.charCodeAt(0) >= 0xe400 && n.text.charCodeAt(0) <= 0xe42e))) return false;
  const mark = packageMark(n), code = n.kind === 'mo' && n.text.length === 1 && mark === 'glyph' ? n.text.charCodeAt(0) : 0;
  return Boolean(glyph(code) || compound(code) || (mark === 'arrow-label' || mark === 'xarrow-label') && arrowLabel(n) || mark === 'prescript' || mark === 'bbox-padding'
    || n.kind === 'menclose' || n.kind === 'mlabeledtr' || isCenterOver(n)
    || overline(n)
    || mark === 'cd-label' || mark === 'cd-vertical' || mark === 'cd-table'
    || n.kind === 'mspace' && n.attributes.width?.startsWith('-')
    || needsNativeTable(n));
}

function copyNode(n: MathMLNode): MathMLNode {
  return arrowLabel(n)
    // MathML Core treats +Nem as an absolute width, not added content width.
    // Keep the label's natural size and horizontal clearance; Core then
    // stretches the base operator to the widest over/underscript. Keep the
    // upper depth strut: italic ink can descend beyond its Core token box.
    ? {...n, kind: 'mrow', attributes: n.children.length === 1 ? {} : {'data-flashmath-arrow-label': 'true', style: `padding-inline:${n.attributes.lspace ?? '0em'} calc(${n.attributes.width.slice(1)} - ${n.attributes.lspace ?? '0em'})`}, children: []}
    : packageMark(n) === 'cd-label'
    ? {...n, kind: 'mrow', attributes: {'data-flashmath-arrow-label': 'true', style: 'padding-inline:.33em .34em'}, children: []}
    : {...n, attributes: {...n.attributes}, children: []};
}

function buildPrescriptNode(sourceChild: MathMLNode, base: MathMLNode): MathMLNode {
  const script = (which: number): MathMLNode => {
    const stack = [sourceChild.children[which]];
    while (stack.length) {
      const n = stack.pop();
      if (!n) continue;
      if (n.kind === 'mphantom') return {kind: n.children.length ? 'mrow' : 'none', attributes: {}, children: n.children, text: '', start: sourceChild.start};
      for (const c of n.children) stack.push(c);
    }
    return {kind: 'none', attributes: {}, children: [], text: '', start: sourceChild.start};
  };
  return {kind: 'mmultiscripts', attributes: {}, children: [base, {kind: 'mprescripts', attributes: {}, children: [], text: '', start: sourceChild.start}, script(1), script(2)], text: '', start: sourceChild.start};
}

function isOpBeforeNegSpace(child: MathMLNode, next: MathMLNode | undefined): boolean {
  return child.kind === 'mo' && child.attributes['data-mjx-texclass'] === 'OP' && next?.kind === 'mspace' && Boolean(next.attributes.width?.startsWith('-'));
}

function applyPostOrder(input: MathMLNode, output: MathMLNode, variant: string, defaultSide: 'left' | 'right', isolateChildren: boolean): boolean {
  // Use font-assemblable glyphs for annotated long arrows, preserving minsize.
  if (packageMark(input) === 'glyph') output.text = nativeLongArrows[output.text] ?? output.text;
  if (output.kind === 'mspace' && output.attributes.width?.startsWith('-')) {
    addStyle(output, `margin-inline-start:${output.attributes.width};`); output.attributes.width = '0em';
  }
  if (['mover', 'munder', 'munderover'].includes(output.kind) && input.children.some(c => arrowLabel(c) || packageMark(c) === 'cd-label')
    && output.children[0]?.kind === 'mo' && ['→', '←'].includes(output.children[0].text)) {
    output.children[0] = nativeHorizontalArrow(output.children[0]);
  }
  if (variant) {
    const name = variantName(variant);
    if (['mi', 'mn', 'mo', 'mtext'].includes(output.kind)) {
      const mapped = output.kind === 'mtext' ? output.text : variantText(output.text, variant);
      // Remove variant keys before adding CSS, retaining fast attribute shapes
      // for text tokens such as verb's monospace output.
      delete output.attributes['data-mjx-variant'];
      if (output.kind === 'mi') output.attributes.mathvariant = 'normal';
      else delete output.attributes.mathvariant;
      if (name !== 'normal' && mapped === output.text && !['script', 'bold-script'].includes(name)) {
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
  if (output.attributes.semantics?.includes('bspr_prooflabel:')) {
    const right = output.attributes.semantics.includes('bspr_prooflabel:right');
    output.kind = 'mrow';
    for (const key of ['width', 'height', 'depth', 'voffset', 'lspace']) delete output.attributes[key];
    addStyle(output, `display:inline-flex;align-items:baseline;padding-${right ? 'left' : 'right'}:.5ex;transform:translateY(.25em);`);
  }
  let labeled = false;
  if (packageMark(input) === 'cd-vertical') {
    if (isolateChildren) {
      const arrowIndex = output.children.findIndex(c => c.kind === 'mo');
      if (arrowIndex >= 0) {
        const arrow = output.children[arrowIndex];
        output.children[arrowIndex] = {...arrow, attributes: {...arrow.attributes}};
      }
    }
    nativeCDVertical(output);
  }
  else if (packageMark(input) === 'bbox-padding') nativeBBox(output);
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
      nativeTable(output, defaultSide, packageMark(input) === 'cd-table');
    }
  }
  if (overline(output)) {
    const under = output.kind === 'munder';
    Object.assign(output, nativeEnclosure({...output, attributes: {...output.attributes, notation: under ? 'bottom' : 'top', 'data-padding': '.1em', 'data-thickness': '.04em'}, children: [output.children[0]]}));
    output.attributes['data-flashmath-accent'] = under ? 'underline' : 'overline';
  }
  return labeled;
}

function canSelfPassthrough(input: MathMLNode, effectiveVariant: string, opBeforeNegSpace: boolean): boolean {
  if (effectiveVariant || opBeforeNegSpace) return false;
  if (packageMark(input) !== undefined) return false;
  if (input.kind === 'mspace' && input.attributes.width?.startsWith('-')) return false;
  if (input.attributes.semantics?.includes('bspr_prooflabel:')) return false;
  if (input.kind === 'menclose' || isCenterOver(input) || overline(input)) return false;
  if (input.kind === 'mtable' && (needsNativeTable(input) || input.children.some(c => c.kind === 'mlabeledtr'))) return false;
  if ((input.kind === 'mover' || input.kind === 'munder' || input.kind === 'munderover') && input.children.some(c => arrowLabel(c) || packageMark(c) === 'cd-label')) return false;
  return true;
}

/** Native output lowers renderer-specific layout to MathML Core and inline CSS.
 * MathJax output returns the original tree verbatim. Neither mode mutates input. */
export function mathMLForOutput(root: MathMLNode, options: OutputOptions = {}): MathMLNode {
  const mode = options.output === undefined ? 'native' : options.output;
  if (mode !== 'native' && mode !== 'mathjax') throw new TypeError('output must be native or mathjax');
  if (mode === 'mathjax') return root;
  const pending = [root];
  let found = false;
  while (pending.length) {
    const n = pending.pop()!;
    if (selfNeedsLowering(n)) { found = true; break; }
    for (const child of n.children) pending.push(child);
  }
  if (!found) return root;
  const result = copyNode(root);
  const defaultSide = 'tagSide' in options && options.tagSide === 'left' ? 'left' : 'right';
  let hasLabels = false;
  type Job = {input: MathMLNode; output: MathMLNode; variant: string; done: boolean};
  const work: Job[] = [{input: root, output: result, variant: '', done: false}];
  while (work.length) {
    const job = work.pop()!, {input, output} = job;
    const variant = input.attributes['data-mjx-variant'] ?? input.attributes.mathvariant ?? job.variant;
    if (!job.done && input.children.length) {
      job.done = true; work.push(job);
      // Core's natural under-label ascent already clears the arrow. Retaining
      // MathJax's .75em under strut would add unnecessary lower whitespace.
      const sourceChildren = input.children, childCount = sourceChildren.length - (arrowLabel(input) && (input.children.length === 1 || input.attributes.voffset === '.15em') ? 1 : 0);
      for (let i = 0; i < childCount; i++) {
        const sourceChild = sourceChildren[i]; let child = sourceChild;
        // Native fallback italic glyphs can descend beyond their token boxes.
        // A .3em minimum depth clears them at text and script sizes.
        if (arrowLabel(input) && i === sourceChildren.length - 1) child = {...sourceChild, attributes: {depth: '.3em'}};
        if (packageMark(child) === 'prescript' && sourceChildren[i + 3]) {
          child = buildPrescriptNode(sourceChild, sourceChildren[i + 3]);
          i += 3;
        }
        const cloned = copyNode(child);
        // A named TeX operator has a thin space before explicit negative
        // spacing. Core's generic multi-letter mo fallback uses 5mu instead.
        if (isOpBeforeNegSpace(child, sourceChildren[i + 1])) cloned.attributes.rspace = '0.1667em';
        output.children.push(cloned);
        work.push({input: child, output: cloned, variant, done: false});
      }
      continue;
    }
    const code = codeOf(input);
    if (glyph(code) || compound(code)) { Object.assign(output, nativeGlyph(input)); continue; }
    if (applyPostOrder(input, output, variant, defaultSide, false)) hasLabels = true;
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

/** Memoized incremental lowering for persistent path-copied AST versions.
 * Unchanged subtrees under the same lowering context return the exact same
 * lowered MathMLNode reference; lookahead dependencies invalidate cleanly. */
export function createOutputLowerer(options: OutputOptions & {tagSide?: string} = {}): OutputLowerer {
  const mode = options.output === undefined ? 'native' : options.output;
  if (mode !== 'native' && mode !== 'mathjax') throw new TypeError('output must be native or mathjax');
  if (mode === 'mathjax') return {lower: (root: MathMLNode) => root};
  const defaultSide: 'left' | 'right' = options.tagSide === 'left' ? 'left' : 'right';
  const needsCache = new WeakMap<MathMLNode, boolean>();
  const lowerCache = new WeakMap<MathMLNode, LowerCacheSlot>();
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
    for (const item of slot) if (item.base === base && item.variant === variant) return item.entry;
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
    const rootHit = needsCache.get(root);
    if (rootHit !== undefined) return rootHit;
    const stack: {node: MathMLNode; index: number}[] = [{node: root, index: 0}];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const n = top.node;
      if (top.index === 0) {
        const hit = needsCache.get(n);
        if (hit !== undefined) { stack.pop(); continue; }
        if (selfNeedsLowering(n)) { needsCache.set(n, true); stack.pop(); continue; }
      } else if (needsCache.get(n.children[top.index - 1])) {
        needsCache.set(n, true); stack.pop(); continue;
      }
      let pushed = false;
      while (top.index < n.children.length) {
        const child = n.children[top.index++];
        const hit = needsCache.get(child);
        if (hit === true) { needsCache.set(n, true); stack.pop(); pushed = true; break; }
        if (hit === undefined) { stack.push({node: child, index: 0}); pushed = true; break; }
      }
      if (!pushed) { needsCache.set(n, false); stack.pop(); }
    }
    return needsCache.get(root)!;
  }

  type LowerFrame = {
    input: MathMLNode;
    effectiveVariant: string;
    opBeforeNegSpace: boolean;
    cacheKeyNode: MathMLNode | null;
    prescriptOwner?: MathMLNode;
    prescriptBase?: MathMLNode;
    arrowParent: boolean;
    sourceChildren: MathMLNode[];
    childCount: number;
    nextIndex: number;
    loweredChildren: MathMLNode[];
    childrenChanged: boolean;
    childHasLabels: boolean;
    passthroughCandidate: boolean;
    waitingOriginal: MathMLNode | null;
  };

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
    const code = codeOf(input);
    if (glyph(code) || compound(code)) {
      const entry: LoweredEntry = {node: nativeGlyph(input), hasLabels: false};
      if (cacheKeyNode) setCached(cacheKeyNode, effectiveVariant, opBeforeNegSpace, entry);
      return entry;
    }
    if (!input.children.length) {
      let entry: LoweredEntry;
      if (canSelfPassthrough(input, effectiveVariant, opBeforeNegSpace)) {
        entry = {node: input, hasLabels: false};
      } else {
        const output = copyNode(input);
        if (opBeforeNegSpace) output.attributes.rspace = '0.1667em';
        const labeled = applyPostOrder(input, output, effectiveVariant, defaultSide, true);
        entry = {node: output, hasLabels: labeled};
      }
      if (cacheKeyNode) setCached(cacheKeyNode, effectiveVariant, opBeforeNegSpace, entry);
      if (prescriptOwner && prescriptBase) setPrescriptCached(prescriptOwner, prescriptBase, effectiveVariant, entry);
      return entry;
    }
    const arrowParent = arrowLabel(input);
    const childCount = input.children.length - (arrowParent && (input.children.length === 1 || input.attributes.voffset === '.15em') ? 1 : 0);
    stack.push({
      input,
      effectiveVariant,
      opBeforeNegSpace,
      cacheKeyNode,
      prescriptOwner,
      prescriptBase,
      arrowParent,
      sourceChildren: input.children,
      childCount,
      nextIndex: 0,
      loweredChildren: [],
      childrenChanged: childCount !== input.children.length,
      childHasLabels: false,
      passthroughCandidate: !arrowParent && canSelfPassthrough(input, effectiveVariant, opBeforeNegSpace),
      waitingOriginal: null,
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
      while (frame.nextIndex < frame.childCount) {
        const i = frame.nextIndex;
        const sourceChild = frame.sourceChildren[i];
        let entry: LoweredEntry | null;
        if (frame.arrowParent && i === frame.sourceChildren.length - 1) {
          const replacement: MathMLNode = {...sourceChild, attributes: {depth: '.3em'}};
          frame.nextIndex = i + 1;
          frame.waitingOriginal = null;
          entry = resolveImmediateOrPush(stack, replacement, frame.effectiveVariant, false, null);
        } else if (packageMark(sourceChild) === 'prescript' && frame.sourceChildren[i + 3]) {
          const base = frame.sourceChildren[i + 3];
          frame.nextIndex = i + 4;
          frame.childrenChanged = true;
          frame.passthroughCandidate = false;
          frame.waitingOriginal = null;
          const hit = getPrescriptCached(sourceChild, base, frame.effectiveVariant);
          entry = hit ?? resolveImmediateOrPush(stack, buildPrescriptNode(sourceChild, base), frame.effectiveVariant, false, null, sourceChild, base);
        } else {
          const childOpNeg = isOpBeforeNegSpace(sourceChild, frame.sourceChildren[i + 1]);
          frame.nextIndex = i + 1;
          frame.waitingOriginal = childOpNeg ? null : sourceChild;
          entry = resolveImmediateOrPush(stack, sourceChild, frame.effectiveVariant, childOpNeg, sourceChild);
        }
        if (entry === null) { paused = true; break; }
        frame.loweredChildren.push(entry.node);
        if (entry.node !== frame.waitingOriginal) frame.childrenChanged = true;
        if (entry.hasLabels) frame.childHasLabels = true;
      }
      if (paused) continue;
      stack.pop();
      let entry: LoweredEntry;
      if (frame.passthroughCandidate && !frame.childrenChanged) {
        entry = {node: frame.input, hasLabels: frame.childHasLabels};
      } else {
        const output = copyNode(frame.input);
        output.children = frame.loweredChildren;
        if (frame.opBeforeNegSpace) output.attributes.rspace = '0.1667em';
        const selfLabeled = applyPostOrder(frame.input, output, frame.effectiveVariant, defaultSide, true);
        entry = {node: output, hasLabels: frame.childHasLabels || selfLabeled};
      }
      if (frame.cacheKeyNode) setCached(frame.cacheKeyNode, frame.effectiveVariant, frame.opBeforeNegSpace, entry);
      else if (frame.prescriptOwner && frame.prescriptBase) setPrescriptCached(frame.prescriptOwner, frame.prescriptBase, frame.effectiveVariant, entry);
      if (stack.length) {
        const parent = stack[stack.length - 1];
        parent.loweredChildren.push(entry.node);
        if (entry.node !== parent.waitingOriginal) parent.childrenChanged = true;
        if (entry.hasLabels) parent.childHasLabels = true;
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
