import { useNowMinute } from "~/hooks/useNowMinute";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg, useGT, useMessages } from "gt-react";
import { CloudIcon, CloudOffIcon, ServerOffIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { flushSync } from "react-dom";

import { m } from "~/i18n/messages";
import { cloudMachines } from "../../connection/cloudMachines";
import {
  cloudDraftTags,
  cloudSendBlock,
  usableMacReservation,
} from "../../connection/cloudThreads.logic";
import {
  useComposerDraftStore,
  type DraftId,
  type DraftSessionState,
} from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  draftCloudOsAtom,
  draftCloudStateAtom,
  draftRunTargetAtom,
  readCloudIdleMinutes,
  useCloudKeyCheck,
  useCloudMachineId,
  useCloudMachinesAvailable,
  useMacReservations,
} from "../../state/cloudThreads";
import { openReserveMacDialog } from "../../state/reserveMac";
import { environmentPresentations } from "../../state/presentation";
import { cloudPhaseLabels } from "../cloud/cloudLabels";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { carryFanoutSelections } from "./useDraftEnvironmentRouting";

const PAIRED_ENVIRONMENT_TIMEOUT_MS = 60_000;

// Pairing saves the sandbox as an environment, which then connects in the background.
async function waitForEnvironmentConnected(environmentId: EnvironmentId, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const connection = appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .get(environmentId)?.connection;
    if (connection?.phase === "connected") return;
    await Effect.runPromise(Effect.sleep("250 millis"), { signal });
  }
}

const WAKING_PHASES = new Set(["starting", "connecting", "pairing"]);

/**
 * A draft set to run in the cloud starts its own Daytona sandbox on first send, then moves to the
 * environment the sandbox pairs as. `prepareSend` is the step the send waits on: null when the
 * draft runs where it is, otherwise a promise of whether the send can go ahead.
 */
export function useCloudDraftProvisioning(input: {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  /** The environment the thread on screen runs on. */
  readonly environmentId: EnvironmentId;
}) {
  const { draftId, draftThread, activeProject, activeProjectIsScratch, environmentId } = input;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const available = useCloudMachinesAvailable();
  const draftKey = draftId ?? "";
  const target = useAtomValue(draftRunTargetAtom(draftKey));
  const os = useAtomValue(draftCloudOsAtom(draftKey));
  const draftState = useAtomValue(draftCloudStateAtom(draftKey));
  const boundMachineId = useCloudMachineId(environmentId);
  const cloudSelected =
    available &&
    draftId !== null &&
    target === "cloud" &&
    boundMachineId === null &&
    !draftThread?.promotedTo;
  const snapshot = useCloudKeyCheck(cloudSelected);
  const keyMissing = cloudSelected && snapshot.checked && !snapshot.configured;
  const macSelected = cloudSelected && os === "macos";
  const macState = useMacReservations(macSelected);
  const nowMinute = useNowMinute();
  const macReservation = macSelected
    ? usableMacReservation(macState.reservations, Date.parse(`${nowMinute}Z`))
    : null;
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { openScratchProject } = useScratchProject();
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );

  const block = cloudSendBlock({
    cloudSelected,
    provisioning: draftState.provisioning,
    keyChecked: snapshot.checked,
    keyConfigured: snapshot.configured,
    ...(macSelected
      ? {
          mac: {
            reservationsLoaded: macState.reservations !== null,
            accountSupported: macState.macAvailable,
            hasReservation: macReservation !== null,
          },
        }
      : {}),
  });
  const sendBlockReason =
    block === "provisioning"
      ? gt`Creating cloud sandbox`
      : block === "missing-key"
        ? gt`Add your Daytona API key to use Cloud`
        : block === "checking"
          ? gt`Checking cloud setup`
          : block === "no-mac"
            ? gt`No Mac reserved`
            : block === "mac-unavailable"
              ? gt`macOS sandboxes are not available on this Daytona account`
              : null;

  const provision = async () => {
    if (draftId === null || draftThread === null) return false;
    const stateAtom = draftCloudStateAtom(draftId);
    const kept = appAtomRegistry.get(stateAtom);
    if (kept.provisioning) return false;
    const busy = cloudMachines.getSnapshot().phase;
    if (kept.environmentId === null && busy !== "idle" && busy !== "failed") {
      toastManager.add({
        type: "info",
        title: m(msg("Another cloud task is running")),
        description: m(msg("Try again once it finishes.")),
      });
      return false;
    }
    // A Mac is only ever started on a reservation that already exists; nothing here buys one.
    const wantsMac = appAtomRegistry.get(draftCloudOsAtom(draftId)) === "macos";
    const macTarget = wantsMac
      ? usableMacReservation(cloudMachines.getSnapshot().reservations, Date.now())
      : null;
    if (wantsMac && macTarget === null && kept.environmentId === null) return false;
    appAtomRegistry.set(stateAtom, { provisioning: true, environmentId: kept.environmentId });
    const failureTitle = m(msg("Could not start the cloud sandbox"));
    const attempt = async () => {
      let sandboxEnvironmentId = kept.environmentId;
      try {
        if (sandboxEnvironmentId === null) {
          const created = await cloudMachines.create({
            ...cloudDraftTags({
              threadId: draftThread.threadId,
              projectTitle: activeProject?.title,
              projectIsScratch: activeProjectIsScratch,
            }),
            autoStopInterval: readCloudIdleMinutes(),
            ...(macTarget
              ? {
                  os: "macos" as const,
                  reservation: { id: macTarget.id, region: macTarget.region },
                }
              : {}),
          });
          if (created === undefined) {
            // A cancel is the user's own choice; only a failure needs saying.
            if (cloudMachines.getSnapshot().phase === "failed") {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: failureTitle,
                  description: m(msg("Daytona request failed. Check your API key and try again.")),
                }),
              );
            }
            return false;
          }
          sandboxEnvironmentId = EnvironmentId.make(created);
          appAtomRegistry.set(stateAtom, {
            provisioning: true,
            environmentId: sandboxEnvironmentId,
          });
        }
        await waitForEnvironmentConnected(
          sandboxEnvironmentId,
          AbortSignal.timeout(PAIRED_ENVIRONMENT_TIMEOUT_MS),
        );
        const project = await openScratchProject(sandboxEnvironmentId, failureTitle);
        if (!project) return false;
        const projectRef = scopeProjectRef(project.environmentId, project.id);
        const context = {
          environmentSelection: "manual" as const,
          loadBalancedEnvironmentId: null,
          envMode: "local" as const,
          branch: null,
          worktreePath: null,
          startFromOrigin: false,
        };
        carryFanoutSelections(draftThread, sandboxEnvironmentId);
        // The send that follows reads the sandbox's environment and project from the next render.
        flushSync(() => {
          if (activeProjectIsScratch) {
            setLogicalProjectDraftThreadId(
              deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings),
              projectRef,
              draftId,
              context,
            );
          } else {
            setDraftThreadContext(draftId, { projectRef, ...context });
          }
          appAtomRegistry.set(draftRunTargetAtom(draftId), "local");
          appAtomRegistry.set(stateAtom, { provisioning: false, environmentId: null });
        });
        seedDraftModelSelection(draftId, projectRef);
        return true;
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: failureTitle,
            description: m(msg("The sandbox did not connect in time. Try sending again.")),
          }),
        );
        return false;
      }
    };
    const sent = await attempt();
    const latest = appAtomRegistry.get(stateAtom);
    if (latest.provisioning) appAtomRegistry.set(stateAtom, { ...latest, provisioning: false });
    return sent;
  };
  // The target is read live: once the draft has moved, a send must not start a second sandbox.
  const prepareSend = useStableCallback(() =>
    cloudSelected && appAtomRegistry.get(draftRunTargetAtom(draftKey)) === "cloud"
      ? provision()
      : null,
  );

  const waking =
    boundMachineId !== null && !draftState.provisioning && WAKING_PHASES.has(snapshot.phase);
  const bannerItems: ComposerBannerStackItem[] = [];
  if (draftState.provisioning && snapshot.phase !== "idle" && snapshot.phase !== "failed") {
    bannerItems.push({
      id: "cloud-provisioning",
      variant: "default",
      group: "environment",
      icon: <Spinner size="sm" />,
      title: messages(cloudPhaseLabels[snapshot.phase]),
      description: gt`Starting a Daytona sandbox for this thread.`,
      actions: (
        <Button size="xs" variant="ghost" onClick={() => cloudMachines.cancel()}>
          {gt`Cancel`}
        </Button>
      ),
    });
  } else if (macSelected && block === "no-mac") {
    bannerItems.push({
      id: "cloud-no-mac",
      variant: "warning",
      group: "environment",
      icon: <ServerOffIcon />,
      title: gt`No Mac reserved`,
      description: gt`Cloud threads on macOS run on a Mac you reserve from Daytona. Reserving is paid and lasts a fixed period. Linux sandboxes are not affected.`,
      actions: (
        <Button size="xs" variant="ghost" onClick={() => void openReserveMacDialog()}>
          {gt`Reserve a Mac…`}
        </Button>
      ),
    });
  } else if (keyMissing) {
    bannerItems.push({
      id: "cloud-key-missing",
      variant: "warning",
      group: "environment",
      icon: <CloudOffIcon />,
      title: gt`Add your Daytona API key to use Cloud`,
      description: gt`Cloud threads run in a sandbox on your Daytona account. Add the key in Settings → Environments. Local threads are not affected.`,
      actions: (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void navigate({ to: "/settings/connections" })}
        >
          {gt`Open Settings`}
        </Button>
      ),
    });
  } else if (waking) {
    bannerItems.push({
      id: "cloud-waking",
      variant: "default",
      group: "environment",
      icon: <CloudIcon />,
      title: gt`Waking cloud sandbox…`,
      description: gt`Send again once it is back online.`,
      actions: (
        <Button size="xs" variant="ghost" onClick={() => cloudMachines.cancel()}>
          {gt`Cancel`}
        </Button>
      ),
    });
  }

  return { sendBlockReason, prepareSend, bannerItems };
}
