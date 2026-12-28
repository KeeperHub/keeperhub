import { createHmac } from "node:crypto";
import type { World } from "@workflow/world";
import { createLocalWorld } from "@workflow/world-local";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWorld,
  SIGNATURE_HEADER,
  signDeliveries,
} from "@/lib/workflow/signed-world.mjs";

const QUEUE = "__wkf_workflow_demo";
const PREFIX = "__wkf_workflow_";
const STEP_PREFIX = "__wkf_step_";
const CURRENT = "current-".padEnd(32, "0");
const NEXT = "next-".padEnd(32, "0");
const MESSAGE = {
  runId: "wrun_1",
  requestedAt: new Date(0),
  runInput: { input: new Uint8Array([1, 2, 250]), note: "é", none: undefined },
};

type Queued = {
  name: string;
  body: string;
  headers: Record<string, string>;
};
type Handler = Parameters<World["createQueueHandler"]>[1];

const handled = vi.fn<Handler>();
let queued: Queued[];

/** The request handling of the real local world, with a queue that only stores. */
function storingWorld(overrides: Partial<World> = {}): World {
  const local = createLocalWorld();
  return {
    ...local,
    queue: vi.fn((name, message, options) => {
      queued.push({
        name,
        // As @workflow/world-postgres serializes it.
        body: JSON.stringify(message, (_key, value) =>
          value instanceof Uint8Array
            ? {
                __type: "Uint8Array",
                data: Buffer.from(value).toString("base64"),
              }
            : value
        ),
        headers: options?.headers ?? {},
      });
      return Promise.resolve({ messageId: null });
    }) as World["queue"],
    ...overrides,
  };
}

async function deliver(
  world: World,
  {
    name,
    body,
    headers,
  }: Omit<Queued, "body"> & { body: string | Uint8Array<ArrayBuffer> },
  prefix: Parameters<World["createQueueHandler"]>[0] = PREFIX
): Promise<Response> {
  return await world.createQueueHandler(
    prefix,
    handled
  )(
    new Request("http://localhost/.well-known/workflow/v1/flow", {
      method: "POST",
      body,
      headers: {
        ...headers,
        "x-vqs-queue-name": name,
        "x-vqs-message-id": "msg_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "x-vqs-message-attempt": "1",
      },
    })
  );
}

async function sendOne(world: World): Promise<Queued> {
  await world.queue(QUEUE, MESSAGE as never, { headers: { traceparent: "t" } });
  return queued[0];
}

beforeEach(() => {
  queued = [];
  handled.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("WORKFLOW_SIGNED_WORLD_INNER", "");
  vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET", CURRENT);
  vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET_PREVIOUS", "");
  vi.stubEnv("WORKFLOW_UNSIGNED_DELIVERIES", "");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a signed delivery", () => {
  it("reaches the engine with its message whole, and again on a retry", async () => {
    const world = signDeliveries(storingWorld());
    const job = await sendOne(world);
    expect(job.headers.traceparent).toBe("t");
    expect((await deliver(world, job)).status).toBe(200);
    expect((await deliver(world, job)).status).toBe(200);
    expect(handled).toHaveBeenCalledTimes(2);
    expect(handled.mock.calls[0][0]).toEqual({
      runId: "wrun_1",
      requestedAt: "1970-01-01T00:00:00.000Z",
      runInput: { input: new Uint8Array([1, 2, 250]), note: "é" },
    });
  });

  it("is accepted from another process with the same secret", async () => {
    const job = await sendOne(signDeliveries(storingWorld()));
    const other = signDeliveries(storingWorld());
    expect((await deliver(other, job)).status).toBe(200);
  });

  it("is accepted by every process in each deploy of a key change", async () => {
    const deploys = [
      [CURRENT, ""],
      [CURRENT, NEXT],
      [NEXT, CURRENT],
      [NEXT, ""],
    ];
    const world = signDeliveries(storingWorld());
    const use = ([secret, previous]: string[]) => {
      vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET", secret);
      vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET_PREVIOUS", previous);
    };
    for (let i = 1; i < deploys.length; i++) {
      for (const [signer, receiver] of [
        [deploys[i - 1], deploys[i]],
        [deploys[i], deploys[i - 1]],
      ]) {
        queued = [];
        use(signer);
        const job = await sendOne(world);
        use(receiver);
        expect((await deliver(world, job)).status).toBe(200);
      }
    }
  });

  it("is logged when only _PREVIOUS signed it", async () => {
    const world = signDeliveries(storingWorld());
    const job = await sendOne(world);
    await deliver(world, job);
    expect(console.log).not.toHaveBeenCalled();
    vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET", NEXT);
    vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET_PREVIOUS", CURRENT);
    await deliver(world, job);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("accepted a delivery: signed with _PREVIOUS")
    );
  });

  it("is refused once its key is dropped", async () => {
    const world = signDeliveries(storingWorld());
    const job = await sendOne(world);
    vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET", NEXT);
    expect((await deliver(world, job)).status).toBe(404);
  });

  // Fixed, so that a job from before a change of this file stays valid.
  it("covers the purpose, the queue name and the body", async () => {
    const job = await sendOne(signDeliveries(storingWorld()));
    expect(job.headers[SIGNATURE_HEADER]).toBe(
      createHmac("sha256", CURRENT)
        .update(`workflow-delivery\n${QUEUE}\n${job.body}`)
        .digest("hex")
    );
  });
});

describe("a delivery without a valid signature", () => {
  const forgeries: [string, (job: Queued) => Queued][] = [
    ["no signature", (job) => ({ ...job, headers: {} })],
    [
      "a made-up signature",
      (job) => ({ ...job, headers: { [SIGNATURE_HEADER]: "a".repeat(64) } }),
    ],
    [
      "a malformed signature",
      (job) => ({ ...job, headers: { [SIGNATURE_HEADER]: "a" } }),
    ],
    [
      "another body",
      (job) => ({ ...job, body: job.body.replace("wrun_1", "wrun_2") }),
    ],
    ["another queue", (job) => ({ ...job, name: `${job.name}2` })],
  ];

  it.each(forgeries)("with %s gets an empty 404", async (_, forge) => {
    const world = signDeliveries(storingWorld());
    const response = await deliver(world, forge(await sendOne(world)));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(handled).not.toHaveBeenCalled();
  });

  it.each([
    ["no", {}],
    ["a malformed", { [SIGNATURE_HEADER]: "a" }],
  ])(
    "with %s signature is refused before its body is read",
    async (_, headers) => {
      const request = new Request("http://localhost/", {
        method: "POST",
        body: "{}",
        headers: headers as Record<string, string>,
      });
      const handler = signDeliveries(storingWorld()).createQueueHandler(
        PREFIX,
        handled
      );
      expect((await handler(request)).status).toBe(404);
      expect(request.bodyUsed).toBe(false);
    }
  );

  it("is refused when bytes that decode to the same text differ", async () => {
    const world = signDeliveries(storingWorld());
    const job = { ...(await sendOne(world)), body: "\uFFFD" };
    job.headers = {
      [SIGNATURE_HEADER]: createHmac("sha256", CURRENT)
        .update(`workflow-delivery\n${QUEUE}\n${job.body}`)
        .digest("hex"),
    };
    const body = new Uint8Array([0xff]);
    expect((await deliver(world, { ...job, body })).status).toBe(404);
  });

  it("is logged with its reason, queue and message, but nothing else from the caller", async () => {
    const world = signDeliveries(storingWorld());
    const job = await sendOne(world);
    await deliver(world, { ...job, headers: {} });
    expect(console.log).toHaveBeenLastCalledWith(
      `[engine-delivery] refused a delivery: missing signature, queue ${QUEUE}, message msg_01ARZ3NDEKTSV4RRFFQ69G5FAV`
    );
    await deliver(world, { ...job, name: "a b [fake] line" });
    expect(console.log).toHaveBeenLastCalledWith(
      "[engine-delivery] refused a delivery: wrong signature, queue unknown, message msg_01ARZ3NDEKTSV4RRFFQ69G5FAV"
    );
  });

  describe("while the setting is log", () => {
    // What the database holds.
    const getRun = vi.fn(async (id: string) => {
      if (id !== "wrun_1") {
        throw new Error("Workflow run not found");
      }
      return { runId: "wrun_1", workflowName: "demo" };
    });
    // Like the Postgres world, it finds a step without its run.
    const getStep = vi.fn(async (_run: string, id: string) => {
      if (id !== "step_1") {
        throw new Error("Step not found");
      }
      return { runId: "wrun_1", stepId: "step_1", stepName: "add" };
    });
    const step = {
      workflowName: "demo",
      workflowRunId: "wrun_1",
      workflowStartedAt: 0,
      stepId: "step_1",
    };
    let world: World;

    async function send(queue: string, message: unknown): Promise<number> {
      const body =
        typeof message === "string" ? message : JSON.stringify(message);
      const prefix = queue.startsWith(STEP_PREFIX) ? STEP_PREFIX : PREFIX;
      const job = { name: queue, body, headers: {} };
      return (await deliver(world, job, prefix)).status;
    }

    beforeEach(() => {
      vi.stubEnv("WORKFLOW_UNSIGNED_DELIVERIES", "log");
      world = signDeliveries(
        storingWorld({
          runs: { get: getRun } as unknown as World["runs"],
          steps: { get: getStep } as unknown as World["steps"],
        })
      );
    });

    it.each([
      ["run", QUEUE, { runId: "wrun_1" }],
      ["step", `${STEP_PREFIX}add`, step],
    ])(
      "a job of a stored %s is accepted and logged",
      async (_, queue, message) => {
        expect(await send(queue, message)).toBe(200);
        expect(handled).toHaveBeenCalledOnce();
        expect(console.log).toHaveBeenCalledWith(
          expect.stringContaining("accepted a delivery: missing signature")
        );
      }
    );

    it.each([
      ["a new run", QUEUE, { runId: "wrun_2", runInput: {} }],
      [
        "a new run that also names a stored one",
        QUEUE,
        { ...step, runId: "wrun_2" },
      ],
      ["another workflow", `${PREFIX}other`, { runId: "wrun_1" }],
      ["a new step", `${STEP_PREFIX}add`, { ...step, stepId: "step_2" }],
      [
        "a step of another run",
        `${STEP_PREFIX}add`,
        { ...step, workflowRunId: "" },
      ],
      ["another step function", `${STEP_PREFIX}pay`, step],
      ["a step without its id", `${STEP_PREFIX}add`, { runId: "wrun_1" }],
      ["no run", QUEUE, { __healthCheck: true, correlationId: "c" }],
      ["no JSON", QUEUE, "x"],
    ])("a job for %s is refused", async (_, queue, message) => {
      expect(await send(queue, message)).toBe(404);
      expect(handled).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "refused a delivery: no valid signature or stored run"
        )
      );
    });

    it.each(["", "true"])(
      "a job is refused once the setting is %j",
      async (value) => {
        vi.stubEnv("WORKFLOW_UNSIGNED_DELIVERIES", value);
        const signature = { [SIGNATURE_HEADER]: "a".repeat(64) };
        const job = {
          name: QUEUE,
          body: '{"runId":"wrun_1"}',
          headers: signature,
        };
        expect((await deliver(world, job)).status).toBe(404);
      }
    );
  });
});

describe("start", () => {
  it("sends unfinished runs again signed, and only once", async () => {
    const list = vi.fn(({ status }: { status: string }) =>
      Promise.resolve({
        data: [{ runId: `wrun_${status}`, workflowName: "demo" }],
        cursor: null,
        hasMore: false,
      })
    );
    const runs = { list } as unknown as World["runs"];
    const inner = storingWorld({ runs });
    // What the wrapped world's own start() does.
    inner.start = async () => {
      const { data } = await runs.list({ status: "running" });
      for (const run of data) {
        await inner.queue(`${PREFIX}${run.workflowName}`, { runId: run.runId });
      }
    };
    const world = signDeliveries(inner);
    await world.start?.();
    expect(queued.map(({ body }) => JSON.parse(body).runId)).toEqual([
      "wrun_pending",
      "wrun_running",
    ]);
    for (const job of queued) {
      expect((await deliver(world, job)).status).toBe(200);
    }
    expect(runs.list).toBe(list);
  });

  it("lists runs again when the wrapped world does not start", async () => {
    const inner = storingWorld();
    const { list } = inner.runs;
    inner.start = () => Promise.reject(new Error("no database"));
    await expect(signDeliveries(inner).start?.()).rejects.toThrow(
      "no database"
    );
    expect(inner.runs.list).toBe(list);
  });
});

describe("without a secret", () => {
  beforeEach(() => {
    vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET", "");
  });

  it("does not start, send or accept on Postgres", async () => {
    const start = vi.fn();
    const world = signDeliveries(storingWorld({ start }));
    const missing = "WORKFLOW_DELIVERY_HMAC_SECRET is not set";
    await expect(world.start?.()).rejects.toThrow(missing);
    expect(start).not.toHaveBeenCalled();
    expect(() => world.queue(QUEUE, MESSAGE as never)).toThrow(missing);
    await expect(
      deliver(world, {
        name: QUEUE,
        body: "{}",
        headers: { [SIGNATURE_HEADER]: "a".repeat(64) },
      })
    ).rejects.toThrow(missing);
  });

  it.each([
    ["x".repeat(31), ""],
    [CURRENT, "short"],
  ])("does not start with a short one", async (secret, previous) => {
    vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET", secret);
    vi.stubEnv("WORKFLOW_DELIVERY_HMAC_SECRET_PREVIOUS", previous);
    await expect(signDeliveries(storingWorld()).start?.()).rejects.toThrow(
      "at least 32 characters"
    );
  });

  it("the local world signs with a key of its own", async () => {
    vi.stubEnv("WORKFLOW_SIGNED_WORLD_INNER", "local");
    const world = signDeliveries(storingWorld());
    const job = await sendOne(world);
    expect((await deliver(world, job)).status).toBe(200);
    expect((await deliver(world, { ...job, headers: {} })).status).toBe(404);
  });
});

describe("createWorld", () => {
  it("runs a job of the real local world through the signed handler", async () => {
    vi.stubEnv("WORKFLOW_SIGNED_WORLD_INNER", "local");
    const world = createWorld() as World & {
      registerHandler: (
        prefix: string,
        handler: (request: Request) => Promise<Response>
      ) => void;
    };
    world.registerHandler(PREFIX, world.createQueueHandler(PREFIX, handled));
    await world.queue(QUEUE, MESSAGE as never);
    await vi.waitFor(() => expect(handled).toHaveBeenCalledOnce());
    await world.close?.();
  });

  it("does not leave an unknown world unsigned", () => {
    vi.stubEnv("WORKFLOW_SIGNED_WORLD_INNER", "vercel");
    expect(() => createWorld()).toThrow('cannot wrap "vercel"');
  });
});
