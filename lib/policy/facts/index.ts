/**
 * Turning an action and its resolved configuration into policy facts.
 *
 * This is the layer that decides what a policy can actually see, so a missed
 * field here means rules silently do not apply to that action, with no error
 * anywhere. Every extractor reports what it could NOT determine rather than
 * defaulting to a value, which is why facts are three-valued.
 */

export {
  ACTION_CAPABILITY,
  capabilityForAction,
  isReadAction,
} from "./action-capability";
export type { ExtractInput } from "./extract";
export { extractFacts } from "./extract";
