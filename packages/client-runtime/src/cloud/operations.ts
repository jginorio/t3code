import * as Effect from "effect/Effect";
import { injectCloudProviderCredentials, type CloudProviderInjection } from "./credentials.ts";
import { lacksScope } from "./daytonaHttp.ts";
import { MACOS_BOOTSTRAP } from "./macosBootstrap.ts";
import type {
  CloudMachine,
  CloudMachineProvider,
  CloudOs,
  MacQuote,
  MacReservation,
} from "./provider.ts";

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
  | "reserving"
  | "preview"
  | "desktop"
  | "forward"
  | "failed";

interface Snapshot {
  readonly configured: boolean;
  // False until the first request reached Daytona, so "no key" is not shown before it is known.
  readonly checked: boolean;
  readonly machines: readonly CloudMachine[];
  // Null until loaded. Reserved Macs are paid for, so they are only ever shown, not assumed.
  readonly reservations: readonly MacReservation[] | null;
  // False when the account cannot use macOS sandboxes, so the picker says so instead of failing.
  readonly macAvailable: boolean;
  // True once a machine had to build its own image because the key cannot cache one.
  readonly inlineBuild: boolean;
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
  // Provider logins to inject into a sandbox; empty when none are saved.
  providerCredentials(): Promise<CloudProviderInjection>;
  reconnect(route: CloudRoute): Promise<boolean>;
  pair(route: CloudRoute, credential: string): Promise<void>;
  forget(machineId: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  forward(input: {
    machineId: string;
    token: string;
    port: number;
    // The SSH gateway of a macOS machine, which is not the one Linux machines share.
    gateway?: { host: string; port: number };
    // The tunnel that carries the T3 server, kept apart from a user's dev-server forward.
    slot?: "server";
  }): Promise<number>;
  closeForward(machineId: string): Promise<void>;
}

async function applyProviderCredentials(
  provider: CloudMachineProvider,
  id: string,
  injection: CloudProviderInjection,
  signal: AbortSignal,
) {
  if (!provider.updateEnv || !provider.uploadFile || !provider.setFilePermissions) {
    return;
  }
  await injectCloudProviderCredentials(
    {
      updateEnv: provider.updateEnv.bind(provider),
      uploadFile: provider.uploadFile.bind(provider),
      setFilePermissions: provider.setFilePermissions.bind(provider),
      ...(provider.deleteFile ? { deleteFile: provider.deleteFile.bind(provider) } : {}),
      exec: provider.exec.bind(provider),
    },
    id,
    injection,
    signal,
  );
}

async function wakeCloudMachine(
  provider: CloudMachineProvider,
  id: string,
  signal: AbortSignal,
): Promise<CloudMachine> {
  let requested = false;
  for (;;) {
    signal.throwIfAborted();
    const machine = await provider.status(id, signal);
    const { state } = machine;
    signal.throwIfAborted();
    if (state === "running") return machine;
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

// The server on a Mac listens on its loopback, so it is reached through an SSH tunnel to a local
// port. A signed preview URL is tried first only when the provider says it works.
async function macServerHost(
  provider: CloudMachineProvider,
  id: string,
  platform: Platform,
  signal: AbortSignal,
) {
  if (provider.serverPreview) {
    try {
      return await provider.getConnection(id, SERVER_PORT, signal);
    } catch {
      signal.throwIfAborted();
    }
  }
  if (!provider.sshGateway) throw new Error("SSH unavailable");
  const { token, host, port } = await provider.sshGateway(id, signal);
  signal.throwIfAborted();
  const local = await platform.forward({
    machineId: id,
    token,
    port: SERVER_PORT,
    gateway: { host, port },
    slot: "server",
  });
  return `http://127.0.0.1:${local}`;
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
  const machine = await wakeCloudMachine(provider, id, signal);
  phase("connecting");
  const mac = machine.os === "macos";
  const descriptor: unknown = JSON.parse(
    await provider.exec(id, mac ? MACOS_BOOTSTRAP : BOOTSTRAP, signal),
  );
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
  const host = mac
    ? await macServerHost(provider, id, platform, signal)
    : await provider.getConnection(id, SERVER_PORT, signal);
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
    reservations: null,
    macAvailable: true,
    inlineBuild: false,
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
  // Resolves to the machine's environment once it is paired, or nothing if it was not.
  const open = async (id: string) => {
    let environmentId: string | undefined;
    await run("starting", async (provider, signal, phase) => {
      // Re-apply credentials on wake so a key saved after the sandbox was created still lands.
      await applyProviderCredentials(provider, id, await platform.providerCredentials(), signal);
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
    refresh: () => run("loading", reload),
    saveKey: (key: string | null) => run("loading", reload, key),
    open,
    // The machine started for a thread, found by the label it was created with. Null when there is
    // none, and nothing when Daytona could not be asked.
    async findForThread(threadId: string) {
      let found: CloudMachine | null | undefined;
      await run("loading", async (provider, signal) => {
        await reload(provider, signal);
        found = snapshot.machines.find((machine) => machine.threadId === threadId) ?? null;
      });
      return found;
    },
    // The first machine may wait on an image build, which takes far longer than other operations.
    // Resolves to the new machine's environment once it is paired, or nothing if it was not.
    async create(input: {
      readonly name: string;
      readonly autoStopInterval: number;
      readonly threadId?: string;
      readonly project?: string;
      readonly os?: CloudOs;
      readonly reservation?: { readonly id: string; readonly region: string };
    }) {
      let environmentId: string | undefined;
      await run(
        "creating",
        async (provider, signal, phase) => {
          publish({ inlineBuild: false });
          const credentials = await platform.providerCredentials();
          const machine = await provider.create(
            {
              ...input,
              ...(Object.keys(credentials.env).length > 0
                ? { env: credentials.env as Record<string, string> }
                : {}),
              onPreparingImage: () => phase("preparing"),
              onInlineBuild: () => publish({ inlineBuild: true }),
            },
            signal,
          );
          publish({ machines: [...snapshot.machines, machine] });
          try {
            await applyProviderCredentials(provider, machine.id, credentials, signal);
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
        // A VNC socket is only for the embedded viewer; no browser can open it as a link.
        if (new URL(url).protocol === "wss:") throw new Error("Desktop is embedded only");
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
        const machine = await wakeCloudMachine(provider, machineId, signal);
        const gateway =
          machine.os === "macos" && provider.sshGateway
            ? await provider.sshGateway(machineId, signal)
            : null;
        if (!gateway && !provider.sshAccess) throw new Error("SSH unavailable");
        const token = gateway?.token ?? (await provider.sshAccess?.(machineId, signal)) ?? "";
        signal.throwIfAborted();
        const local = await platform.forward({
          machineId,
          token,
          port,
          ...(gateway ? { gateway: { host: gateway.host, port: gateway.port } } : {}),
        });
        publish({ forwards: { ...snapshot.forwards, [machineId]: local } });
        if (signal.aborted) await closeTunnel(machineId);
      }),
    closeForward: (id: string) => run("forward", () => closeTunnel(id)),
    refreshReservations: () =>
      run("loading", async (provider, signal) => {
        if (!provider.macos) return publish({ reservations: [], macAvailable: false });
        try {
          const reservations = await provider.macos.reservations(signal);
          signal.throwIfAborted();
          publish({ reservations, macAvailable: true });
        } catch (error) {
          if (!lacksScope(error)) throw error;
          publish({ reservations: [], macAvailable: false });
        }
      }),
    // The price of a Mac as the catalog lists it. Reading it never buys anything.
    async quoteMac() {
      let quote: MacQuote | null | undefined;
      await run("loading", async (provider, signal) => {
        quote = (await provider.macos?.quote(signal)) ?? null;
      });
      return quote;
    },
    // The only call that spends money, and only the reserve dialog's confirm button makes it. It
    // resolves to the new reservation, or nothing if it was not made.
    async reserveMac(input: {
      readonly model: string;
      readonly region: string;
      readonly idempotencyKey: string;
    }) {
      let reserved: MacReservation | undefined;
      await run("reserving", async (provider, signal) => {
        if (!provider.macos) throw new Error("macOS unavailable");
        reserved = await provider.macos.reserve(input, signal);
        signal.throwIfAborted();
        const { id } = reserved;
        publish({
          reservations: [
            ...(snapshot.reservations ?? []).filter((item) => item.id !== id),
            reserved,
          ],
        });
      });
      return reserved;
    },
  };
}
