import type { ParseOptions } from "./ast.js";

export interface CopiedStreamOptions {
  normalized: ParseOptions;
  hasCycle: boolean;
  uncacheable: boolean;
  keyCount: number;
}

interface CopyState {
  rootSource: object;
  rootTarget: Record<string, unknown>;
  seen: WeakMap<object, unknown> | null;
  active: Set<object> | null;
  hasCycle: boolean;
}

function setDataProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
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

export function isRegExpPrototype(proto: object | null): boolean {
  let cur = proto;
  while (cur !== null) {
    if (cur === RegExp.prototype) return true;
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

function ensureTracking(state: CopyState): {
  seen: WeakMap<object, unknown>;
  active: Set<object>;
} {
  if (state.seen === null) {
    const seen = new WeakMap<object, unknown>();
    const active = new Set<object>();
    seen.set(state.rootSource, state.rootTarget);
    active.add(state.rootSource);
    state.seen = seen;
    state.active = active;
  }
  return { seen: state.seen, active: state.active! };
}

function copyOptionValue(value: unknown, state: CopyState): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value === state.rootSource) {
    state.hasCycle = true;
    return state.rootTarget;
  }
  if (state.seen !== null && state.seen.has(value)) {
    if (state.active !== null && state.active.has(value)) {
      state.hasCycle = true;
    }
    return state.seen.get(value);
  }
  if (Array.isArray(value)) {
    const { seen, active } = ensureTracking(state);
    const out = new Array<unknown>(value.length);
    seen.set(value, out);
    active.add(value);
    for (let i = 0; i < value.length; i++) {
      out[i] = copyOptionValue(value[i], state);
    }
    active.delete(value);
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const { seen, active } = ensureTracking(state);
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(value, out);
    active.add(value);
    for (const key of Object.keys(value)) {
      setDataProp(out, key, copyOptionValue((value as Record<string, unknown>)[key], state));
    }
    active.delete(value);
    return out;
  }
  if (isRegExpPrototype(proto)) {
    const re = value as RegExp;
    return new RegExp(re.source, re.flags);
  }
  return value;
}

/**
 * Copy own enumerable properties of `options` into a fresh plain object in a single pass:
 * deep-copying plain objects, arrays, and RegExps; retaining non-plain objects by reference;
 * calling Object.getPrototypeOf at most once per value; never mutating the caller's object.
 */
export function copyStreamOptionsWithMeta(
  options: ParseOptions | undefined,
  omitDone = false,
): CopiedStreamOptions {
  if (options === undefined) {
    return { normalized: {}, hasCycle: false, uncacheable: false, keyCount: 0 };
  }
  if (options === null || typeof options !== "object") {
    return { normalized: {}, hasCycle: false, uncacheable: true, keyCount: 0 };
  }
  const out: Record<string, unknown> =
    Object.getPrototypeOf(options) === null ? Object.create(null) : {};
  const state: CopyState = {
    rootSource: options,
    rootTarget: out,
    seen: null,
    active: null,
    hasCycle: false,
  };
  let keyCount = 0;
  for (const key of Object.keys(options)) {
    if (omitDone && key === "done") continue;
    keyCount++;
    setDataProp(out, key, copyOptionValue((options as Record<string, unknown>)[key], state));
  }
  return {
    normalized: out as ParseOptions,
    hasCycle: state.hasCycle,
    uncacheable: false,
    keyCount,
  };
}

export function copyStreamOptions(
  options: ParseOptions | undefined,
  omitDone = false,
): ParseOptions {
  return copyStreamOptionsWithMeta(options, omitDone).normalized;
}
