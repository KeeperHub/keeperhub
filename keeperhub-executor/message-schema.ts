import { z } from "zod";
import { MAX_DATE_EPOCH_MS, SAFE_CORRELATION_ID } from "./latency";
import type { ExecutorMessage } from "./types";

/**
 * Runtime validation for SQS trigger message bodies, mirroring the TypeScript
 * union in ./types.ts (ExecutorMessage). The consumer previously cast the
 * JSON.parse result straight to ExecutorMessage with no shape check; this gates
 * the parsed body before any workflow load/dispatch.
 *
 * Identity fields (workflowId, triggerType, and executionId where the producer
 * always sends one) are strict. Free-form payloads (triggerData / input) are
 * left permissive on purpose so a legitimate producer payload is never rejected
 * - the security-relevant fields are the identity ones. Unknown extra top-level
 * keys are stripped by default (not an error).
 *
 * Keep in sync with ./types.ts.
 */

const workflowId = z.string().min(1);
const payload = z.record(z.string(), z.unknown());

const scheduleMessageSchema = z.object({
  triggerType: z.literal("schedule"),
  workflowId,
  scheduleId: z.string().min(1),
  triggerTime: z.string(),
  executionId: z.string().optional(),
});

const blockMessageSchema = z.object({
  triggerType: z.literal("block"),
  workflowId,
  userId: z.string(),
  executionId: z.string().optional(),
  triggerData: z.object({
    blockNumber: z.number(),
    blockHash: z.string(),
    blockTimestamp: z.number(),
    parentHash: z.string(),
    // Block Trigger "Also run when a slot is missed": set on every run while it applies.
    missedSlot: z.boolean().optional(),
    slotTimestamp: z.number().optional(),
    targetSlot: z.number().optional(),
    targetSlotTimestamp: z.number().optional(),
  }),
});

const eventMessageSchema = z.object({
  triggerType: z.literal("event"),
  workflowId,
  userId: z.string(),
  executionId: z.string().optional(),
  // The event producer types triggerData as `unknown` (workflow-sqs.ts) and
  // passes decoded event data through verbatim; keep this permissive so a
  // non-object payload never fails an already-authenticated message.
  triggerData: z.unknown(),
  // Latency correlation (issue #2289): optional so messages enqueued by
  // older trackers (without the fields) still validate and dispatch. Both are
  // bounded because both become load-bearing downstream: observedAt is
  // rendered with `new Date(at).toISOString()` and correlationId is written
  // into the runner Job's Kubernetes labels, where a 63-char cap and a
  // restricted charset mean an over-long or slash-bearing value fails Job
  // creation. Bounded here is the producer contract; the consumers
  // (latency.ts, k8s-job.ts) additionally drop an unusable value, so a bad
  // field is never the reason a transaction fails.
  correlationId: z.string().regex(SAFE_CORRELATION_ID).optional(),
  observedAt: z.number().safe().gte(0).lte(MAX_DATE_EPOCH_MS).optional(),
  // Display only and checked when read (source-time.ts): never a reason to drop a message.
  sourceAt: z.unknown().optional(),
});

const upstreamMessageSchema = z.object({
  triggerType: z.literal("upstream"),
  workflowId,
  userId: z.string().min(1),
  executionId: z.string().min(1),
  configHash: z.string().regex(/^[a-f0-9]{64}$/),
  triggerData: z.object({
    source: z.literal("pyth-hermes"),
    speculative: z.literal(true),
    sourceUpdateId: z.string().min(1),
    feedId: z.string().regex(/^[a-f0-9]{64}$/),
    price: z.string(),
    confidence: z.string(),
    exponent: z.number().int(),
    publishTime: z.number().int().positive(),
    expiresAt: z.number().int().positive(),
    direction: z.enum(["above", "below"]),
    threshold: z.string(),
  }),
});

// manual and webhook share a shape but are separate literal branches so the
// discriminated union stays on a single literal discriminator per branch.
const manualFields = {
  workflowId,
  userId: z.string(),
  executionId: z.string().min(1),
  organizationId: z.string().optional(),
  input: payload,
};
const manualMessageSchema = z.object({
  triggerType: z.literal("manual"),
  ...manualFields,
});
const webhookMessageSchema = z.object({
  triggerType: z.literal("webhook"),
  ...manualFields,
});

export const executorMessageSchema = z.discriminatedUnion("triggerType", [
  scheduleMessageSchema,
  blockMessageSchema,
  eventMessageSchema,
  upstreamMessageSchema,
  manualMessageSchema,
  webhookMessageSchema,
]);

// Compile-time drift guard binding this schema to ExecutorMessage in ./types.ts
// (the "Keep in sync" comment above is otherwise unenforced). If a new trigger
// type or a new required field is added to ExecutorMessage without a matching
// schema branch/field, every message of that shape would be dropped as
// invalid_schema in enforce mode - so instead this stops compiling: each
// ExecutorMessage variant must be a valid input to the schema.
type Assert<T extends true> = T;
type _SchemaCoversExecutorMessage = Assert<
  ExecutorMessage extends z.input<typeof executorMessageSchema> ? true : false
>;
