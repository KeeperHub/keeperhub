import { createHmac } from "node:crypto";

const PERIOD_SECONDS = 30;
const DIGITS = 6;

/**
 * The code an authenticator app shows now for a raw secret (RFC 6238). Written
 * apart from the app's own check, so a mistake there is not repeated here.
 */
export function totpCode(secret: string | Buffer): string {
  const step = Math.floor(Date.now() / 1000 / PERIOD_SECONDS);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", secret).update(counter).digest();
  const offset = hmac[19] & 0xf;
  const value = hmac.readUInt32BE(offset) & 0x7f_ff_ff_ff;
  return (value % 10 ** DIGITS).toString().padStart(DIGITS, "0");
}
