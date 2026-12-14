import {
  CloudAccountRequired,
  CloudMachineExpired,
  createCloudMachines,
  isClaudeAuthUrl,
  type CloudMachine,
  type CloudMachineProvider,
} from "@t3tools/client-runtime/cloud";
import { connectionRoutes, type ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  EnvironmentId,
  type CloudAccountStatus,
  type CloudCredentialPatch,
  type DesktopCloudCommand,
} from "@t3tools/contracts";
import * as Option from "effect/Option";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readEnvironmentScope } from "../state/session";
import { environmentCatalog } from "./catalog";
import { connectPairing, refreshCloudRoute } from "./onboarding";

const EMPTY_STATUS: CloudAccountStatus = {
  configured: false,
  secrets: {
    anthropicApiKey: false,
    openaiApiKey: false,
    codexAuthJson: false,
    cursorApiKey: false,
  },
};

function bridge() {
  const primary = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const desktop = window.desktopBridge;
  if (
    !primary ||
    !readEnvironmentScope(primary, AuthEnvironmentMaintainScope) ||
    !desktop?.cloudMachines ||
    !desktop.cloudAccountStatus ||
    !desktop.cloudCommand ||
    !desktop.cloudSaveCredentials
  ) {
    throw new Error("Cloud machines unavailable");
  }
  return desktop;
}

function asError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/account required/i.test(message)) return new CloudAccountRequired();
  if (/expired/i.test(message)) return new CloudMachineExpired();
  return new Error("Cloud request failed");
}

async function command(input: DesktopCloudCommand, signal?: AbortSignal): Promise<unknown> {
  const desktop = bridge();
  signal?.throwIfAborted();
  const abort = () => {
    // Extending a session must not cancel a sandbox that is still being created.
    if (input.op !== "extend") void desktop.cloudAbort?.();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await desktop.cloudCommand!(input);
  } catch (error) {
    throw asError(error);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function machine(value: unknown): CloudMachine {
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !("state" in value) ||
    typeof value.state !== "string"
  ) {
    throw new Error("Cloud request failed");
  }
  return {
    id: value.id,
    name: value.name,
    state: value.state as CloudMachine["state"],
    ...("threadId" in value && typeof value.threadId === "string"
      ? { threadId: value.threadId }
      : {}),
    ...("project" in value && typeof value.project === "string" ? { project: value.project } : {}),
  };
}

function ipcProvider(): CloudMachineProvider {
  const desktop = bridge();
  return {
    id: "vercel",
    async list(signal) {
      const value = await command({ op: "list" }, signal);
      if (!Array.isArray(value)) throw new Error("Cloud request failed");
      return value.map(machine);
    },
    async create(input, signal) {
      const stop = desktop.onCloudProgress?.((phase) => {
        if (phase === "preparing") input.onPreparingImage?.();
        if (phase === "inline") input.onInlineBuild?.();
      });
      try {
        return machine(
          await command(
            {
              op: "create",
              name: input.name,
              autoStopInterval: input.autoStopInterval,
              ...(input.threadId ? { threadId: input.threadId } : {}),
              ...(input.project ? { project: input.project } : {}),
            },
            signal,
          ),
        );
      } finally {
        stop?.();
      }
    },
    async status(id, signal) {
      return machine(await command({ op: "status", id }, signal));
    },
    start: (id, signal) => command({ op: "start", id }, signal).then(() => undefined),
    stop: (id, signal) => command({ op: "stop", id }, signal).then(() => undefined),
    destroy: (id, signal) => command({ op: "destroy", id }, signal).then(() => undefined),
    exec: async (id, text, signal) => {
      const value = await command({ op: "exec", id, command: text }, signal);
      if (typeof value !== "string") throw new Error("Cloud request failed");
      return value;
    },
    getConnection: async (id, port, signal) => {
      const value = await command({ op: "connection", id, port }, signal);
      if (typeof value !== "string") throw new Error("Cloud request failed");
      return value;
    },
    expose: async (id, port, signal) => {
      const value = await command({ op: "expose", id, port }, signal);
      if (typeof value !== "string") throw new Error("Cloud request failed");
      return value;
    },
    extend: (id, signal) => command({ op: "extend", id }, signal).then(() => undefined),
  };
}

/** Starts Claude's own login in the sandbox and returns the URL it printed. */
export async function startClaudeSandboxLogin(machineId: string): Promise<string> {
  const value = await command({ op: "claude-login-start", id: machineId });
  if (typeof value !== "string" || !isClaudeAuthUrl(value)) throw new Error("Cloud request failed");
  return value;
}

/** Forwards the one-time code to the login process. The code is not saved. */
export async function submitClaudeSandboxLogin(machineId: string, code: string): Promise<void> {
  await command({ op: "claude-login-submit", id: machineId, code });
}

function cloudProfile(entry: ConnectionCatalogEntry) {
  for (const route of connectionRoutes(entry)) {
    const profile = Option.getOrNull(route.profile);
    if (
      profile?._tag === "BearerConnectionProfile" &&
      profile.cloudMachine?.provider === "vercel"
    ) {
      return profile;
    }
  }
  return null;
}

/** The cloud machine a connected environment runs on, or null for any other environment. */
function cloudMachineFor(
  catalog: { readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry> },
  environmentId: EnvironmentId,
) {
  const entry = catalog.entries.get(environmentId);
  return (entry && cloudProfile(entry)?.cloudMachine) ?? null;
}

export function cloudMachineIdFor(
  catalog: { readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry> },
  environmentId: EnvironmentId,
) {
  return cloudMachineFor(catalog, environmentId)?.machineId ?? null;
}

function savedMachine(id: string) {
  for (const entry of appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.values()) {
    const profile = cloudProfile(entry);
    if (profile?.cloudMachine?.machineId === id) return { entry, profile };
  }
  return null;
}

const quiet = { reportFailure: false, reportDefect: false };

function check(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Success") throw new Error("Cloud connection failed");
}

export async function readCloudAccountStatus(): Promise<CloudAccountStatus> {
  try {
    return (await bridge().cloudAccountStatus?.()) ?? EMPTY_STATUS;
  } catch {
    return EMPTY_STATUS;
  }
}

export async function saveCloudCredentials(
  patch: CloudCredentialPatch,
): Promise<CloudAccountStatus> {
  const status = await bridge().cloudSaveCredentials?.(patch);
  if (!status) throw new Error("Cloud credentials could not be saved");
  return status;
}

export const cloudMachines = createCloudMachines({
  async provider() {
    if (!(await readCloudAccountStatus()).configured) return null;
    return ipcProvider();
  },
  async reconnect({ machineId, environmentId, host }) {
    const saved = savedMachine(machineId);
    if (!saved) return false;
    if (saved.profile.environmentId !== environmentId)
      throw new Error("Different cloud environment");
    check(
      await runAtomCommand(
        appAtomRegistry,
        refreshCloudRoute,
        {
          environmentId: saved.profile.environmentId,
          connectionId: saved.profile.connectionId,
          httpBaseUrl: host,
        },
        quiet,
      ),
    );
    if (!saved.entry.enabled) {
      check(
        await runAtomCommand(
          appAtomRegistry,
          environmentCatalog.setEnabled,
          { environmentId: saved.profile.environmentId, enabled: true },
          quiet,
        ),
      );
    }
    return true;
  },
  async pair({ host, environmentId, provider, machineId }, pairingCode) {
    check(
      await runAtomCommand(
        appAtomRegistry,
        connectPairing,
        {
          host,
          pairingCode,
          expectedEnvironmentId: EnvironmentId.make(environmentId),
          cloudMachine: { provider, machineId },
        },
        quiet,
      ),
    );
  },
  async forget(id) {
    const saved = savedMachine(id);
    if (!saved) return;
    check(
      await runAtomCommand(
        appAtomRegistry,
        environmentCatalog.removeRoute,
        { environmentId: saved.profile.environmentId, routeId: saved.profile.connectionId },
        quiet,
      ),
    );
  },
  async openExternal(url) {
    if (!(await bridge().openExternal(url))) throw new Error("Could not open preview");
  },
});

/** Opens a cloud thread's sandbox when the user opens the thread. */
export function wakeCloudEnvironment(environmentId: EnvironmentId, enable = false) {
  if (!window.desktopBridge?.cloudMachines) return false;
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (!entry || (!entry.enabled && !enable)) return false;
  const machineId = cloudProfile(entry)?.cloudMachine?.machineId;
  if (!machineId) return false;
  void cloudMachines.open(machineId);
  return true;
}
