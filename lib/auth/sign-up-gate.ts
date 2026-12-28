// A sign-up holds one of the few transaction connections (lib/db/auth-db.ts)
// while its password is hashed. Fewer at once than there are connections, so
// codes and wallet sign-ins, which need one for a moment, never queue behind.
const SIGN_UPS_AT_ONCE = 3;

let running = 0;
const waiting: (() => void)[] = [];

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

/** Runs an auth request; password sign-ups wait for one of a few turns. */
export async function withSignUpTurn<T>(
  request: Request,
  work: () => Promise<T>
): Promise<T> {
  if (!new URL(request.url).pathname.endsWith("/sign-up/email")) {
    return await work();
  }
  await takeTurn();
  try {
    return await work();
  } finally {
    endTurn();
  }
}
