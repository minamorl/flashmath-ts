import type { ParseOptions } from "./ast.js";
import { createStreamParser as createStreamParserInternal } from "./stream.js";
import type { StreamParser } from "./stream.js";

function copyStreamOptionValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) out[i] = copyStreamOptionValue(value[i], seen);
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    const copied = copyStreamOptionValue((value as Record<string, unknown>)[key], seen);
    if (key === "__proto__") {
      Object.defineProperty(out, key, {
        value: copied,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[key] = copied;
    }
  }
  return out;
}

function normalizeStreamOptions(options: ParseOptions | undefined): ParseOptions {
  if (!options || typeof options !== "object") return {};
  const seen = new WeakMap<object, unknown>();
  const out: Record<string, unknown> = Object.getPrototypeOf(options) === null ? Object.create(null) : {};
  seen.set(options, out);
  for (const key of Object.keys(options)) {
    const copied = copyStreamOptionValue((options as Record<string, unknown>)[key], seen);
    if (key === "__proto__") {
      Object.defineProperty(out, key, {
        value: copied,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[key] = copied;
    }
  }
  return out as ParseOptions;
}

export function createStreamParser(options?: ParseOptions): StreamParser {
  return createStreamParserInternal(normalizeStreamOptions(options));
}

export { parseToMathMLAst, createMathMLParser } from "./parser.js";
export { toMathMLString } from "./serialize.js";
export { ParseError, UnsupportedFeatureError } from "./ast.js";
export type { MathMLKind, MathMLNode, ParseOptions, OutputOptions } from "./ast.js";
export type { MathMLParserSession } from "./parser.js";
export type {
  StreamParser,
  StreamParserStats,
  StreamUpdateStats,
} from "./stream.js";
export type {
  TexPackage,
  TexCommand,
  TexEnvironment,
  CommandHandler,
  PackageEntry,
} from "./packages/types.js";
