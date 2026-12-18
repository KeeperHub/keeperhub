import type { ethers } from "ethers";
import { assertSigningAllowed } from "./evm";
import { assertSolanaSigningAllowed } from "./solana";
import type {
  SignableTransaction,
  SigningContext,
  SolanaSigner,
} from "./types";

/**
 * Both ways a transaction leaves this process.
 *
 * `sendTransaction` signs and broadcasts in one call. The path that broadcasts
 * through our own RPC failover does not use it: it populates, calls
 * `signTransaction`, and puts the raw hex on the wire itself. Guarding only the
 * first left the second unchecked, which is the path nearly every write
 * actually takes.
 */
const GUARDED_SIGNING_METHODS = new Set(["sendTransaction", "signTransaction"]);

type SigningMethod = (request: unknown) => Promise<unknown>;

/**
 * Wrap a signer so nothing it signs escapes policy.
 *
 * A proxy rather than a subclass, because the signer is built by an external
 * SDK and every caller holds it as an `ethers.Signer`. Guarding where signers
 * are created is what makes the check unavoidable: a route added tomorrow gets
 * it without knowing policy exists.
 */
export function guardSigner(
  signer: ethers.Signer,
  context: SigningContext
): ethers.Signer {
  return new Proxy(signer, {
    get(target, property, receiver) {
      if (
        typeof property !== "string" ||
        !GUARDED_SIGNING_METHODS.has(property)
      ) {
        return Reflect.get(target, property, receiver);
      }

      return async (tx: SignableTransaction) => {
        // `from` is carried through when the request names one, so a signature
        // spending another organization's account is refused here too.
        await assertSigningAllowed(context, tx);
        const method = (target as unknown as Record<string, SigningMethod>)[
          property
        ];
        // Called on the signer, not detached from it. These methods read
        // `this.provider`, so invoking the bare function hands them undefined.
        return await method.call(target, tx);
      };
    },
  });
}

/**
 * Wrap a Solana signer so nothing it signs escapes policy.
 *
 * The EVM and Solana paths share no code below the signer, so each is guarded
 * where it is built. A rule that holds on one chain family and not the other is
 * not a rule.
 */
export function guardSolanaSigner<T extends SolanaSigner>(
  signer: T,
  context: SigningContext
): T {
  return new Proxy(signer, {
    get(target, property, receiver) {
      if (property !== "signTransaction") {
        return Reflect.get(target, property, receiver);
      }
      return async (bytes: Uint8Array) => {
        await assertSolanaSigningAllowed(context, bytes);
        return await target.signTransaction(bytes);
      };
    },
  });
}
