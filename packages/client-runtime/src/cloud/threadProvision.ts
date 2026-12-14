import type { CloudMachine, CloudOs } from "./provider.ts";

/** The steps a thread's sandbox goes through, in the order the status row shows them. */
export type ProvisionPhase =
  | "checking"
  | "preparing"
  | "creating"
  | "starting"
  | "connecting"
  | "pairing";

export type ProvisionStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "working"; readonly phase: ProvisionPhase; readonly startedAt: number }
  | { readonly kind: "ready"; readonly environmentId: string }
  | { readonly kind: "failed" }
  | { readonly kind: "cancelled" };

/** What it takes to start a thread's sandbox; the thread id is the label it is found by again. */
export interface ProvisionInput {
  readonly name: string;
  readonly autoStopInterval: number;
  readonly threadId: string;
  readonly project?: string;
  readonly os?: CloudOs;
  readonly reservation?: { readonly id: string; readonly region: string };
}

/** A message the user sent before the sandbox was ready. `payload` is lost on a restart. */
export interface QueuedMessage<Payload> {
  readonly id: string;
  readonly prompt: string;
  readonly createdAt: string;
  readonly payload: Payload | undefined;
  readonly sending: boolean;
}

export interface ProvisionSnapshot<Payload> {
  readonly status: ProvisionStatus;
  readonly messages: readonly QueuedMessage<Payload>[];
  // The key could not cache an image, so the first launch builds it inline.
  readonly inlineBuild: boolean;
  // Loaded from a previous run of the app, still waiting for something to resume it.
  readonly restored: boolean;
}

/** The part of the machine operations a thread's provisioning needs. */
export interface ProvisionMachines {
  getSnapshot(): { readonly phase: string; readonly inlineBuild: boolean };
  subscribe(listener: () => void): () => void;
  cancel(): void;
  findForThread(threadId: string): Promise<CloudMachine | null | undefined>;
  open(machineId: string): Promise<string | undefined>;
  create(input: ProvisionInput): Promise<string | undefined>;
  destroy(machineId: string): Promise<void>;
}

export interface ProvisionStorage {
  read(): string | null;
  write(value: string | null): void;
}

export interface PhaseTiming {
  readonly phase: ProvisionPhase;
  readonly ms: number;
}

const IDLE: ProvisionSnapshot<never> = {
  status: { kind: "idle" },
  messages: [],
  inlineBuild: false,
  restored: false,
};

const MACHINE_PHASES: Readonly<Record<string, ProvisionPhase>> = {
  loading: "checking",
  preparing: "preparing",
  creating: "creating",
  starting: "starting",
  connecting: "connecting",
  pairing: "pairing",
};

interface Stored {
  readonly input: ProvisionInput;
  readonly messages: readonly { id: string; prompt: string; createdAt: string }[];
}

interface Entry<Payload> {
  input: ProvisionInput;
  snapshot: ProvisionSnapshot<Payload>;
  // Set while a start is in flight, so a second one never creates a second sandbox.
  running: Promise<void> | null;
  abort: AbortController | null;
  // Whether this run owns the machine operation, so cancelling it never stops another thread's.
  operating: boolean;
  draining: boolean;
}

function parseStored(raw: string | null): Record<string, Stored> {
  if (raw === null) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return {};
    const records: Record<string, Stored> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!item || typeof item !== "object" || !("input" in item) || !("messages" in item))
        continue;
      const { input, messages } = item;
      if (
        !input ||
        typeof input !== "object" ||
        !("threadId" in input) ||
        typeof input.threadId !== "string" ||
        !Array.isArray(messages)
      ) {
        continue;
      }
      records[key] = {
        input: input as ProvisionInput,
        messages: messages.flatMap((message: unknown) =>
          message &&
          typeof message === "object" &&
          "id" in message &&
          typeof message.id === "string" &&
          "prompt" in message &&
          typeof message.prompt === "string" &&
          "createdAt" in message &&
          typeof message.createdAt === "string"
            ? [{ id: message.id, prompt: message.prompt, createdAt: message.createdAt }]
            : [],
        ),
      };
    }
    return records;
  } catch {
    return {};
  }
}

/**
 * A sandbox is found again by its thread id before one is created, so a retry or a restart never
 * makes a second one. `drain` hands each message to the caller and moves on only once it is taken.
 */
export function createCloudThreadProvisioner<Payload>(deps: {
  readonly machines: ProvisionMachines;
  readonly storage: ProvisionStorage;
  readonly now: () => number;
  readonly onPhaseTiming?: (timing: PhaseTiming) => void;
}) {
  const { machines, storage, now } = deps;
  const entries = new Map<string, Entry<Payload>>();
  // One thread provisions at a time: they share the machine operations' single lock.
  let turn: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const persist = () => {
    const stored: Record<string, Stored> = {};
    for (const [key, entry] of entries) {
      const { messages } = entry.snapshot;
      if (messages.length === 0) continue;
      stored[key] = {
        input: entry.input,
        messages: messages.map(({ id, prompt, createdAt }) => ({ id, prompt, createdAt })),
      };
    }
    storage.write(Object.keys(stored).length === 0 ? null : JSON.stringify(stored));
  };

  const update = (key: string, change: Partial<ProvisionSnapshot<Payload>>) => {
    const entry = entries.get(key);
    if (!entry) return;
    entry.snapshot = { ...entry.snapshot, ...change };
    if ("messages" in change) persist();
    notify();
  };

  for (const [key, stored] of Object.entries(parseStored(storage.read()))) {
    entries.set(key, {
      input: stored.input,
      snapshot: {
        status: { kind: "idle" },
        messages: stored.messages.map((message) => ({
          ...message,
          payload: undefined,
          sending: false,
        })),
        inlineBuild: false,
        restored: true,
      },
      running: null,
      abort: null,
      operating: false,
      draining: false,
    });
  }

  // The machine operations hold one lock, so a thread waits its turn rather than failing.
  const free = () => {
    const { phase } = machines.getSnapshot();
    return phase === "idle" || phase === "failed";
  };
  const whenFree = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (free()) return resolve();
      const stop = machines.subscribe(() => {
        if (!free()) return;
        stop();
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
      const onAbort = () => {
        stop();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

  // Follows the machine operation's phase for this thread and reports how long each one took.
  const follow = (key: string) => {
    let current: ProvisionPhase | null = null;
    let since = now();
    const settle = () => {
      if (current !== null) deps.onPhaseTiming?.({ phase: current, ms: now() - since });
      current = null;
    };
    const stop = machines.subscribe(() => {
      const entry = entries.get(key);
      if (!entry?.operating || entry.snapshot.status.kind !== "working") return;
      const { phase, inlineBuild } = machines.getSnapshot();
      const next = MACHINE_PHASES[phase];
      if (inlineBuild !== entry.snapshot.inlineBuild) update(key, { inlineBuild });
      if (next === undefined || next === current) return;
      settle();
      current = next;
      since = now();
      update(key, {
        status: { kind: "working", phase: next, startedAt: entry.snapshot.status.startedAt },
      });
    });
    return () => {
      settle();
      stop();
    };
  };

  async function provision(key: string, entry: Entry<Payload>, controller: AbortController) {
    const { signal } = controller;
    const startedAt = now();
    update(key, { status: { kind: "working", phase: "checking", startedAt } });
    const unfollow = follow(key);
    try {
      let found: CloudMachine | null | undefined;
      // Another operation can take the lock between the wait and the call; that is not a failure.
      do {
        await whenFree(signal);
        entry.operating = true;
        found = await machines.findForThread(entry.input.threadId);
        signal.throwIfAborted();
      } while (found === undefined && !free());
      if (found === undefined) throw new Error("Daytona could not be asked.");
      const environmentId = found
        ? await machines.open(found.id)
        : await machines.create(entry.input);
      signal.throwIfAborted();
      if (!environmentId) throw new Error("The sandbox did not connect.");
      entry.operating = false;
      update(key, { status: { kind: "ready", environmentId } });
    } catch {
      entry.operating = false;
      // A cancel settles the status itself, after it has cleaned up.
      if (!signal.aborted) update(key, { status: { kind: "failed" } });
    } finally {
      unfollow();
    }
  }

  function begin(key: string) {
    const entry = entries.get(key);
    if (!entry || entry.running) return;
    const controller = new AbortController();
    entry.abort = controller;
    update(key, { status: { kind: "working", phase: "checking", startedAt: now() } });
    const running = turn
      .then(() => (controller.signal.aborted ? undefined : provision(key, entry, controller)))
      .finally(() => {
        entry.running = null;
        entry.abort = null;
      });
    entry.running = running;
    turn = running.catch(() => undefined);
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(key: string): ProvisionSnapshot<Payload> {
      return entries.get(key)?.snapshot ?? IDLE;
    },

    /**
     * Takes a message for a thread and, if its sandbox is not on the way, starts it. Sends made
     * while one is starting wait their turn behind it.
     */
    enqueue(
      key: string,
      input: ProvisionInput | null,
      message: { readonly id: string; readonly prompt: string; readonly createdAt: string },
      payload: Payload,
    ) {
      const queued: QueuedMessage<Payload> = { ...message, payload, sending: false };
      const entry = entries.get(key);
      if (!entry) {
        if (input === null) return;
        entries.set(key, {
          input,
          snapshot: { ...IDLE, messages: [queued] },
          running: null,
          abort: null,
          operating: false,
          draining: false,
        });
        persist();
        notify();
        begin(key);
        return;
      }
      if (entry.snapshot.messages.some((existing) => existing.id === message.id)) return;
      if (input !== null) entry.input = input;
      update(key, { messages: [...entry.snapshot.messages, queued], restored: false });
      const { kind } = entry.snapshot.status;
      if (kind === "idle" || kind === "cancelled") begin(key);
    },

    /** Picks up what a previous run of the app left: finds its sandbox again and carries on. */
    resume(key: string) {
      const entry = entries.get(key);
      if (!entry || entry.snapshot.status.kind !== "idle") return;
      update(key, { restored: false });
      begin(key);
    },

    // Also starts a cancelled sandbox again, which finds nothing left of the old one.
    retry(key: string) {
      const entry = entries.get(key);
      const kind = entry?.snapshot.status.kind;
      if (kind !== "failed" && kind !== "cancelled") return;
      begin(key);
    },

    /** For a failure after the sandbox was paired, such as the thread not moving onto it. */
    fail(key: string) {
      const entry = entries.get(key);
      if (!entry || entry.running) return;
      update(key, { status: { kind: "failed" } });
    },

    /**
     * Stops what is starting and destroys the sandbox it made, found by the thread's label because
     * a cancel can land before the machine is known. The messages stay, unsent.
     */
    async cancel(key: string) {
      const entry = entries.get(key);
      if (!entry) return;
      const { running, abort } = entry;
      abort?.abort();
      if (entry.operating) machines.cancel();
      await running;
      const found = await machines.findForThread(entry.input.threadId);
      if (found) await machines.destroy(found.id);
      update(key, { status: { kind: "cancelled" } });
    },

    /** Hands back the messages that were never sent and forgets the thread's provisioning. */
    takeUnsent(key: string) {
      const entry = entries.get(key);
      if (!entry || entry.running) return [];
      const unsent = entry.snapshot.messages;
      entries.delete(key);
      persist();
      notify();
      return unsent;
    },

    /**
     * Delivers the queued messages one at a time, in order, once the sandbox is paired. `deliver`
     * resolves true once the message was taken for sending; false leaves it queued for the next
     * call. A message is never handed over twice while it is being sent or after it was taken.
     */
    async drain(
      key: string,
      deliver: (message: QueuedMessage<Payload>, take: () => void) => Promise<boolean>,
    ) {
      const entry = entries.get(key);
      if (!entry || entry.draining || entry.snapshot.status.kind !== "ready") return "idle";
      entry.draining = true;
      try {
        for (;;) {
          const [next] = entry.snapshot.messages;
          if (!next) {
            entries.delete(key);
            persist();
            notify();
            return "done";
          }
          update(key, {
            messages: entry.snapshot.messages.map((message) =>
              message === next ? { ...message, sending: true } : message,
            ),
          });
          const sending = entry.snapshot.messages[0]!;
          // `take` is called the moment the sender has the message, so it leaves the queue then
          // and not when the sender finishes, which is what makes sending it twice impossible.
          let taken = false;
          const take = () => {
            if (taken) return;
            taken = true;
            update(key, {
              messages: entry.snapshot.messages.filter((message) => message.id !== sending.id),
            });
          };
          const accepted = await deliver(sending, take).catch(() => false);
          if (accepted) take();
          if (!taken) {
            update(key, {
              messages: entry.snapshot.messages.map((message) =>
                message.id === sending.id ? { ...message, sending: false } : message,
              ),
            });
            return "blocked";
          }
        }
      } finally {
        entry.draining = false;
      }
    },
  };
}

export type CloudThreadProvisioner<Payload> = ReturnType<
  typeof createCloudThreadProvisioner<Payload>
>;
