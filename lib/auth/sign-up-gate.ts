import { AsyncLocalStorage } from "node:async_hooks";

// A sign-up's transaction holds one of the few connections (lib/db/auth-db.ts)
// while its password is hashed. Fewer at once than there are connections, so
// codes and wallet sign-ins, which need one for a moment, never queue behind.
const SIGN_UPS_AT_ONCE = 3;

let running = 0;
const waiting: (() => void)[] = [];
const signUps = new AsyncLocalStorage<true>();

async function takeTurn(): Promise<void> {
  if (running < SIGN_UPS_AT_ONCE) {
    running += 1;
    return;
  }
  // Whoever finishes hands its turn over, so `running` stays as it is.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function endTurn(): void {
  const next = waiting.shift();
  if (next) {
    next();
  } else {
    running -= 1;
  }
}

/** Runs an auth request, remembering whether it is a password sign-up. */
export function markSignUp<T>(
  request: Request,
  work: () => Promise<T>
): Promise<T> {
  return new URL(request.url).pathname.endsWith("/sign-up/email")
    ? signUps.run(true, work)
    : work();
}

/**
 * Runs a transaction; one of a password sign-up waits for its turn. Only the
 * transaction: a slow request body, captcha or email must not hold a turn.
 */
export async function withSignUpTurn<T>(work: () => Promise<T>): Promise<T> {
  if (!signUps.getStore()) {
    return await work();
  }
  await takeTurn();
  try {
    return await work();
  } finally {
    endTurn();
  }
}
