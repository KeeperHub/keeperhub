/**
 * The server's time in the browser, from the `Date` header of its answers, so
 * a time that counts up is right on a device whose clock is wrong.
 */

// The header has whole seconds, and an answer takes a moment to arrive.
const TOLERANCE_MS = 2000;

let offsetMs = 0;

export function noteServerDate(header: string | null): void {
  const serverMs = header === null ? Number.NaN : Date.parse(header);
  if (Number.isNaN(serverMs)) {
    return;
  }
  const measured = serverMs - Date.now();
  // Small differences keep the last offset, so a counting time never jumps.
  if (Math.abs(measured - offsetMs) > TOLERANCE_MS) {
    offsetMs = Math.abs(measured) > TOLERANCE_MS ? measured : 0;
  }
}

export function serverNow(): number {
  return Date.now() + offsetMs;
}
