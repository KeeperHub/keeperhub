import type { PolicyPlane } from "../constants";
import type { Capability } from "./constants";

export type CapabilityDefinition = {
  id: Capability;
  plane: PolicyPlane;
  label: string;
  /** True when exercising this can move value or grant someone else the ability to. */
  valueMoving: boolean;
  /**
   * True when the guard dimensions for this capability can be enumerated, which
   * is what makes a coverage score computable rather than decorative.
   */
  guardDimensions: readonly string[];
};

/** Guard dimensions, shared so the coverage score and the editor agree. */
export const GuardDimension = {
  ASSET: "asset",
  COUNTERPARTY: "counterparty",
  AMOUNT: "amount",
  CHAIN: "chain",
  CONTRACT: "contract",
  SELECTOR: "selector",
  TRIGGER: "trigger",
  ACTOR: "actor",
  TIMING: "timing",
  FREQUENCY: "frequency",
  GAS: "gas",
} as const;

export type GuardDimension =
  (typeof GuardDimension)[keyof typeof GuardDimension];
