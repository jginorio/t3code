import * as Effect from "effect/Effect";
import type { CloudMachine, CloudMachineProvider } from "./provider.ts";

const SERVER_PORT = 3773;
const BOOTSTRAP = `set -eu
ready() { curl -fsS --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment 2>/dev/null; }
if ! ready; then
  # Any ssh git URL the image does not rewrite fails fast instead of hanging.
  GIT_SSH_COMMAND="ssh -o ConnectTimeout=5 -o BatchMode=yes" T3CODE_ENVIRONMENT_MACHINE_KIND=cloud nohup t3 serve --host 0.0.0.0 --port 3773 </dev/null >/dev/null 2>&1 &
  for i in $(seq 1 30); do
    sleep 1
    if ready; then exit 0; fi
  done
  exit 1
fi`;

type Phase =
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
  | "desktop"
  | "forward"
  | "failed";

interface Snapshot {
  readonly configured: boolean;
  // False until the first request reached Daytona, so "no key" is not shown before it is known.
  readonly checked: boolean;
  readonly machines: readonly CloudMachine[];
  readonly phase: Phase;
  readonly forwards: Readonly<Record<string, number>>;
}

export interface CloudRoute {
  readonly provider: string;
  readonly machineId: string;
  readonly environmentId: string;
  readonly host: string;
}

interface Platform {
  provider(): Promise<CloudMachineProvider | null>;
  saveKey(key: string | null): Promise<void>;
  reconnect(route: CloudRoute): Promise<boolean>;
  pair(route: CloudRoute, credential: string): Promise<void>;
  forget(machineId: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  forward(input: { machineId: string; token: string; port: number }): Promise<number>;
  closeForward(machineId: string): Promise<void>;
}

async function wakeCloudMachine(provider: CloudMachineProvider, id: string, signal: AbortSignal) {
  let requested = false;
  for (;;) {
    signal.throwIfAborted();
    const { state } = await provider.status(id, signal);
    signal.throwIfAborted();
    if (state === "running") return;
    if (state === "error") throw new Error("Machine unavailable");
    if (!requested && (state === "stopped" || state === "paused")) {
      const wake = state === "paused" ? provider.resume : provider.start;
      if (!wake) throw new Error("Resume unavailable");
      await wake.call(provider, id, signal);
      requested = true;
    } else {
      await Effect.runPromise(Effect.sleep("1 second"), { signal });
    }
  }
}

// The CLI's issuance ID, never the credential, survives remounts and failed redemptions.
const spent = new Set<string>();

async function connect(
  provider: CloudMachineProvider,
  id: string,
  platform: Platform,
  signal: AbortSignal,
  phase: (value: Phase) => void,
): Promise<string> {
  phase("starting");
  await wakeCloudMachine(provider, id, signal);
  phase("connecting");
  const descriptor: unknown = JSON.parse(await provider.exec(id, BOOTSTRAP, signal));
  if (
    !descriptor ||
    typeof descriptor !== "object" ||
    !("environmentId" in descriptor) ||
    typeof descriptor.environmentId !== "string" ||
    !descriptor.environmentId
  ) {
    throw new Error("Invalid environment");
  }
  signal.throwIfAborted();
  const host = await provider.getConnection(id, SERVER_PORT, signal);
  const route = {
    provider: provider.id,
    machineId: id,
    host,
    environmentId: descriptor.environmentId,
  };
  signal.throwIfAborted();
  if (await platform.reconnect(route)) return route.environmentId;
  phase("pairing");
  const issued: unknown = JSON.parse(
    await provider.exec(id, "t3 auth pairing create --json", signal),
  );
  signal.throwIfAborted();
  if (
    !issued ||
    typeof issued !== "object" ||
    !("id" in issued) ||
    typeof issued.id !== "string" ||
    !issued.id ||
    !("credential" in issued) ||
    typeof issued.credential !== "string" ||
    !issued.credential ||
    spent.has(issued.id)
  ) {
    throw new Error("Invalid or spent pairing");
  }
  spent.add(issued.id);
  await platform.pair(route, issued.credential);
  return route.environmentId;
}

function checkPort(port: number) {
  if (!Number.isInteger(port) || port < 3000 || port > 9999) throw new Error("Invalid port");
}

export function createCloudMachines(platform: Platform) {
  let snapshot: Snapshot = {
    configured: false,
    checked: false,
    machines: [],
    phase: "idle",
    forwards: {},
  };
  const listeners = new Set<() => void>();
  const publish = (change: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const notify of listeners) notify();
  };
  let active: AbortController | undefined;
  const run = async (
    initial: Phase,
    task: (
      provider: CloudMachineProvider,
      signal: AbortSignal,
      phase: (value: Phase) => void,
    ) => Promise<void>,
    key?: string | null,
    timeoutMs = 180_000,
  ) => {
    if (active) return;
    const controller = new AbortController();
    active = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    const phase = (value: Phase) => {
      signal.throwIfAborted();
      publish({ phase: value });
    };
    let failed = false;
    try {
      phase(initial);
      if (key !== undefined) {
        await Promise.all(Object.keys(snapshot.forwards).map(closeTunnel));
        await platform.saveKey(key);
        publish({ machines: [], configured: key !== null });
      }
      const provider = await platform.provider();
      signal.throwIfAborted();
      if (provider === null) {
        publish({ configured: false, checked: true, machines: [] });
        return;
      }
      publish({ configured: true, checked: true });
      await task(provider, signal, phase);
    } catch {
      failed = !controller.signal.aborted;
    } finally {
      active = undefined;
      publish({ phase: failed ? "failed" : "idle" });
    }
  };
  const reload = async (provider: CloudMachineProvider, signal: AbortSignal) => {
    const machines = await provider.list(signal);
    signal.throwIfAborted();
    publish({ machines });
  };
  const closeTunnel = async (id: string) => {
    if (snapshot.forwards[id] === undefined) return;
    await platform.closeForward(id);
    const forwards = { ...snapshot.forwards };
    delete forwards[id];
    publish({ forwards });
  };
  const open = (id: string) =>
    run("starting", async (provider, signal, phase) => {
      await connect(provider, id, platform, signal, phase);
      if (snapshot.machines.length) await reload(provider, signal);
    });
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    cancel: () => active?.abort(),
    refresh: () => run("loading", reload),
    saveKey: (key: string | null) => run("loading", reload, key),
    open,
    // The first machine may wait on an image build, which takes far longer than other operations.
    // Resolves to the new machine's environment once it is paired, or nothing if it was not.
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
          const machine = await provider.create(
            { ...input, onPreparingImage: () => phase("preparing") },
            signal,
          );
          publish({ machines: [...snapshot.machines, machine] });
          try {
            environmentId = await connect(provider, machine.id, platform, signal, phase);
          } catch (error) {
            // A failed or cancelled first connection must not leave paid compute running.
            await provider.stop(machine.id, AbortSignal.timeout(30_000));
            throw error;
          }
          await reload(provider, signal);
        },
        undefined,
        1_800_000,
      );
      return environmentId;
    },
    stop: (id: string) =>
      run("stopping", async (provider, signal) => {
        await closeTunnel(id);
        await provider.stop(id, signal);
        await reload(provider, signal);
      }),
    destroy: (id: string) =>
      run("destroying", async (provider, signal) => {
        await closeTunnel(id);
        await provider.destroy(id, signal);
        await platform.forget(id);
        await reload(provider, signal);
      }),
    desktop: (id: string) =>
      run("desktop", async (provider, signal) => {
        if (!provider.desktop) throw new Error("Desktop unavailable");
        await wakeCloudMachine(provider, id, signal);
        const url = await provider.desktop(id, signal);
        signal.throwIfAborted();
        await platform.openExternal(url);
      }),
    // A signed link to the machine's desktop for an embedded view, starting Computer Use. Only
    // something the user opened may call this; it resolves to nothing if it did not get a link.
    async desktopUrl(id: string) {
      let url: string | undefined;
      await run("desktop", async (provider, signal) => {
        if (!provider.desktop) throw new Error("Desktop unavailable");
        await wakeCloudMachine(provider, id, signal);
        url = await provider.desktop(id, signal);
      });
      return url;
    },
    // Best effort and outside the one-operation guard: it is cleanup, and must not fail a user's task.
    async stopDesktop(id: string) {
      try {
        const provider = await platform.provider();
        await provider?.stopDesktop?.(id, AbortSignal.timeout(30_000));
      } catch {}
    },
    preview: (id: string, port: number) =>
      run("preview", async (provider, signal) => {
        checkPort(port);
        await wakeCloudMachine(provider, id, signal);
        const url = await provider.getConnection(id, port, signal);
        signal.throwIfAborted();
        await platform.openExternal(url);
      }),
    forward: (machineId: string, port: number) =>
      run("forward", async (provider, signal) => {
        checkPort(port);
        if (!provider.sshAccess) throw new Error("SSH unavailable");
        await wakeCloudMachine(provider, machineId, signal);
        const token = await provider.sshAccess(machineId, signal);
        signal.throwIfAborted();
        const local = await platform.forward({ machineId, token, port });
        publish({ forwards: { ...snapshot.forwards, [machineId]: local } });
        if (signal.aborted) await closeTunnel(machineId);
      }),
    closeForward: (id: string) => run("forward", () => closeTunnel(id)),
  };
}
