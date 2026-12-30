import { createSlidingWindowLimiter } from "@/lib/rate-limit/sliding-window";
import { MINUTE_MS } from "@/lib/utils/duration";

/** Lists of what is still in it: each reads many networks. */
export const contentsLimiter = createSlidingWindowLimiter({
  limit: 10,
  windowMs: 15 * MINUTE_MS,
});

/** Checks and deletes per person: both may ask the payment provider. */
export const deleteLimiter = createSlidingWindowLimiter({
  limit: 30,
  windowMs: 15 * MINUTE_MS,
});

/** The link in the email, per network address: it needs no sign-in. */
export const cancelLinkLimiter = createSlidingWindowLimiter({
  limit: 30,
  windowMs: 15 * MINUTE_MS,
});
