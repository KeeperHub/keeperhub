import type { ContractCatalog } from "../types";
import type { CompatibilityCode, CompatibilitySeverity } from "./constants";

export type CompatibilityFinding = {
  code: CompatibilityCode;
  severity: CompatibilitySeverity;
  /** The statement this finding belongs to. */
  sid: string;
  /** The field within the statement, so the editor can focus it. */
  field: "resource" | "condition" | "limit" | "capability";
  message: string;
  /** The exact resource, condition key, or selector at fault. */
  subject?: string;
};

/** A resource pattern paired with the catalog of the contract it names. */
export type ResolvedResource = {
  /** The resource pattern exactly as authored. */
  pattern: string;
  chainId: number | null;
  address: string | null;
  /** The selector the pattern pins, or null when it is open or wildcarded. */
  selector: string | null;
  /** Null when the pattern names no concrete contract. */
  catalog: ContractCatalog | null;
};
