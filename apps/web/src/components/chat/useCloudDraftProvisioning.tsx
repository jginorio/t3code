import { useNowMinute } from "~/hooks/useNowMinute";
import { useEffect } from "react";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg, useGT } from "gt-react";
import { CloudIcon, CloudOffIcon, ServerOffIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { flushSync } from "react-dom";

import { m } from "~/i18n/messages";
import type { QueuedMessage } from "@t3tools/client-runtime/cloud";
import type { ChatMessage } from "../../types";
import { cloudMachines } from "../../connection/cloudMachines";
import {
  cloudQueueKeyFor,
  cloudThreads,
  drainCloudQueue,
  registerCloudQueueSender,
  useCloudThread,
  type CloudQueuePayload,
  type CloudQueueSender,
} from "../../connection/cloudThreadProvision";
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
  draftRunTargetAtom,
  readCloudIdleMinutes,
  useCloudKeyCheck,
  useCloudMachineId,
  useCloudMachinesAvailable,
  useMacReservations,
} from "../../state/cloudThreads";
import { openReserveMacDialog } from "../../state/reserveMac";
import { environmentPresentations } from "../../state/presentation";
import { Button } from "../ui/button";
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

// Drafts being moved onto their sandbox, so a re-render never starts a second move.
const movingDrafts = new Set<string>();

async function moveDraftToSandbox(input: {
  readonly draftId: DraftId;
  readonly draftThread: DraftSessionState;
  readonly queueKey: string;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly activeProjectIsScratch: boolean;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly openScratchProject: ReturnType<typeof useScratchProject>["openScratchProject"];
  readonly setDraftThreadContext: ReturnType<
    typeof useComposerDraftStore.getState
  >["setDraftThreadContext"];
  readonly setLogicalProjectDraftThreadId: ReturnType<
    typeof useComposerDraftStore.getState
  >["setLogicalProjectDraftThreadId"];
}) {
  const {
    draftId,
    draftThread,
    queueKey,
    sandboxEnvironmentId,
    activeProjectIsScratch,
    projectGroupingSettings,
    openScratchProject,
    setDraftThreadContext,
    setLogicalProjectDraftThreadId,
  } = input;
  if (movingDrafts.has(draftId)) return;
  movingDrafts.add(draftId);
  const failureTitle = m(msg("Could not start the cloud sandbox"));
  try {
    await waitForEnvironmentConnected(
      sandboxEnvironmentId,
      AbortSignal.timeout(PAIRED_ENVIRONMENT_TIMEOUT_MS),
    );
    const project = await openScratchProject(sandboxEnvironmentId, failureTitle);
    if (!project) throw new Error("No project on the sandbox.");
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
    });
    seedDraftModelSelection(draftId, projectRef);
  } catch {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: m(msg("The sandbox did not connect in time. Try sending again.")),
      }),
    );
    // The sandbox stays; a retry finds it again by its thread and pairs it.
    cloudThreads.fail(queueKey);
  } finally {
    movingDrafts.delete(draftId);
  }
}

const WAKING_PHASES = new Set(["starting", "connecting", "pairing"]);

/**
 * A draft set to run in the cloud keeps what is sent in a queue and starts its own Daytona
 * sandbox in the background, so the thread is usable at once. When the sandbox is paired the draft
 * moves to its environment and the queue is sent there (see `useCloudQueueDelivery`).
 */
export function useCloudDraftProvisioning(input: {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  /** The environment the thread on screen runs on. */
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
}) {
  const {
    draftId,
    draftThread,
    activeProject,
    activeProjectIsScratch,
    environmentId,
    routeThreadKey,
  } = input;
  const gt = useGT();
  const navigate = useNavigate();
  const available = useCloudMachinesAvailable();
  const draftKey = draftId ?? "";
  const target = useAtomValue(draftRunTargetAtom(draftKey));
  const os = useAtomValue(draftCloudOsAtom(draftKey));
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

  const queueKey = cloudQueueKeyFor(draftId, routeThreadKey);
  const thread = useCloudThread(queueKey);
  const block = cloudSendBlock({
    cloudSelected,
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
    block === "missing-key"
      ? gt`Add your Daytona API key to use Cloud`
      : block === "checking"
        ? gt`Checking cloud setup`
        : block === "no-mac"
          ? gt`No Mac reserved`
          : block === "mac-unavailable"
            ? gt`macOS sandboxes are not available on this Daytona account`
            : null;

  const readyEnvironmentId = thread.status.kind === "ready" ? thread.status.environmentId : null;

  // Moves the draft onto the sandbox's environment, so the queued messages are sent there.
  const moveToSandbox = useStableCallback((sandboxEnvironmentId: EnvironmentId) => {
    if (draftId === null || draftThread === null || queueKey === null) return Promise.resolve();
    return moveDraftToSandbox({
      draftId,
      draftThread,
      queueKey,
      sandboxEnvironmentId,
      activeProjectIsScratch,
      projectGroupingSettings,
      openScratchProject,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
    });
  });
  const movedToSandbox =
    draftThread !== null && readyEnvironmentId !== null
      ? draftThread.environmentId === readyEnvironmentId
      : true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the draft onto the sandbox once Daytona has paired it, an external system
  useEffect(() => {
    if (readyEnvironmentId !== null && !movedToSandbox && !draftThread?.promotedTo) {
      void moveToSandbox(EnvironmentId.make(readyEnvironmentId));
    }
  }, [readyEnvironmentId, movedToSandbox, draftThread?.promotedTo, moveToSandbox]);
  // A restart leaves the queue and the sandbox; the thread picks them up when it is opened.
  const resumable = thread.restored && thread.status.kind === "idle";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resumes the sandbox a previous run of the app started, an external system
  useEffect(() => {
    if (resumable && queueKey !== null) cloudThreads.resume(queueKey);
  }, [resumable, queueKey]);

  /** Whether a send goes to the queue: a cloud draft, or a thread whose queue is not empty yet. */
  const queueAccepts = useStableCallback(
    () =>
      queueKey !== null &&
      ((cloudSelected && appAtomRegistry.get(draftRunTargetAtom(draftKey)) === "cloud") ||
        cloudThreads.getSnapshot(queueKey).messages.length > 0),
  );
  /** Queues a message and starts the sandbox if it is not on the way. Nothing is bought here. */
  const queueMessage = useStableCallback(
    (message: {
      readonly id: string;
      readonly prompt: string;
      readonly createdAt: string;
      readonly payload: CloudQueuePayload;
    }) => {
      if (queueKey === null) return false;
      const { payload, ...entry } = message;
      const known = cloudThreads.getSnapshot(queueKey).messages.length > 0;
      // A Mac is only ever started on a reservation that already exists; nothing here buys one.
      const wantsMac =
        draftId !== null && appAtomRegistry.get(draftCloudOsAtom(draftId)) === "macos";
      const macTarget = wantsMac
        ? usableMacReservation(cloudMachines.getSnapshot().reservations, Date.now())
        : null;
      if (wantsMac && macTarget === null && !known) return false;
      cloudThreads.enqueue(
        queueKey,
        known || draftThread === null
          ? null
          : {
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
            },
        entry,
        payload,
      );
      return true;
    },
  );

  const waking = boundMachineId !== null && WAKING_PHASES.has(snapshot.phase);
  const bannerItems: ComposerBannerStackItem[] = [];
  if (macSelected && block === "no-mac") {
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

  // What is waiting for the sandbox, shown in the thread as already sent.
  const pendingMessages = thread.messages.map(
    (queued): ChatMessage =>
      queued.payload?.message ?? {
        id: MessageId.make(queued.id),
        role: "user",
        text: queued.prompt,
        runId: null,
        createdAt: queued.createdAt,
        updatedAt: queued.createdAt,
        streaming: false,
      },
  );
  return {
    sendBlockReason,
    bannerItems,
    queue: { key: queueKey, accepts: queueAccepts, enqueue: queueMessage },
    pendingMessages,
  };
}

const DELIVERY_ATTEMPTS = 40;

/**
 * Sends what a thread queued while its sandbox started, once the thread is on that sandbox. The
 * queue itself decides what goes out and when; this view only lends it the means to send.
 */
export function useCloudQueueDelivery(input: {
  readonly queueKey: string | null;
  readonly environmentId: EnvironmentId;
  readonly send: CloudQueueSender;
  /** A fresh sandbox has no provider login, and a message sent before one fails. */
  readonly providerSignedOut: boolean;
}) {
  const { queueKey, environmentId, providerSignedOut } = input;
  const thread = useCloudThread(queueKey);
  const sandboxEnvironmentId = thread.status.kind === "ready" ? thread.status.environmentId : null;
  // The view shows the thread on its sandbox, which is where the messages have to be sent from.
  const attached = sandboxEnvironmentId !== null && environmentId === sandboxEnvironmentId;
  const waiting = thread.messages.length > 0;
  const send = useStableCallback((message: QueuedMessage<CloudQueuePayload>, take: () => void) =>
    attached ? input.send(message, take) : Promise.resolve(false),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this view as the one that sends the queue, an external store
  useEffect(
    () => (queueKey === null ? undefined : registerCloudQueueSender(queueKey, send)),
    [queueKey, send],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the queued messages through the Daytona-paired thread, an external system
  useEffect(() => {
    if (queueKey === null || !attached || !waiting || providerSignedOut) return;
    const controller = new AbortController();
    void (async () => {
      for (let attempt = 0; attempt < DELIVERY_ATTEMPTS && !controller.signal.aborted; attempt++) {
        if ((await drainCloudQueue(queueKey)) !== "blocked") return;
        await Effect.runPromise(Effect.sleep("1 second"), { signal: controller.signal }).catch(
          () => undefined,
        );
      }
    })();
    return () => controller.abort();
  }, [queueKey, attached, waiting, providerSignedOut]);
  return { waitingForSignIn: attached && waiting && providerSignedOut };
}
