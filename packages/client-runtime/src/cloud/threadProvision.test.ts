import { describe, expect, it } from "vite-plus/test";

import { CloudAccountRequired } from "./errors.ts";
import type { CloudMachine } from "./provider.ts";
import {
  createCloudThreadProvisioner,
  type PhaseTiming,
  type ProvisionInput,
  type ProvisionMachines,
  type ProvisionStorage,
} from "./threadProvision.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// A stand-in for the machine operations: one lock, a list of sandboxes, and gates a test opens.
function fakeMachines(options: { readonly failFirstCreate?: boolean } = {}) {
  const sandboxes: CloudMachine[] = [];
  const calls = { create: 0, open: [] as string[], destroy: [] as string[], cancel: 0 };
  let phase = "idle";
  let inlineBuild = false;
  let createsToFail = options.failFirstCreate ? 1 : 0;
  const listeners = new Set<() => void>();
  const gate = { create: deferred(), pair: deferred() };
  const setPhase = (next: string) => {
    phase = next;
    for (const listener of listeners) listener();
  };
  const machines: ProvisionMachines = {
    getSnapshot: () => ({ phase, inlineBuild }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancel() {
      calls.cancel += 1;
      gate.create.resolve();
    },
    async findForThread(threadId) {
      setPhase("loading");
      setPhase("idle");
      return sandboxes.find((machine) => machine.threadId === threadId) ?? null;
    },
    async open(machineId) {
      calls.open.push(machineId);
      setPhase("starting");
      setPhase("pairing");
      await gate.pair.promise;
      setPhase("idle");
      return `env-${machineId}`;
    },
    async create(input: ProvisionInput) {
      calls.create += 1;
      setPhase("creating");
      inlineBuild = true;
      await gate.create.promise;
      sandboxes.push({
        id: `sandbox-${calls.create}`,
        name: input.name,
        state: "running",
        threadId: input.threadId,
      });
      if (createsToFail > 0) {
        createsToFail -= 1;
        setPhase("failed");
        return undefined;
      }
      setPhase("pairing");
      await gate.pair.promise;
      setPhase("idle");
      return `env-sandbox-${calls.create}`;
    },
    async destroy(machineId) {
      calls.destroy.push(machineId);
      const index = sandboxes.findIndex((machine) => machine.id === machineId);
      if (index >= 0) sandboxes.splice(index, 1);
    },
  };
  return { machines, sandboxes, calls, gate };
}

function memoryStorage(initial: string | null = null): ProvisionStorage & { value: string | null } {
  const store = {
    value: initial,
    read: () => store.value,
    write: (value: string | null) => {
      store.value = value;
    },
  };
  return store;
}

const input: ProvisionInput = { name: "app-1", autoStopInterval: 30, threadId: "thread-1" };
const message = (id: string) => ({
  id,
  prompt: `prompt ${id}`,
  createdAt: `2026-01-01T00:00:0${id}Z`,
});

function setup(options: Parameters<typeof fakeMachines>[0] = {}, storage = memoryStorage()) {
  const fake = fakeMachines(options);
  let clock = 0;
  const timings: PhaseTiming[] = [];
  const provisioner = createCloudThreadProvisioner<string>({
    machines: fake.machines,
    storage,
    now: () => (clock += 10),
    onPhaseTiming: (timing) => timings.push(timing),
  });
  return { ...fake, provisioner, storage, timings };
}

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));
async function flush() {
  for (let index = 0; index < 20; index++) await settle();
}

describe("cloud thread provisioning", () => {
  it("holds the message and shows progress before the sandbox exists", async () => {
    const { provisioner, gate } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    const snapshot = provisioner.getSnapshot("draft");
    expect(snapshot.status.kind).toBe("working");
    expect(snapshot.messages.map(({ id, prompt }) => [id, prompt])).toEqual([["1", "prompt 1"]]);
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    expect(provisioner.getSnapshot("draft").status).toEqual({
      kind: "ready",
      environmentId: "env-sandbox-1",
    });
  });

  it("flushes queued messages once and in order, including ones sent while starting", async () => {
    const { provisioner, gate, calls } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    provisioner.enqueue("draft", input, message("2"), "p2");
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    const delivered: string[] = [];
    const deliver = async (queued: { readonly id: string }) => {
      delivered.push(queued.id);
      // A message typed while the first is being sent still goes after it.
      if (queued.id === "1") provisioner.enqueue("draft", input, message("3"), "p3");
      return true;
    };
    await Promise.all([
      provisioner.drain("draft", deliver),
      provisioner.drain("draft", deliver),
      provisioner.drain("draft", deliver),
    ]);
    await provisioner.drain("draft", deliver);
    expect(delivered).toEqual(["1", "2", "3"]);
    expect(calls.create).toBe(1);
    expect(provisioner.getSnapshot("draft").messages).toEqual([]);
  });

  it("never starts a second sandbox for a thread that is already starting", async () => {
    const { provisioner, gate, calls } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    provisioner.enqueue("draft", input, message("2"), "p2");
    provisioner.retry("draft");
    provisioner.resume("draft");
    await flush();
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    expect(calls.create).toBe(1);
  });

  it("keeps a message queued when the thread cannot take it yet, and sends it once later", async () => {
    const { provisioner, gate } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    let attempts = 0;
    const sent: string[] = [];
    const deliver = async (queued: { readonly id: string }) => {
      attempts += 1;
      if (attempts === 1) return false;
      sent.push(queued.id);
      return true;
    };
    expect(await provisioner.drain("draft", deliver)).toBe("blocked");
    expect(provisioner.getSnapshot("draft").messages.map(({ id }) => id)).toEqual(["1"]);
    expect(await provisioner.drain("draft", deliver)).toBe("done");
    expect(sent).toEqual(["1"]);
  });

  it("cancels by destroying the sandbox it made, and sends nothing", async () => {
    const { provisioner, gate, calls, sandboxes } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    const cancelling = provisioner.cancel("draft");
    // The create was already under way when the cancel landed.
    gate.create.resolve();
    gate.pair.resolve();
    await cancelling;
    expect(calls.cancel).toBe(1);
    expect(calls.destroy).toEqual(["sandbox-1"]);
    expect(sandboxes).toEqual([]);
    const snapshot = provisioner.getSnapshot("draft");
    expect(snapshot.status.kind).toBe("cancelled");
    const delivered: string[] = [];
    expect(
      await provisioner.drain("draft", async (queued) => (delivered.push(queued.id), true)),
    ).toBe("idle");
    expect(delivered).toEqual([]);
    // Switching to Local hands the message back unsent.
    expect(provisioner.takeUnsent("draft").map(({ id }) => id)).toEqual(["1"]);
    expect(provisioner.getSnapshot("draft").messages).toEqual([]);
  });

  it("resumes a sandbox found by its thread label after a restart instead of creating another", async () => {
    const first = setup();
    first.provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    first.gate.create.resolve();
    await flush();
    // The app quits while pairing: the sandbox exists, the message is still unsent.
    expect(first.sandboxes).toHaveLength(1);
    expect(first.storage.value).not.toBeNull();
    const second = fakeMachines();
    second.sandboxes.push(...first.sandboxes);
    const restarted = createCloudThreadProvisioner<string>({
      machines: second.machines,
      storage: memoryStorage(first.storage.value),
      now: () => 0,
    });
    const restored = restarted.getSnapshot("draft");
    expect(restored.restored).toBe(true);
    expect(restored.messages.map(({ prompt }) => prompt)).toEqual(["prompt 1"]);
    expect(restored.messages[0]?.payload).toBeUndefined();
    restarted.resume("draft");
    second.gate.pair.resolve();
    await flush();
    expect(second.calls.create).toBe(0);
    expect(second.calls.open).toEqual(["sandbox-1"]);
    expect(restarted.getSnapshot("draft").status.kind).toBe("ready");
  });

  it("retries a failure by resuming the sandbox it left, and sends the message once", async () => {
    const { provisioner, gate, calls } = setup({ failFirstCreate: true });
    provisioner.enqueue("draft", input, message("1"), "p1");
    gate.create.resolve();
    await flush();
    expect(provisioner.getSnapshot("draft").status.kind).toBe("failed");
    expect(provisioner.getSnapshot("draft").messages).toHaveLength(1);
    provisioner.retry("draft");
    gate.pair.resolve();
    await flush();
    expect(calls.create).toBe(1);
    expect(calls.open).toEqual(["sandbox-1"]);
    const delivered: string[] = [];
    await provisioner.drain("draft", async (queued) => (delivered.push(queued.id), true));
    await provisioner.drain("draft", async (queued) => (delivered.push(queued.id), true));
    expect(delivered).toEqual(["1"]);
  });

  it("reports how long each phase took, and that the image was built inline", async () => {
    const { provisioner, gate, timings } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    expect(timings.map(({ phase }) => phase)).toEqual(["checking", "creating", "pairing"]);
    expect(timings.every(({ ms }) => ms > 0)).toBe(true);
    expect(JSON.stringify(timings)).not.toMatch(/thread-1|prompt/);
    expect(provisioner.getSnapshot("draft").inlineBuild).toBe(true);
  });

  it("does not send a message again once it was taken, even if the sender then fails", async () => {
    const { provisioner, gate } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    let attempts = 0;
    await provisioner.drain("draft", async (_queued, take) => {
      attempts += 1;
      take();
      throw new Error("the thread went away after it took the message");
    });
    await provisioner.drain("draft", async () => {
      attempts += 1;
      return true;
    });
    expect(attempts).toBe(1);
    expect(provisioner.getSnapshot("draft").messages).toEqual([]);
  });

  it("starts again after a cancel with the message kept, and sends it once", async () => {
    const { provisioner, gate, calls } = setup();
    provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    const cancelling = provisioner.cancel("draft");
    gate.create.resolve();
    gate.pair.resolve();
    await cancelling;
    provisioner.retry("draft");
    await flush();
    expect(calls.create).toBe(2);
    const delivered: string[] = [];
    await provisioner.drain("draft", async (queued) => (delivered.push(queued.id), true));
    expect(delivered).toEqual(["1"]);
  });

  it("queues while the account is missing, then retries without sending the message twice", async () => {
    const { provisioner, machines, gate } = setup();
    const find = machines.findForThread;
    let asks = 0;
    machines.findForThread = async (threadId) => {
      asks += 1;
      if (asks === 1) throw new CloudAccountRequired();
      return find(threadId);
    };
    provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    expect(provisioner.getSnapshot("draft").status.kind).toBe("needs-account");
    expect(provisioner.getSnapshot("draft").messages).toHaveLength(1);
    provisioner.retry("draft");
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    expect(provisioner.getSnapshot("draft").status.kind).toBe("ready");
    const delivered: string[] = [];
    await provisioner.drain("draft", async (queued) => (delivered.push(queued.id), true));
    await provisioner.drain("draft", async (queued) => (delivered.push(queued.id), true));
    expect(delivered).toEqual(["1"]);
  });

  it("does not start a second sandbox when an expired one is replaced", async () => {
    const { provisioner, machines, sandboxes, calls, gate } = setup();
    sandboxes.push({ id: "old", name: "old", state: "expired", threadId: "thread-1" });
    provisioner.enqueue("draft", input, message("1"), "p1");
    await flush();
    expect(provisioner.getSnapshot("draft").status.kind).toBe("expired");
    expect(calls.create).toBe(0);
    provisioner.replace("draft");
    gate.create.resolve();
    gate.pair.resolve();
    await flush();
    expect(calls.destroy).toEqual(["old"]);
    expect(calls.create).toBe(1);
    expect(sandboxes.map((machine) => machine.id)).toEqual(["sandbox-1"]);
    const delivered: string[] = [];
    await provisioner.drain("draft", async (queued) => (delivered.push(queued.id), true));
    expect(delivered).toEqual(["1"]);
    expect(machines.getSnapshot().phase).toBe("idle");
  });

  it("does not start a sandbox for a message that has no thread to start one for", async () => {
    const { provisioner, calls } = setup();
    provisioner.enqueue("unknown", null, message("1"), "p1");
    await flush();
    expect(calls.create).toBe(0);
    expect(provisioner.getSnapshot("unknown").messages).toEqual([]);
  });
});
