import type { ArnSegment } from "./constants";

/** One `<type>/<id>` pair. */
export type ArnPart = {
  type: ArnSegment;
  id: string;
};

export type ParsedArn = {
  parts: readonly ArnPart[];
  /** The original string, normalized. */
  value: string;
};

export type ArnParseResult =
  | { ok: true; arn: ParsedArn }
  | { ok: false; error: string };
