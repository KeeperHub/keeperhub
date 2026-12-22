import { PolicyPlane } from "../constants";
import type { Capability } from "./constants";
import { type CapabilityDefinition, GuardDimension } from "./types";

export const VALUE_GUARDS: readonly GuardDimension[] = [
  GuardDimension.ASSET,
  GuardDimension.COUNTERPARTY,
  GuardDimension.AMOUNT,
  GuardDimension.CHAIN,
  GuardDimension.TRIGGER,
  GuardDimension.ACTOR,
  GuardDimension.TIMING,
  GuardDimension.FREQUENCY,
] as const;

export const CONTRACT_GUARDS: readonly GuardDimension[] = [
  ...VALUE_GUARDS,
  GuardDimension.CONTRACT,
  GuardDimension.SELECTOR,
  GuardDimension.GAS,
] as const;

export const CONTROL_GUARDS: readonly GuardDimension[] = [
  GuardDimension.ACTOR,
  GuardDimension.TIMING,
  GuardDimension.FREQUENCY,
] as const;

export function dataLeaf(
  id: Capability,
  label: string,
  guards: readonly GuardDimension[],
  valueMoving: boolean
): CapabilityDefinition {
  return {
    id,
    plane: PolicyPlane.DATA,
    label,
    valueMoving,
    guardDimensions: guards,
  };
}

export function controlLeaf(
  id: Capability,
  label: string
): CapabilityDefinition {
  return {
    id,
    plane: PolicyPlane.CONTROL,
    label,
    valueMoving: false,
    guardDimensions: CONTROL_GUARDS,
  };
}
