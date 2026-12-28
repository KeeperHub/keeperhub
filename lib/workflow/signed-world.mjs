import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  getQueuePrefixKind,
  reenqueueActiveRuns,
  StepInvokePayloadSchema,
  WorkflowInvokePayloadSchema,
} from "@workflow/world";
import { createLocalWorld } from "@workflow/world-local";
import { createWorld as createPostgresWorld } from "@workflow/world-postgres";

/**
 * The workflow engine's world, with signed deliveries. The engine sends its
 * jobs to public routes, and a job can start a run for any organization.
 *
 * WORKFLOW_TARGET_WORLD names this file. The engine loads it with require() at
 * runtime, so it is plain JavaScript and imports nothing from the app.
 */

/** @typedef {import("@workflow/world").World} World */
/** @typedef {Parameters<World["createQueueHandler"]>[0]} QueuePrefix */

export const SIGNATURE_HEADER = "x-kh-wf-signature";
const POSTGRES_WORLD = "@workflow/world-postgres";
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const MIN_SECRET_LENGTH = 32;
/** What a caller may put in a log line. */
const LOGGABLE = /^[\w./@$-]{1,200}$/;

/** The local world keeps its jobs in this process, so a key of its own will do. */
const localSecret = randomBytes(32).toString("hex");

/** @returns {string} the world to wrap, set by instrumentation.ts if the deployment names another or none */
function innerWorld() {
  return process.env.WORKFLOW_SIGNED_WORLD_INNER || POSTGRES_WORLD;
}

/**
 * The secret that signs, then one that is only accepted, for a change of key.
 * @returns {string[]}
 */
function deliverySecrets() {
  const secret =
    process.env.WORKFLOW_DELIVERY_HMAC_SECRET ||
    (innerWorld() === "local" ? localSecret : undefined);
  if (!secret) {
    throw new Error(
      "WORKFLOW_DELIVERY_HMAC_SECRET is not set: give every app process the same random value (openssl rand -hex 32)"
    );
  }
  const previous = process.env.WORKFLOW_DELIVERY_HMAC_SECRET_PREVIOUS;
  const secrets = previous ? [secret, previous] : [secret];
  if (secrets.some(({ length }) => length < MIN_SECRET_LENGTH)) {
    throw new Error(
      `WORKFLOW_DELIVERY_HMAC_SECRET and its _PREVIOUS need at least ${MIN_SECRET_LENGTH} characters`
    );
  }
  return secrets;
}

/**
 * No timestamp: a sleeping run is delivered hours later with the same headers,
 * and a repeated delivery only continues the same run.
 * @param {string} secret
 * @param {string} queueName
 * @param {string | Uint8Array} body
 */
function signatureOf(secret, queueName, body) {
  return createHmac("sha256", secret)
    .update(`workflow-delivery\n${queueName}\n`)
    .update(body)
    .digest("hex");
}

/**
 * The body as the wrapped worlds serialize it.
 * @param {unknown} message
 */
function serialize(message) {
  return JSON.stringify(message, (_key, value) =>
    value instanceof Uint8Array
      ? { __type: "Uint8Array", data: Buffer.from(value).toString("base64") }
      : value
  );
}

/** @param {Headers} headers */
function givenSignature(headers) {
  return headers.get(SIGNATURE_HEADER) ?? "";
}

/**
 * @param {Headers} headers
 * @param {Uint8Array} body
 * @returns {number} the place of the secret that signed it, or -1
 */
function signedBy(headers, body) {
  const given = givenSignature(headers);
  const queueName = headers.get("x-vqs-queue-name") ?? "";
  if (!HEX_SHA256.test(given)) {
    return -1;
  }
  return deliverySecrets().findIndex((secret) =>
    timingSafeEqual(
      Buffer.from(given),
      Buffer.from(signatureOf(secret, queueName, body))
    )
  );
}

/**
 * Whether the database holds the run or step that an unsigned job names. The
 * engine then works from what is stored; any other job could create a run or
 * give a step's input to another function. Reads the job as its route does.
 * @param {World} world
 * @param {QueuePrefix} prefix
 * @param {Headers} headers
 * @param {Uint8Array} body
 */
async function isStoredJob(world, prefix, headers, body) {
  const options = /** @type {const} */ ({ resolveData: "none" });
  try {
    const job = JSON.parse(Buffer.from(body).toString());
    let name;
    if (getQueuePrefixKind(prefix) === "workflow") {
      const { runId } = WorkflowInvokePayloadSchema.parse(job);
      name = (await world.runs.get(runId, options)).workflowName;
    } else {
      const { workflowRunId, stepId } = StepInvokePayloadSchema.parse(job);
      const step = await world.steps.get(workflowRunId, stepId, options);
      if (step.runId !== workflowRunId) {
        return false;
      }
      name = step.stepName;
    }
    return headers.get("x-vqs-queue-name") === `${prefix}${name}`;
  } catch {
    return false;
  }
}

/**
 * Says what happened to a delivery, why, and which it was.
 * @param {string} outcome
 * @param {Headers} headers
 * @param {string} [reason]
 */
function logDelivery(
  outcome,
  headers,
  reason = `${headers.has(SIGNATURE_HEADER) ? "wrong" : "missing"} signature`
) {
  const [queue, message] = ["x-vqs-queue-name", "x-vqs-message-id"].map(
    (name) => {
      const value = headers.get(name) ?? "";
      return LOGGABLE.test(value) ? value : "unknown";
    }
  );
  console.log(
    `[engine-delivery] ${outcome} a delivery: ${reason}, queue ${queue}, message ${message}`
  );
}

/**
 * Signs every job `world` sends, and answers 404 to a delivery without a valid
 * signature. WORKFLOW_UNSIGNED_DELIVERIES=log accepts and logs those of stored
 * runs, while jobs from before the signed release can still be waiting.
 * @param {World} world
 * @returns {World}
 */
export function signDeliveries(world) {
  /** @type {World["queue"]} */
  const queue = (queueName, message, options) => {
    const [secret] = deliverySecrets();
    const signature = signatureOf(secret, queueName, serialize(message));
    return world.queue(queueName, message, {
      ...options,
      headers: { ...options?.headers, [SIGNATURE_HEADER]: signature },
    });
  };

  return {
    ...world,
    queue,

    createQueueHandler(prefix, handler) {
      const deliver = world.createQueueHandler(prefix, handler);
      return async (request) => {
        const onlyLog = process.env.WORKFLOW_UNSIGNED_DELIVERIES === "log";
        /** @param {string} [reason] */
        const refuse = (reason) => {
          logDelivery("refused", request.headers, reason);
          return new Response(null, { status: 404 });
        };
        // Before the body is read, which can be of any size.
        if (!(onlyLog || HEX_SHA256.test(givenSignature(request.headers)))) {
          return refuse();
        }
        const body = new Uint8Array(await request.arrayBuffer());
        const signer = signedBy(request.headers, body);
        if (signer > 0) {
          logDelivery("accepted", request.headers, "signed with _PREVIOUS");
        }
        if (signer < 0) {
          if (
            !(
              onlyLog &&
              (await isStoredJob(world, prefix, request.headers, body))
            )
          ) {
            return refuse(
              onlyLog ? "no valid signature or stored run" : undefined
            );
          }
          logDelivery("accepted", request.headers);
        }
        return deliver(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body: body.byteLength > 0 ? body : null,
          })
        );
      };
    },

    async start() {
      deliverySecrets();
      // world.start() sends unfinished runs again through its own, unsigned
      // queue. Hide them from it, then send them signed.
      const { runs } = world;
      const { list } = runs;
      runs.list = async () => ({ data: [], cursor: null, hasMore: false });
      try {
        await world.start?.();
      } finally {
        runs.list = list;
      }
      await reenqueueActiveRuns(runs, queue, "signed-world");
    },
  };
}

/** Called by the engine. */
export function createWorld() {
  const inner = innerWorld();
  if (inner === "local") {
    return signDeliveries(
      createLocalWorld({ dataDir: process.env.WORKFLOW_LOCAL_DATA_DIR })
    );
  }
  if (inner === POSTGRES_WORLD) {
    return signDeliveries(createPostgresWorld());
  }
  throw new Error(`The signed workflow world cannot wrap "${inner}"`);
}
