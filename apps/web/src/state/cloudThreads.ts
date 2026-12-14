import { useAtomValue } from "@effect/atom-react";
import type { CloudOs } from "@t3tools/client-runtime/cloud";
import { AuthEnvironmentMaintainScope, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useEffect, useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import { cloudMachineFor, cloudMachineIdFor, cloudMachines } from "../connection/cloudMachines";
import {
  DEFAULT_CLOUD_IDLE_MINUTES,
  desktopSurfaceAvailable,
} from "../connection/cloudThreads.logic";
import { getLocalStorageItem, useLocalStorage } from "../hooks/useLocalStorage";
import { usePrimaryEnvironmentId } from "./environments";
import { useEnvironmentScope } from "./session";

export type DraftRunTarget = "local" | "cloud";

// Kept per draft so the choice survives ChatView remounting while the user moves around. It is
// only a choice until the first send, which binds the thread to the sandbox it starts.
export const draftRunTargetAtom = Atom.family((_draftId: string) =>
  Atom.make<DraftRunTarget>("local").pipe(Atom.keepAlive),
);

// The machine a cloud draft will start. Like the run target it is only a choice until the first
// send, after which the sandbox itself says what it runs.
export const draftCloudOsAtom = Atom.family((_draftId: string) =>
  Atom.make<CloudOs>("linux").pipe(Atom.keepAlive),
);

// Set while a draft is waiting on its sandbox, and kept if the draft could not move there, so a
// retry reuses the sandbox instead of paying for a second one.
export const draftCloudStateAtom = Atom.family((_draftId: string) =>
  Atom.make<{
    readonly provisioning: boolean;
    readonly environmentId: EnvironmentId | null;
  }>({ provisioning: false, environmentId: null }).pipe(Atom.keepAlive),
);

const IdleMinutes = Schema.Int;
const CLOUD_IDLE_MINUTES_KEY = "t3code:cloud-idle-minutes";

export function readCloudIdleMinutes() {
  try {
    const minutes = getLocalStorageItem(CLOUD_IDLE_MINUTES_KEY, IdleMinutes);
    return minutes !== null && minutes >= 1 ? minutes : DEFAULT_CLOUD_IDLE_MINUTES;
  } catch {
    return DEFAULT_CLOUD_IDLE_MINUTES;
  }
}

export function useCloudIdleMinutes() {
  return useLocalStorage(CLOUD_IDLE_MINUTES_KEY, DEFAULT_CLOUD_IDLE_MINUTES, IdleMinutes);
}

/** Cloud sandboxes are started from the desktop app by someone who can manage this device. */
export function useCloudMachinesAvailable() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canMaintain = useEnvironmentScope(primaryEnvironmentId, AuthEnvironmentMaintainScope);
  return canMaintain && window.desktopBridge?.cloudMachines === true;
}

export function useCloudMachinesSnapshot() {
  return useSyncExternalStore(cloudMachines.subscribe, cloudMachines.getSnapshot);
}

/** The Daytona machine an environment runs on; null when it is not a cloud sandbox. */
export function useCloudMachineId(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  return environmentId === null ? null : cloudMachineIdFor(catalog, environmentId);
}

/** The machine an environment runs on, with the provider it belongs to; null for any other. */
export function useCloudMachine(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  return environmentId === null ? null : cloudMachineFor(catalog, environmentId);
}

/** Whether the Desktop surface is offered for a thread running on this environment. */
export function useCloudDesktopAvailable(environmentId: EnvironmentId | null) {
  const bridgeAvailable = useCloudMachinesAvailable();
  const cloudMachine = useCloudMachine(environmentId);
  return desktopSurfaceAvailable({ bridgeAvailable, cloudMachine });
}

/** Asks Daytona once whether a key is saved, so the composer can say so before a send. */
export function useCloudKeyCheck(enabled: boolean) {
  const snapshot = useCloudMachinesSnapshot();
  const needsCheck = enabled && !snapshot.checked && snapshot.phase === "idle";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the desktop whether a Daytona key is saved, an external system
  useEffect(() => {
    if (needsCheck) void cloudMachines.refresh();
  }, [needsCheck]);
  return snapshot;
}

/** The operating system of the sandbox an environment runs on; null until Daytona has listed it. */
export function useCloudMachineOs(environmentId: EnvironmentId | null): CloudOs | null {
  const machineId = useCloudMachineId(environmentId);
  const snapshot = useCloudMachinesSnapshot();
  return snapshot.machines.find((machine) => machine.id === machineId)?.os ?? null;
}

/** Loads the Mac reservations once the key is known to work, for a view that needs them. */
export function useMacReservations(enabled: boolean) {
  const snapshot = useCloudMachinesSnapshot();
  const needsLoad =
    enabled && snapshot.configured && snapshot.reservations === null && snapshot.phase === "idle";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks Daytona which Macs are reserved, an external system
  useEffect(() => {
    if (needsLoad) void cloudMachines.refreshReservations();
  }, [needsLoad]);
  return snapshot;
}
