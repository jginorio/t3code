import * as Effect from "effect/Effect";

import {
  CloudAccountRequired,
  CloudMachineExpired,
  isCloudAccountRequired,
  isCloudMachineExpired,
} from "./errors.ts";
import type { CloudMachine, CloudMachineProvider } from "./provider.ts";
import { SERVE_SCRIPT, SERVER_PORT } from "./vercelBootstrap.ts";

export type CloudPhase =
  | "idle"
  | "loading"
  | "creating"
  | "preparing"
  | "starting"
  | "connecting"
  | "pairing"
  | "stopping"
  | "destroying"
  | "preview"
  | "failed";

export interface CloudSnapshot {
  readonly configured: boolean;
  readonly checked: boolean;
  readonly machines: readonly CloudMachine[];
  readonly inlineBuild: boolean;
  readonly phase: CloudPhase;
  readonly expiredIds: readonly string[];
}

export interface CloudRoute {
  readonly provider: string;
  readonly machineId: string;
  readonly environmentId: string;
  readonly host: string;
}

export interface CloudPlatform {
  provider(): Promise<CloudMachineProvider | null>;
  reconnect(route: CloudRoute): Promise<boolean>;
  pair(route: CloudRoute, credential: string): Promise<void>;
  forget(machineId: string): Promise<void>;
  openExternal(url: string): Promise<void>;
}

const spentPairings = new Set<string>();

async function wakeCloudMachine(
  provider: CloudMachineProvider,
  id: string,
  signal: AbortSignal,
): Promise<CloudMachine> {
  let requested = false;
  for (;;) {
    signal.throwIfAborted();
    const machine = await provider.status(id, signal);
    signal.throwIfAborted();
    if (machine.state === "expired") throw new CloudMachineExpired();
    if (machine.state === "running") return machine;
    if (machine.state === "error") throw new Error("Machine unavailable");
    if (!requested && (machine.state === "stopped" || machine.state === "paused")) {
      const wake = machine.state === "paused" ? provider.resume : provider.start;
      if (!wake) throw new Error("Resume unavailable");
      await wake.call(provider, id, signal);
      requested = true;
    } else {
      await Effect.runPromise(Effect.sleep("1 second"), { signal });
    }
  }
}

function readEnvironmentId(stdout: string): string {
  const descriptor: unknown = JSON.parse(stdout);
  if (
    !descriptor ||
    typeof descriptor !== "object" ||
    !("environmentId" in descriptor) ||
    typeof descriptor.environmentId !== "string" ||
    !descriptor.environmentId
  ) {
    throw new Error("Invalid environment");
  }
  return descriptor.environmentId;
}

function readPairing(stdout: string): { id: string; credential: string } {
  const issued: unknown = JSON.parse(stdout);
  if (
    !issued ||
    typeof issued !== "object" ||
    !("id" in issued) ||
    typeof issued.id !== "string" ||
    !issued.id ||
    !("credential" in issued) ||
    typeof issued.credential !== "string" ||
    !issued.credential ||
    spentPairings.has(issued.id)
  ) {
    throw new Error("Invalid or spent pairing");
  }
  return { id: issued.id, credential: issued.credential };
}

async function connect(
  provider: CloudMachineProvider,
  id: string,
  platform: CloudPlatform,
  signal: AbortSignal,
  phase: (value: CloudPhase) => void,
): Promise<string> {
  phase("starting");
  await wakeCloudMachine(provider, id, signal);
  phase("connecting");
  await provider.syncCredentials?.(id, signal);
  const environmentId = readEnvironmentId(await provider.exec(id, SERVE_SCRIPT, signal));
  signal.throwIfAborted();
  const host = await provider.getConnection(id, SERVER_PORT, signal);
  const route = { provider: provider.id, machineId: id, host, environmentId };
  signal.throwIfAborted();
  if (await platform.reconnect(route)) return environmentId;
  phase("pairing");
  const issued = readPairing(await provider.exec(id, "t3 auth pairing create --json", signal));
  signal.throwIfAborted();
  spentPairings.add(issued.id);
  await platform.pair(route, issued.credential);
  return environmentId;
}

function checkPort(port: number) {
  if (!Number.isInteger(port) || port < 3000 || port > 9999 || port === SERVER_PORT) {
    throw new Error("Invalid port");
  }
}

export function createCloudMachines(platform: CloudPlatform) {
  let snapshot: CloudSnapshot = {
    configured: false,
    checked: false,
    machines: [],
    inlineBuild: false,
    phase: "idle",
    expiredIds: [],
  };
  const listeners = new Set<() => void>();
  const publish = (change: Partial<CloudSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const notify of listeners) notify();
  };
  let active: AbortController | undefined;
  const run = async (
    initial: CloudPhase,
    task: (
      provider: CloudMachineProvider,
      signal: AbortSignal,
      phase: (value: CloudPhase) => void,
    ) => Promise<void>,
    timeoutMs = 180_000,
  ) => {
    if (active) return;
    const controller = new AbortController();
    active = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    const phase = (value: CloudPhase) => {
      signal.throwIfAborted();
      publish({ phase: value });
    };
    let failed = false;
    try {
      phase(initial);
      const provider = await platform.provider();
      signal.throwIfAborted();
      if (provider === null) {
        publish({ configured: false, checked: true, machines: [] });
        throw new CloudAccountRequired();
      }
      publish({ configured: true, checked: true });
      await task(provider, signal, phase);
    } catch (error) {
      if (isCloudAccountRequired(error)) throw error;
      failed = !controller.signal.aborted;
      if (failed && isCloudMachineExpired(error)) {
        throw error;
      }
    } finally {
      active = undefined;
      publish({ phase: failed ? "failed" : "idle" });
    }
  };
  const reload = async (provider: CloudMachineProvider, signal: AbortSignal) => {
    const machines = await provider.list(signal);
    signal.throwIfAborted();
    publish({
      machines,
      expiredIds: machines
        .filter((machine) => machine.state === "expired")
        .map((machine) => machine.id),
    });
  };
  const open = async (id: string) => {
    let environmentId: string | undefined;
    await run("starting", async (provider, signal, phase) => {
      environmentId = await connect(provider, id, platform, signal, phase);
      if (snapshot.machines.length) await reload(provider, signal);
    });
    return environmentId;
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    cancel: () => active?.abort(),
    refresh: () => run("loading", reload).catch(() => undefined),
    open,
    async findForThread(threadId: string) {
      let found: CloudMachine | null | undefined;
      await run("loading", async (provider, signal) => {
        await reload(provider, signal);
        found = snapshot.machines.find((machine) => machine.threadId === threadId) ?? null;
      });
      return found;
    },
    async create(input: {
      readonly name: string;
      readonly autoStopInterval: number;
      readonly threadId?: string;
      readonly project?: string;
    }) {
      let environmentId: string | undefined;
      await run(
        "creating",
        async (provider, signal, phase) => {
          publish({ inlineBuild: false });
          const machine = await provider.create(
            {
              ...input,
              onPreparingImage: () => phase("preparing"),
              onInlineBuild: () => publish({ inlineBuild: true }),
            },
            signal,
          );
          publish({
            machines: [...snapshot.machines.filter((item) => item.id !== machine.id), machine],
          });
          try {
            environmentId = await connect(provider, machine.id, platform, signal, phase);
          } catch (error) {
            await provider.stop(machine.id, AbortSignal.timeout(30_000)).catch(() => undefined);
            throw error;
          }
          await reload(provider, signal);
        },
        1_800_000,
      );
      return environmentId;
    },
    stop: (id: string) =>
      run("stopping", async (provider, signal) => {
        await provider.stop(id, signal);
        await reload(provider, signal);
      }).catch(() => undefined),
    destroy: (id: string) =>
      run("destroying", async (provider, signal) => {
        await provider.destroy(id, signal);
        await platform.forget(id);
        await reload(provider, signal);
      }).catch(() => undefined),
    preview: (id: string, port: number) =>
      run("preview", async (provider, signal) => {
        checkPort(port);
        await wakeCloudMachine(provider, id, signal);
        if (!provider.expose) throw new Error("Port exposure unavailable");
        const url = await provider.expose(id, port, signal);
        signal.throwIfAborted();
        await platform.openExternal(url);
      }).catch(() => undefined),
    async extend(id: string) {
      try {
        const provider = await platform.provider();
        await provider?.extend?.(id, AbortSignal.timeout(20_000));
      } catch (error) {
        if (isCloudMachineExpired(error)) {
          publish({ expiredIds: [...new Set([...snapshot.expiredIds, id])] });
        }
      }
    },
  };
}
