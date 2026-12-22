export {
  CAPABILITY_SEPARATOR,
  CAPABILITY_WILDCARD_DEEP_SUFFIX,
  CAPABILITY_WILDCARD_SUFFIX,
  Capability,
} from "./constants";
export {
  capabilityAncestors,
  capabilityMatches,
  expandCapabilityPattern,
  isOnchainCapability,
} from "./match";
export {
  CAPABILITIES,
  getCapabilitiesByPlane,
  getCapability,
  isCapability,
} from "./registry";
export type { CapabilityDefinition } from "./types";
export { GuardDimension } from "./types";
