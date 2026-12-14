import { useAtomValue } from "@effect/atom-react";
import { AuthEnvironmentMaintainScope, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useEffect, useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import { cloudMachineIdFor, cloudMachines } from "../connection/cloudMachines";
import { DEFAULT_CLOUD_IDLE_MINUTES } from "../connection/cloudThreads.logic";
import { getLocalStorageItem, useLocalStorage } from "../hooks/useLocalStorage";
import { usePrimaryEnvironmentId } from "./environments";
import { useEnvironmentScope } from "./session";

export type DraftRunTarget = "local" | "cloud";

// Kept per draft so the choice survives ChatView remounting. It is only a choice until the
// first send, which binds the thread to the sandbox it starts.
export const draftRunTargetAtom = Atom.family((_draftId: string) =>
  Atom.make<DraftRunTarget>("local").pipe(Atom.keepAlive),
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

export function useCloudMachineId(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  return environmentId === null ? null : cloudMachineIdFor(catalog, environmentId);
}

/** Asks once whether a Vercel account is saved, so the composer can say so before a send. */
export function useCloudAccountCheck(enabled: boolean) {
  const snapshot = useCloudMachinesSnapshot();
  const needsCheck = enabled && !snapshot.checked && snapshot.phase === "idle";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the desktop whether a Vercel account is saved, an external system
  useEffect(() => {
    if (needsCheck) void cloudMachines.refresh();
  }, [needsCheck]);
  return snapshot;
}
