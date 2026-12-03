import { NextResponse } from "next/server";

export const MAX_DEFINITION_BYTES = 1_048_576; // 1 MB

// Content-Length is advisory (a client may omit it), so this is a fast-fail path.
export function oversizedBodyLength(request: Request): number | null {
  const header = request.headers.get("content-length");
  if (header === null) {
    return null;
  }
  const length = Number.parseInt(header, 10);
  return Number.isFinite(length) && length > MAX_DEFINITION_BYTES
    ? length
    : null;
}

export function rejectOversizedBody(
  request: Request,
  subject: string
): NextResponse | null {
  const length = oversizedBodyLength(request);
  if (length === null) {
    return null;
  }
  return NextResponse.json(
    {
      error: `${subject} too large: ${length} bytes > ${MAX_DEFINITION_BYTES} bytes`,
    },
    { status: 413 }
  );
}
