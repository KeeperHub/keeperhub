import { FactProvenance, FactState } from "../constants";
import type { Fact } from "../types";

export const UNKNOWN = { state: FactState.UNKNOWN } as const;

export const ABSENT = { state: FactState.ABSENT } as const;

/**
 * A value read from a resolved node config.
 *
 * Provenance is WORKFLOW_DERIVED throughout: a node's configuration is
 * whatever the workflow put there, possibly via a template fed by an upstream
 * response. The grant layer promotes it to authoritative once a held grant
 * vouches for it; nothing here may do so.
 */
export function fromConfig<T>(value: T | undefined | null): Fact<T> {
  if (value === undefined || value === null || value === "") {
    return ABSENT;
  }
  return {
    state: FactState.KNOWN,
    value,
    provenance: FactProvenance.WORKFLOW_DERIVED,
  };
}

export function str(
  config: Record<string, unknown>,
  key: string
): string | undefined {
  const raw = config[key];
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}
