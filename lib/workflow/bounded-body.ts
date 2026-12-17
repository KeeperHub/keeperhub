export type BoundedBody =
  | { ok: true; text: string }
  | { ok: false; bytes: number };

const UTF8 = new TextDecoder("utf-8");

/** Read a response body up to maxBytes, refusing larger bodies and cancelling the stream. */
export async function readBoundedBody(
  response: Response,
  maxBytes: number
): Promise<BoundedBody> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, bytes: declared };
  }
  if (!response.body) {
    return { ok: true, text: "" };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, bytes: received };
    }
    chunks.push(value);
  }
  // TextDecoder, like Response.text(), drops a leading UTF-8 byte-order mark;
  // Buffer#toString keeps it, and JSON.parse then rejects the body.
  return { ok: true, text: UTF8.decode(Buffer.concat(chunks)) };
}
