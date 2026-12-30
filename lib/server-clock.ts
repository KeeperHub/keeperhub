/**
 * The server's time in the browser, from the `Date` header of its answers, so
 * a time that counts up is right on a device whose clock is wrong.
 */

const TOLERANCE_MS = 2000;
/** An answer slower than this says too little about the server's time. */
const SLOW_ANSWER_MS = 1000;
/** The header has whole seconds: on average it is this much behind. */
const HEADER_CUT_MS = 500;

let offsetMs = 0;
let isFromFastAnswer = false;

/** @param sentAt the device's time when the request was sent */
export function noteServerDate(header: string | null, sentAt: number): void {
  const serverMs = header === null ? Number.NaN : Date.parse(header);
  const tookMs = Date.now() - sentAt;
  // Below 0, the device's clock was set back while the answer was on its way.
  if (Number.isNaN(serverMs) || tookMs < 0) {
    return;
  }
  // The server wrote the header at some moment between the two.
  const measured = serverMs + HEADER_CUT_MS - (sentAt + tookMs / 2);
  const isFast = tookMs <= SLOW_ANSWER_MS;
  // A slow answer counts only when it is further off than its delay explains.
  const allowedMs = isFast ? TOLERANCE_MS : 2 * TOLERANCE_MS + tookMs / 2;
  // Small differences keep the last offset, so a counting time never jumps.
  if (
    Math.abs(measured - offsetMs) > allowedMs ||
    (isFast && !isFromFastAnswer)
  ) {
    offsetMs = Math.abs(measured) > allowedMs ? measured : 0;
    isFromFastAnswer = isFast;
  }
}

export function serverNow(): number {
  return Date.now() + offsetMs;
}
