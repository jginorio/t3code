import {
  cloudMachineRegistry,
  createCloudMachines,
  createDaytonaCloudProvider,
  createDesktopLeases,
  EMPTY_CLOUD_CREDENTIAL_STATUS,
  type CloudCredentialKind,
  type CloudCredentialStatus,
  type CloudProviderInjection,
} from "@t3tools/client-runtime/cloud";
import { connectionRoutes, type ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readEnvironmentScope } from "../state/session";
import { environmentCatalog } from "./catalog";
import { connectPairing, refreshCloudRoute } from "./onboarding";

function desktop() {
  const primary = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const bridge = window.desktopBridge;
  if (
    !primary ||
    !readEnvironmentScope(primary, AuthEnvironmentMaintainScope) ||
    !bridge?.cloudMachines ||
    !bridge.hasDaytonaApiKey ||
    !bridge.requestDaytona ||
    !bridge.writeDaytonaApiKey ||
    !bridge.forwardDaytonaPort ||
    !bridge.closeDaytonaForward
  ) {
    throw new Error("Cloud machines unavailable");
  }
  return {
    configured: bridge.hasDaytonaApiKey,
    request: bridge.requestDaytona,
    write: bridge.writeDaytonaApiKey,
    credentialStatus: bridge.cloudProviderCredentialStatus,
    credentialInjection: bridge.cloudProviderCredentialInjection,
    writeCredential: bridge.writeCloudProviderCredential,
    forward: bridge.forwardDaytonaPort,
    close: bridge.closeDaytonaForward,
    open: bridge.openExternal,
  };
}

/** True when this desktop build can store provider credentials for cloud sandboxes. */
export function cloudProviderCredentialsAvailable() {
  try {
    const bridge = desktop();
    return Boolean(bridge.credentialStatus && bridge.writeCredential);
  } catch {
    return false;
  }
}

export async function readCloudProviderCredentialStatus(): Promise<CloudCredentialStatus> {
  const bridge = desktop();
  if (!bridge.credentialStatus) return EMPTY_CLOUD_CREDENTIAL_STATUS;
  return bridge.credentialStatus();
}

export async function writeCloudProviderCredential(
  kind: CloudCredentialKind,
  value: string | null,
) {
  const bridge = desktop();
  if (!bridge.writeCredential) throw new Error("Cloud provider credentials unavailable");
  await bridge.writeCredential(kind, value);
}

async function readCloudProviderInjection(): Promise<CloudProviderInjection> {
  const bridge = desktop();
  if (!bridge.credentialInjection) return { env: {}, codexAuthJson: null };
  const injection = await bridge.credentialInjection();
  return {
    env: injection.env,
    codexAuthJson: injection.codexAuthJson,
  };
}

function cloudProfile(entry: ConnectionCatalogEntry) {
  for (const route of connectionRoutes(entry)) {
    const profile = Option.getOrNull(route.profile);
    if (
      profile?._tag === "BearerConnectionProfile" &&
      profile.cloudMachine?.provider === "daytona"
    ) {
      return profile;
    }
  }
  return null;
}

/** The cloud machine a connected environment runs on, or null for any other environment. */
export function cloudMachineFor(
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

export const cloudMachines = createCloudMachines({
  async provider() {
    const bridge = desktop();
    if (!(await bridge.configured())) return null;
    const request: typeof fetch = async (url, init) => {
      const method = init?.method;
      if (method !== "GET" && method !== "POST" && method !== "DELETE") {
        throw new Error("Daytona request failed.");
      }
      init?.signal?.throwIfAborted();
      const headers = new Headers(init?.headers);
      const idempotencyKey = headers.get("Idempotency-Key");
      const contentType = headers.get("Content-Type");
      let result: Awaited<ReturnType<typeof bridge.request>>;
      try {
        result = await bridge.request({
          method,
          url: String(url),
          ...(typeof init?.body === "string" ? { body: init.body } : {}),
          ...(contentType === "application/json" || contentType === "application/octet-stream"
            ? { contentType }
            : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
      } catch {
        // The rejection text can echo the request, so it never reaches the provider.
        throw new Error("Daytona request failed.");
      }
      init?.signal?.throwIfAborted();
      if (result.status < 200 || result.status > 599) throw new Error("Daytona request failed.");
      return new Response(result.body === "" ? null : result.body, { status: result.status });
    };
    return cloudMachineRegistry([createDaytonaCloudProvider(request)]).get("daytona");
  },
  saveKey: (key) => desktop().write(key),
  providerCredentials: () =>
    readCloudProviderInjection().catch(() => ({ env: {}, codexAuthJson: null })),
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
          {
            environmentId: saved.profile.environmentId,
            enabled: true,
          },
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
    if (saved)
      check(
        await runAtomCommand(
          appAtomRegistry,
          environmentCatalog.removeRoute,
          {
            environmentId: saved.profile.environmentId,
            routeId: saved.profile.connectionId,
          },
          quiet,
        ),
      );
  },
  async openExternal(url) {
    if (!(await desktop().open(url))) throw new Error("Could not open preview");
  },
  forward: (input) => desktop().forward(input),
  closeForward: (id) => desktop().close(id),
});

// Computer Use keeps running only while a Desktop surface is open, and for a short grace after.
export const desktopLeases = createDesktopLeases({
  stop: (machineId) => cloudMachines.stopDesktop(machineId),
});

// Only user intent wakes paid compute. In particular, never call this from the retry supervisor.
export function wakeCloudEnvironment(environmentId: EnvironmentId, enable = false) {
  if (!window.desktopBridge?.cloudMachines) return false;
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (!entry || (!entry.enabled && !enable)) return false;
  const machine = cloudProfile(entry)?.cloudMachine;
  if (!machine) return false;
  void cloudMachines.open(machine.machineId);
  return true;
}
