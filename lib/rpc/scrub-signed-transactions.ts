/**
 * Remove signed raw transactions from text before it is logged, stored or
 * returned. ethers v6 and viem copy the signed bytes of a refused
 * eth_sendRawTransaction (insufficient funds, nonce too low, underpriced)
 * into the error message and fields. Such a transaction can still be valid,
 * and anyone holding it can broadcast it later.
 *
 * A hex run is removed only when it parses as a whole transaction envelope:
 * legacy, or type 0x01 / 0x02 / 0x03 (also the blob network wrapper) / 0x04
 * / Tempo 0x76, then a long-form RLP list that ends exactly where the run
 * ends, whose top-level items fill it exactly, with that type's field count
 * and field shapes (canonical integers of at most 32 bytes, r and s
 * included; `to` empty or 20 bytes; lists where lists belong). Calldata,
 * revert data and signatures essentially never pass all of that.
 *
 * A run that ends the whole text and is cut short is removed when its items
 * parse that way up to the cut and at most 97 bytes are missing (a blob
 * wrapper: any amount once its body and blobs are whole). Such a cut can
 * still be rebuilt: the low bytes of s (about 12 of them) fall to a
 * square-root search given r and the sender; Tempo P256 signatures end in
 * a 64-byte public key and a prehash byte, WebAuthn ones in the 64-byte
 * key; and a wrapper's commitments and proofs follow from its blobs. So a
 * sink that shortens text must scrub before it truncates. The rule never
 * fires on a JSON log line, which always ends in "}".
 *
 * Not covered: Tempo's 0x78 fee-payer form and its 0x76 form with the
 * appended sender and feefeefeefee marker, a decoded transaction object
 * (fields plus r, s, v), and encodings other than hex (base64).
 *
 * Dependency-free so the client bundle and satellite services can import it.
 */

const SIGNED_TX_MARKER = "[REDACTED-SIGNED-TX]";
// Replaces the whole text if the check itself fails: fail closed.
const UNCHECKED_TEXT_MARKER = "[REDACTED-UNCHECKED-TEXT]";

// Smallest long-form RLP list: 1 header byte, 1 length byte, 56 payload bytes.
const MIN_ENVELOPE_HEX = 116;

// Cheap prefilter: no 116-digit hex run means nothing to check. Anchored at
// a run start, so it does not retry inside every hex run.
const LONG_HEX_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{116}/;
// One hex run from a run boundary. Uncounted on purpose: a counted
// quantifier overflows V8's stack on multi-megabyte runs. No capture groups:
// replaceRun reads its arguments as (match, offset, text).
const HEX_RUN_RE = /(?<![0-9a-fA-F])(?:0[xX])?[0-9a-fA-F]+/g;

const LEGACY = -1;
const TEMPO_TYPE = 0x76;
const BLOB_TYPE = 0x03;
const MAX_INT_BYTES = 32;
const ADDRESS_BYTES = 20;
const MIN_TEMPO_SIGNATURE_BYTES = 65;
const RLP_SHORT_MAX = 55;
// Bytes a cut-off run may be missing: a Tempo P256 public key (64) and
// prehash byte (1), plus all of s (32). Generous on purpose (a search only
// reaches about 12 bytes of s); do not tighten it without that threat model.
const MAX_MISSING_BYTES = 97;
// No envelope has more top-level items (Tempo with a key authorization).
const MAX_ITEMS = 15;

// What each top-level field must look like. "int": canonical integer of at
// most 32 bytes (r and s included); "addr": empty or 20 bytes.
type Field = "int" | "addr" | "bytes" | "list" | "any";

const LEGACY_FIELDS: Field[] = [
  "int",
  "int",
  "int",
  "addr",
  "int",
  "bytes",
  "int",
  "int",
  "int",
];
const TYPE_1_FIELDS: Field[] = [
  "int",
  "int",
  "int",
  "int",
  "addr",
  "int",
  "bytes",
  "list",
  "int",
  "int",
  "int",
];
const TYPE_2_FIELDS: Field[] = [
  "int",
  "int",
  "int",
  "int",
  "int",
  "addr",
  "int",
  "bytes",
  "list",
  "int",
  "int",
  "int",
];
const BLOB_FIELDS: Field[] = [
  "int",
  "int",
  "int",
  "int",
  "int",
  "addr",
  "int",
  "bytes",
  "list",
  "int",
  "list",
  "int",
  "int",
  "int",
];
const TYPE_4_FIELDS: Field[] = [
  "int",
  "int",
  "int",
  "int",
  "int",
  "addr",
  "int",
  "bytes",
  "list",
  "list",
  "int",
  "int",
  "int",
];
// Tempo: an optional key authorization (a list) sits before the signature.
const TEMPO_FIELDS: Field[] = [
  "int",
  "int",
  "int",
  "int",
  "list",
  "list",
  "int",
  "int",
  "int",
  "int",
  "addr",
  "any",
  "list",
  "any",
  "bytes",
];
// New transaction types, or new Tempo fields, must be added here, or those
// transactions stop being removed and no test notices.
const SCHEMAS = new Map<number, Field[]>([
  [LEGACY, LEGACY_FIELDS],
  [0x01, TYPE_1_FIELDS],
  [0x02, TYPE_2_FIELDS],
  [BLOB_TYPE, BLOB_FIELDS],
  [0x04, TYPE_4_FIELDS],
  [TEMPO_TYPE, TEMPO_FIELDS],
]);
const TEMPO_MIN_FIELDS = 14;
// Blob network wrapper: [body, blobs, commitments, proofs], or with a
// version after the body.
const BLOB_WRAPPER_FIELDS = new Map<number, Field[]>([
  [4, ["list", "list", "list", "list"]],
  [5, ["list", "int", "list", "list", "list"]],
]);
const BLOB_WRAPPER_MAX = 5;

// `single`: a byte below 0x80 that is its own one-byte string.
type Item = { list: boolean; start: number; end: number; single: boolean };

function byteAt(hex: string, index: number): number {
  return Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
}

function readLength(hex: string, pos: number, size: number): number | null {
  if (byteAt(hex, pos) === 0) {
    return null;
  }
  let length = 0;
  for (let i = 0; i < size; i += 1) {
    length = length * 256 + byteAt(hex, pos + i);
  }
  return length > RLP_SHORT_MAX ? length : null;
}

/**
 * One RLP item header at `pos`. "cut" when the header runs past `available`
 * bytes, null when it is not valid RLP.
 */
function readItem(
  hex: string,
  pos: number,
  available: number
): Item | "cut" | null {
  const first = byteAt(hex, pos);
  if (first < 0x80) {
    return { list: false, start: pos, end: pos + 1, single: true };
  }
  const list = first >= 0xc0;
  const base = list ? 0xc0 : 0x80;
  if (first - base <= RLP_SHORT_MAX) {
    const start = pos + 1;
    return { list, start, end: start + first - base, single: false };
  }
  const size = first - base - RLP_SHORT_MAX;
  if (pos + 1 + size > available) {
    return "cut";
  }
  const length = readLength(hex, pos + 1, size);
  if (length === null) {
    return null;
  }
  const start = pos + 1 + size;
  return { list, start, end: start + length, single: false };
}

/**
 * The items of a list payload [start, end). They must fill it exactly, or,
 * when `cut` < end, parse consistently up to the cut (last item partial).
 * More than MAX_ITEMS is never a transaction, so the walk stops there.
 */
function listItems(
  hex: string,
  start: number,
  end: number,
  cut: number
): Item[] | null {
  const items: Item[] = [];
  const stop = Math.min(end, cut);
  let pos = start;
  while (pos < stop) {
    const item = readItem(hex, pos, stop);
    if (item === "cut") {
      // A header past the cut is fine; past the list's own end it is not.
      return cut < end ? items : null;
    }
    if (item === null || item.end > end) {
      return null;
    }
    items.push(item);
    if (items.length > MAX_ITEMS) {
      return null;
    }
    pos = item.end;
  }
  return items;
}

// Canonical integer: no leading zero; a one-byte value below 0x80 is encoded
// as itself, never as 0x81 xx. Bytes past the cut are not checked.
function isInteger(hex: string, item: Item, available: number): boolean {
  const length = item.end - item.start;
  if (item.list || length > MAX_INT_BYTES) {
    return false;
  }
  if (length === 0 || item.start >= available) {
    return true;
  }
  const first = byteAt(hex, item.start);
  if (item.single) {
    return first !== 0;
  }
  return length === 1 ? first >= 0x80 : first !== 0;
}

function fieldMatches(
  hex: string,
  item: Item,
  field: Field,
  available: number
): boolean {
  switch (field) {
    case "int":
      return isInteger(hex, item, available);
    case "addr":
      return (
        !(item.list || item.single) &&
        [0, ADDRESS_BYTES].includes(item.end - item.start)
      );
    case "bytes":
      return !item.list;
    case "list":
      return item.list;
    default:
      return true;
  }
}

function matchesSchema(
  hex: string,
  items: Item[],
  fields: Field[],
  available: number
): boolean {
  return items.every((item, index) => {
    const field = fields[index];
    return field !== undefined && fieldMatches(hex, item, field, available);
  });
}

function isTransactionBody(
  hex: string,
  items: Item[] | null,
  type: number,
  cut: number,
  complete: boolean
): boolean {
  const fields = SCHEMAS.get(type);
  if (!(items && fields)) {
    return false;
  }
  if (type === TEMPO_TYPE) {
    return isTempoBody(hex, items, cut, complete);
  }
  // A cut that can be rebuilt falls in the signature, so at most the last
  // field (s) is partial or missing; a shorter run is not rebuildable.
  const fewest = complete ? fields.length : fields.length - 1;
  if (items.length < fewest || items.length > fields.length) {
    return false;
  }
  return matchesSchema(hex, items, fields, cut);
}

// Tempo has 14 fields, or 15 with a key authorization; the last is the
// signature (65 bytes or more).
function isTempoBody(
  hex: string,
  items: Item[],
  cut: number,
  complete: boolean
): boolean {
  if (!complete) {
    return (
      items.length >= TEMPO_MIN_FIELDS - 1 &&
      matchesSchema(hex, items, TEMPO_FIELDS, cut)
    );
  }
  if (items.length < TEMPO_MIN_FIELDS || items.length > TEMPO_FIELDS.length) {
    return false;
  }
  const signature = items.at(-1) as Item;
  const fields =
    items.length === TEMPO_FIELDS.length
      ? TEMPO_FIELDS
      : [...TEMPO_FIELDS.slice(0, TEMPO_MIN_FIELDS - 1), "bytes" as const];
  return (
    matchesSchema(hex, items, fields, cut) &&
    signature.end - signature.start >= MIN_TEMPO_SIGNATURE_BYTES
  );
}

function isBlobWrapper(
  hex: string,
  items: Item[],
  cut: number,
  complete: boolean,
  withinBound: boolean
): boolean {
  const body = items[0] as Item;
  // Past the byte bound, a cut wrapper counts only once its blobs are whole:
  // the commitments and proofs after them can be recomputed.
  const blobs = items[1]?.list ? items[1] : items[2];
  if (!(complete || withinBound || (blobs?.list && blobs.end <= cut))) {
    return false;
  }
  const wrapperFields = complete
    ? BLOB_WRAPPER_FIELDS.get(items.length)
    : undefined;
  if (complete && !wrapperFields) {
    return false;
  }
  if (!complete && items.length > BLOB_WRAPPER_MAX) {
    return false;
  }
  if (wrapperFields && !matchesSchema(hex, items, wrapperFields, cut)) {
    return false;
  }
  return isTransactionBody(
    hex,
    listItems(hex, body.start, body.end, cut),
    BLOB_TYPE,
    cut,
    body.end <= cut
  );
}

/** True when `hex` (no 0x) is a signed tx envelope, or one cut at the text end. */
function isSignedTransaction(hex: string, atTextEnd: boolean): boolean {
  const byteLength = Math.floor(hex.length / 2);
  const first = byteAt(hex, 0);
  const type = first >= 0xc0 ? LEGACY : first;
  if (!SCHEMAS.has(type)) {
    return false;
  }
  const offset = type === LEGACY ? 0 : 1;
  // Every signed tx is over 55 bytes, so its list header is long-form; past
  // 0xfb the stated length would be over 4 GiB.
  const header = byteAt(hex, offset);
  if (header < 0xf8 || header > 0xfb) {
    return false;
  }
  const outer = readItem(hex, offset, byteLength);
  if (outer === null || outer === "cut" || !outer.list) {
    return false;
  }
  const complete = outer.end === byteLength && hex.length % 2 === 0;
  // Missing bytes, counting a trailing half byte as missing.
  const missing = outer.end - hex.length / 2;
  const withinBound = missing <= MAX_MISSING_BYTES;
  const cutOff = atTextEnd && missing > 0;
  if (!(complete || cutOff)) {
    return false;
  }
  const items = listItems(hex, outer.start, outer.end, byteLength);
  if (items === null) {
    return false;
  }
  if (type === BLOB_TYPE && items[0]?.list) {
    return isBlobWrapper(hex, items, byteLength, complete, withinBound);
  }
  if (!(complete || withinBound)) {
    return false;
  }
  return isTransactionBody(hex, items, type, byteLength, complete);
}

function replaceRun(run: string, offset: number, text: string): string {
  const hex = run.startsWith("0x") || run.startsWith("0X") ? run.slice(2) : run;
  if (hex.length < MIN_ENVELOPE_HEX) {
    return run;
  }
  const atTextEnd = offset + run.length === text.length;
  return isSignedTransaction(hex, atTextEnd) ? SIGNED_TX_MARKER : run;
}

/**
 * Replace every signed transaction in `text` with "[REDACTED-SIGNED-TX]". If
 * the check itself throws, the whole text becomes "[REDACTED-UNCHECKED-TEXT]".
 */
export function scrubSignedTransactions(text: string): string {
  if (!text || text.length < MIN_ENVELOPE_HEX) {
    return text;
  }
  try {
    if (!LONG_HEX_RE.test(text)) {
      return text;
    }
    return text.replace(HEX_RUN_RE, replaceRun);
  } catch {
    return UNCHECKED_TEXT_MARKER;
  }
}

/**
 * Scrub one serialized log line. If the check fails, write a minimal JSON
 * line instead of the bare marker, so the log stays parseable.
 */
export function scrubLogLine(line: string, level: string): string {
  const scrubbed = scrubSignedTransactions(line);
  if (scrubbed !== UNCHECKED_TEXT_MARKER) {
    return scrubbed;
  }
  return JSON.stringify({
    level,
    ts: new Date().toISOString(),
    msg: UNCHECKED_TEXT_MARKER,
  });
}

const MAX_DEPTH = 32;
// Every visited object, key and entry spends one step of this budget.
const WALK_BUDGET = 50_000;
const ERROR_KEYS = ["message", "stack", "cause", "errors"] as const;

type Walk = {
  seen: WeakSet<object>;
  budget: number;
  // Set when a branch was skipped: depth limit, or a field it cannot write.
  cut: boolean;
  scrub: (text: string) => string;
  skip?: (owner: object, key: string) => boolean;
};

function ownKeys(value: object): string[] {
  const keys = Object.keys(value);
  if (value instanceof Error) {
    for (const key of ERROR_KEYS) {
      if (!keys.includes(key) && Object.hasOwn(value, key)) {
        keys.push(key);
      }
    }
  }
  return keys;
}

function* arrayIndexes(array: unknown[], walk: Walk): Generator<string> {
  for (let i = 0; i < array.length && walk.budget > 0; i += 1) {
    yield String(i);
  }
}

/** The scrubbed string when it changed; nested objects are scrubbed in place. */
function scrubValue(
  value: unknown,
  depth: number,
  walk: Walk
): string | undefined {
  walk.budget -= 1;
  if (typeof value === "string") {
    const scrubbed = walk.scrub(value);
    return scrubbed === value ? undefined : scrubbed;
  }
  if (typeof value === "object" && value !== null) {
    scrubInPlace(value, depth + 1, walk);
  }
  return;
}

function scrubMap(map: Map<unknown, unknown>, depth: number, walk: Walk) {
  for (const [key, entry] of [...map]) {
    if (walk.budget <= 0) {
      return;
    }
    const newKey = scrubValue(key, depth, walk) ?? key;
    const newEntry = scrubValue(entry, depth, walk) ?? entry;
    if (newKey !== key) {
      map.delete(key);
    }
    if (newKey !== key || newEntry !== entry) {
      map.set(newKey, newEntry);
    }
  }
}

function scrubSet(set: Set<unknown>, depth: number, walk: Walk) {
  for (const entry of [...set]) {
    if (walk.budget <= 0) {
      return;
    }
    const scrubbed = scrubValue(entry, depth, walk);
    if (scrubbed !== undefined) {
      set.delete(entry);
      set.add(scrubbed);
    }
  }
}

function scrubInPlace(value: object, depth: number, walk: Walk): void {
  if (depth > MAX_DEPTH) {
    walk.cut = true;
    return;
  }
  if (
    walk.budget <= 0 ||
    walk.seen.has(value) ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer
  ) {
    return;
  }
  walk.seen.add(value);
  if (value instanceof Map) {
    scrubMap(value, depth, walk);
    return;
  }
  if (value instanceof Set) {
    scrubSet(value, depth, walk);
    return;
  }
  const record = value as Record<string, unknown>;
  // Arrays by index, so a huge array never lists all its keys up front.
  const keys = Array.isArray(value)
    ? arrayIndexes(value, walk)
    : ownKeys(value);
  for (const key of keys) {
    if (walk.budget <= 0) {
      return;
    }
    if (walk.skip?.(record, key)) {
      continue;
    }
    try {
      const scrubbed = scrubValue(record[key], depth, walk);
      if (scrubbed !== undefined) {
        record[key] = scrubbed;
        // Sloppy mode (the executor runs under tsx as CommonJS) ignores a write to a frozen field without throwing.
        if (record[key] !== scrubbed) {
          walk.cut = true;
        }
      }
    } catch {
      // Throwing getter, Proxy trap or read-only field: report the walk cut.
      walk.cut = true;
    }
  }
}

/**
 * Best-effort, in place: run `scrub` over every string inside an object,
 * array, Map (keys too), Set or error (message, stack, cause, errors, and
 * fields like ethers' `transaction` and `info.payload`). It edits the live
 * objects, so only call it where nothing reads the original afterwards (the
 * step boundary, outbound events). Binary buffers are skipped, the walk is
 * bounded (depth 32, 50k entries) and it never throws. Returns false when it
 * stopped early (budget, depth) or could not read or write a field (a
 * throwing getter or trap, a frozen object), so a caller can fall back to
 * scrubbing text. A field for which `skip(owner, key)` is true is left alone.
 */
export function scrubStringsInPlace(
  value: unknown,
  scrub: (text: string) => string,
  skip?: (owner: object, key: string) => boolean
): boolean {
  if (typeof value !== "object" || value === null) {
    return true;
  }
  const walk: Walk = {
    seen: new WeakSet(),
    budget: WALK_BUDGET,
    cut: false,
    scrub,
    skip,
  };
  try {
    scrubInPlace(value, 0, walk);
  } catch {
    return false;
  }
  return walk.budget > 0 && !walk.cut;
}

/** `scrubStringsInPlace` with `scrubSignedTransactions`. */
export function scrubSignedTransactionsInPlace(value: unknown): boolean {
  return scrubStringsInPlace(value, scrubSignedTransactions);
}
