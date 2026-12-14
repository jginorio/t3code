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
import { CloudIcon, CloudOffIcon } from "lucide-react";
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
import { cloudDraftTags } from "../../connection/cloudThreads.logic";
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
  draftRunTargetAtom,
  readCloudIdleMinutes,
  useCloudAccountCheck,
  useCloudMachineId,
  useCloudMachinesAvailable,
  useCloudMachinesSnapshot,
} from "../../state/cloudThreads";
import { environmentPresentations } from "../../state/presentation";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { carryFanoutSelections } from "./useDraftEnvironmentRouting";

const PAIRED_ENVIRONMENT_TIMEOUT_MS = 60_000;
const EXTEND_INTERVAL_MS = 4 * 60 * 1000;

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
    cloudThreads.fail(queueKey);
  } finally {
    movingDrafts.delete(draftId);
  }
}

const WAKING_PHASES = new Set(["starting", "connecting", "pairing"]);

/**
 * A draft set to Cloud keeps what is sent in a queue and starts its sandbox in the background.
 * When the sandbox is paired the draft moves onto it and the queue is sent there.
 */
export function useCloudDraftProvisioning(input: {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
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
  const boundMachineId = useCloudMachineId(environmentId);
  const cloudSelected =
    available &&
    draftId !== null &&
    target === "cloud" &&
    boundMachineId === null &&
    !draftThread?.promotedTo;
  const snapshot = useCloudAccountCheck(cloudSelected || boundMachineId !== null);
  const machines = useCloudMachinesSnapshot();
  const accountMissing = (cloudSelected && snapshot.checked && !snapshot.configured) || false;
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { openScratchProject } = useScratchProject();
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );

  const queueKey = cloudQueueKeyFor(draftId, routeThreadKey);
  const thread = useCloudThread(queueKey);
  const openSettings = () => void navigate({ to: "/settings/connections" });

  const readyEnvironmentId = thread.status.kind === "ready" ? thread.status.environmentId : null;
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the draft onto the sandbox once it has paired, an external system
  useEffect(() => {
    if (readyEnvironmentId !== null && !movedToSandbox && !draftThread?.promotedTo) {
      void moveToSandbox(EnvironmentId.make(readyEnvironmentId));
    }
  }, [readyEnvironmentId, movedToSandbox, draftThread?.promotedTo, moveToSandbox]);
  const resumable = thread.restored && thread.status.kind === "idle";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resumes the sandbox a previous run of the app started, an external system
  useEffect(() => {
    if (resumable && queueKey !== null) cloudThreads.resume(queueKey);
  }, [resumable, queueKey]);
  const needsAccount = thread.status.kind === "needs-account";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- continues a queued send after the Vercel account is saved, an external system
  useEffect(() => {
    if (needsAccount && snapshot.configured && queueKey !== null) cloudThreads.retry(queueKey);
  }, [needsAccount, snapshot.configured, queueKey]);
  const expired =
    boundMachineId !== null &&
    machines.expiredIds.includes(boundMachineId) &&
    thread.status.kind === "ready";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the session ended and the snapshot is gone, an external system
  useEffect(() => {
    if (expired && queueKey !== null) cloudThreads.expire(queueKey);
  }, [expired, queueKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps a running session inside the plan's timeout, an external system
  useEffect(() => {
    if (boundMachineId === null) return;
    const timer = window.setInterval(() => {
      void cloudMachines.extend(boundMachineId);
    }, EXTEND_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [boundMachineId]);

  const queueAccepts = useStableCallback(
    () =>
      queueKey !== null &&
      ((cloudSelected && appAtomRegistry.get(draftRunTargetAtom(draftKey)) === "cloud") ||
        cloudThreads.getSnapshot(queueKey).messages.length > 0),
  );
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
            },
        entry,
        payload,
      );
      return true;
    },
  );

  const waking = boundMachineId !== null && WAKING_PHASES.has(snapshot.phase);
  const bannerItems: ComposerBannerStackItem[] = [];
  if (accountMissing || needsAccount) {
    bannerItems.push({
      id: "cloud-account-missing",
      variant: "warning",
      group: "environment",
      icon: <CloudOffIcon />,
      title: gt`Sign in to Vercel to use Cloud`,
      description: gt`Cloud threads run in a Vercel Sandbox. Add an access token, team, and project in Settings. Your message stays queued until then. Local threads are not affected.`,
      actions: (
        <Button size="xs" variant="ghost" onClick={openSettings}>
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
    sendBlockReason: null as string | null,
    bannerItems,
    queue: { key: queueKey, accepts: queueAccepts, enqueue: queueMessage },
    pendingMessages,
    openSettings,
  };
}

const DELIVERY_ATTEMPTS = 40;

/**
 * Sends what a thread queued while its sandbox started, once the thread is on that sandbox.
 * Messages stay queued until the agent provider on the sandbox is signed in.
 */
export function useCloudQueueDelivery(input: {
  readonly queueKey: string | null;
  readonly environmentId: EnvironmentId;
  readonly send: CloudQueueSender;
  readonly providerSignedOut: boolean;
}) {
  const { queueKey, environmentId, providerSignedOut } = input;
  const thread = useCloudThread(queueKey);
  const sandboxEnvironmentId = thread.status.kind === "ready" ? thread.status.environmentId : null;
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the queued messages through the paired thread, an external system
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
