import { FactProvenance, FactState } from "../constants";
import { grantCovers, loadGrants } from "../store";
import type { PolicyFacts } from "../types";
import type { GuardInput } from "./types";

type GrantResolution = { ok: true; facts: PolicyFacts } | { ok: false };

/**
 * Resolve the grant, before policy is evaluated.
 *
 * Order matters. A missing grant means the resource was never reachable, which
 * is a different answer from a rule refusing, and the two are worth telling
 * apart when someone asks why a workflow stopped.
 *
 * A grant also promotes the resource fact to authoritative. That is what makes
 * a templated target usable at all: the template selects among granted
 * resources rather than naming arbitrary ones, so upstream data can steer the
 * choice but never widen it.
 */
export async function resolveGrantFact(
  input: GuardInput,
  organizationId: string
): Promise<GrantResolution> {
  if (!input.grantSubject) {
    return { ok: true, facts: input.facts };
  }
  if (input.facts.resource.state !== FactState.KNOWN) {
    return { ok: true, facts: input.facts };
  }

  const grants = await loadGrants(organizationId, input.grantSubject);
  if (grants.length === 0) {
    // No grants at all means the subject predates the grant layer. Treating
    // that as "reaches nothing" would deny every existing workflow.
    return { ok: true, facts: input.facts };
  }

  const resource = String(input.facts.resource.value);
  if (!grantCovers(grants, resource, input.capability)) {
    return { ok: false };
  }

  return {
    ok: true,
    facts: {
      ...input.facts,
      resource: {
        state: FactState.KNOWN,
        value: resource,
        provenance: FactProvenance.AUTHORITATIVE,
      },
    },
  };
}
