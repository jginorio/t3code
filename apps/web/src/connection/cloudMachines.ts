import {
  cloudMachineRegistry,
  createCloudMachines,
  createDaytonaProvider,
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
    forward: bridge.forwardDaytonaPort,
    close: bridge.closeDaytonaForward,
    open: bridge.openExternal,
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
      let body: string;
      try {
        body = await bridge.request({
          method,
          url: String(url),
          ...(typeof init?.body === "string" ? { body: init.body } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const safe = /^Daytona request failed(?: \(HTTP [1-5]\d{2}\))?\.?$/.test(message)
          ? message
          : "Daytona request failed.";
        // IPC failures can carry the main-process error object. Keep only its safe text.
        // oxlint-disable-next-line eslint/preserve-caught-error -- rewritten to a fixed message
        throw new Error(safe);
      }
      init?.signal?.throwIfAborted();
      return new Response(body, { status: 200 });
    };
    return cloudMachineRegistry([createDaytonaProvider(request)]).get("daytona");
  },
  saveKey: (key) => desktop().write(key),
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
