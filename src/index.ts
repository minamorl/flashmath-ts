import type { ParseOptions } from "./ast.js";
import { createStreamParser as createStreamParserInternal } from "./stream.js";
import type { StreamParser } from "./stream.js";
import { copyStreamOptions } from "./stream-options.js";

export function createStreamParser(options?: ParseOptions): StreamParser {
  return createStreamParserInternal(copyStreamOptions(options, false));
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
