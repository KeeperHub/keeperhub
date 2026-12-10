import "server-only";

import { SIGNER_MODE, type SignerMode } from "@/lib/safe/signer-resolver";
import {
  isGasSponsorshipEnabled,
  resolveSponsorGas,
} from "@/lib/web3/sponsorship-feature-flag";
import { isSponsorshipSupported } from "@/lib/web3/turnkey-sponsorship-config";
import { isSafeWeb3Connection } from "@/lib/workflow/web3-connection";

type FeeLock = {
  chainId: number;
  sponsorGas?: boolean;
  usePrivateMempool?: boolean;
  sendsAsBundle?: boolean;
  simulatesNextBlock?: boolean;
  web3Connection?: string;
};

/**
 * Whether a Write Contract node's Priority Fee and Max Fee are locked, judged
 * from what the run knows. Mirrors the editor's lock (wouldBeSponsored in
 * lib/workflow/editor/show-when.ts), so a fee the editor shows as locked never
 * changes how the node sends: the node is sponsored, and pays at the network
 * default if sponsorship declines. A default connection that org policy
 * resolves to a Safe counts as locked here too, as the editor cannot see it.
 */
export function feesLockedBySponsorship({
  chainId,
  sponsorGas,
  usePrivateMempool,
  sendsAsBundle,
  simulatesNextBlock,
  web3Connection,
}: FeeLock): boolean {
  return (
    isGasSponsorshipEnabled() &&
    isSponsorshipSupported(chainId) &&
    resolveSponsorGas(sponsorGas) &&
    !usePrivateMempool &&
    !sendsAsBundle &&
    !simulatesNextBlock &&
    !isSafeWeb3Connection(web3Connection)
  );
}

type SponsorshipEligibility = {
  chainId: number;
  signerMode: SignerMode;
  sponsorGas?: boolean;
  usePrivateMempool?: boolean;
  simulatesNextBlock?: boolean;
  customFees?: boolean;
};

/**
 * Whether a write step should try the gas-sponsored route before signing
 * directly. Every step that has a sponsored path asks here, so two actions
 * sending the same kind of transaction cannot disagree about when to take it.
 *
 * Each clause rules the route out for its own reason:
 *  - the deployment-wide flag is off;
 *  - Turnkey's Gas Station does not cover the chain (EVM only, and not every
 *    EVM chain - see SPONSORSHIP_CHAINS);
 *  - the node's author turned the Sponsor gas toggle off;
 *  - KEEP-137: the node routes through a private mempool (e.g. Flashbots
 *    Protect), which Turnkey's own broadcast infrastructure would bypass;
 *  - the send goes through a Safe, where a sponsored call built as a direct
 *    send from the org's EOA would change msg.sender away from the Safe;
 *  - the node simulates as of the next block, which the sponsor's own
 *    simulation at `latest` would undo;
 *  - the caller sets its own priority fee or max fee, which the sponsored route
 *    cannot carry, so the fees it asked for would be silently dropped. A
 *    workflow node's locked fee is dropped before this (feesLockedBySponsorship).
 *
 * A false answer is never an error: the caller signs and pays directly, which
 * is also what happens when this returns true and sponsorship then declines
 * (no credits left, client creation failed).
 */
export function shouldTrySponsorship({
  chainId,
  signerMode,
  sponsorGas,
  usePrivateMempool,
  simulatesNextBlock,
  customFees,
}: SponsorshipEligibility): boolean {
  return (
    isGasSponsorshipEnabled() &&
    isSponsorshipSupported(chainId) &&
    resolveSponsorGas(sponsorGas) &&
    !usePrivateMempool &&
    !simulatesNextBlock &&
    !customFees &&
    signerMode.kind === SIGNER_MODE.EOA
  );
}
