import type { ProvisionPhase, ProvisionSnapshot } from "@t3tools/client-runtime/cloud";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CircleAlertIcon, CloudIcon } from "lucide-react";
import { useState } from "react";

import { cloudThreads, useCloudThread } from "~/connection/cloudThreadProvision";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { useNowSecond } from "~/hooks/useNowSecond";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { draftRunTargetAtom } from "~/state/cloudThreads";
import { restoreComposerDraft } from "../chat/chatViewSend";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ClaudeSandboxSignIn } from "./ClaudeSandboxSignIn";
import { cloudProvisionPhaseLabels } from "./cloudLabels";

function formatElapsed(totalSeconds: number) {
  const seconds = Math.max(0, totalSeconds);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Where a thread's sandbox is, shown above the thread while it starts in the background. */
function CloudProvisionStatusView(props: {
  readonly status: ProvisionSnapshot<unknown>["status"];
  readonly inlineBuild: boolean;
  readonly waiting: number;
  readonly signInProvider: string | null;
  readonly claudeMachineId: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly elapsedSeconds: number;
  readonly cancelling: boolean;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onReplace: () => void;
  readonly onSwitchToLocal: () => void;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { status } = props;
  if (status.kind === "idle" && props.waiting === 0) return null;
  const working = status.kind === "working" || status.kind === "idle";
  const phase: ProvisionPhase = status.kind === "working" ? status.phase : "checking";
  const stopped =
    status.kind === "failed" ||
    status.kind === "cancelled" ||
    status.kind === "needs-account" ||
    status.kind === "expired";
  return (
    <div
      role="status"
      data-cloud-provision={status.kind}
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/40 px-3 py-1.5 text-xs"
    >
      {working ? (
        <Spinner size="sm" />
      ) : status.kind === "ready" ? (
        <CloudIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
      ) : (
        <CircleAlertIcon aria-hidden="true" className="size-3.5 text-warning-foreground" />
      )}
      <span className="min-w-0 flex-1 basis-48">
        {working ? (
          <>
            <span className="font-medium">{messages(cloudProvisionPhaseLabels[phase])}</span>
            <span className="ml-2 text-muted-foreground tabular-nums">
              {formatElapsed(props.elapsedSeconds)}
            </span>
          </>
        ) : status.kind === "ready" && props.signInProvider !== null ? (
          <span>
            <span className="font-medium">{gt`Sandbox ready.`}</span>{" "}
            <span className="text-muted-foreground">
              {gt`Sign in to ${{ provider: props.signInProvider }} on this sandbox to send your messages.`}
            </span>
          </span>
        ) : status.kind === "ready" ? (
          <span className="font-medium">
            <T>Sandbox ready. Sending your messages…</T>
          </span>
        ) : status.kind === "needs-account" ? (
          <span>
            <span className="font-medium">
              <T>Sign in to Vercel to start this sandbox.</T>
            </span>{" "}
            <span className="text-muted-foreground">
              <T>Your messages are saved and have not been sent.</T>
            </span>
          </span>
        ) : status.kind === "expired" ? (
          <span>
            <span className="font-medium">
              <T>This sandbox expired.</T>
            </span>{" "}
            <span className="text-muted-foreground">
              <T>
                Vercel cannot resume it. Start a new one to continue. Your messages have not been
                sent.
              </T>
            </span>
          </span>
        ) : status.kind === "failed" ? (
          <span>
            <span className="font-medium">
              <T>Could not start the cloud sandbox.</T>
            </span>{" "}
            <span className="text-muted-foreground">
              <T>Your messages are saved and have not been sent.</T>
            </span>
          </span>
        ) : (
          <span>
            <span className="font-medium">
              <T>Sandbox cancelled.</T>
            </span>{" "}
            <span className="text-muted-foreground">
              <T>Your messages have not been sent.</T>
            </span>
          </span>
        )}
        {working && props.inlineBuild ? (
          <span className="mt-0.5 block text-muted-foreground">
            <T>First launch installs T3 and the agent CLIs. Later launches reuse that snapshot.</T>
          </span>
        ) : null}
      </span>
      <span className="flex items-center gap-1.5">
        {working ? (
          <Button size="xs" variant="ghost" disabled={props.cancelling} onClick={props.onCancel}>
            {props.cancelling ? gt`Cancelling…` : gt`Cancel`}
          </Button>
        ) : null}
        {status.kind === "ready" && props.claudeMachineId && props.environmentId ? (
          <ClaudeSandboxSignIn
            machineId={props.claudeMachineId}
            environmentId={props.environmentId}
          />
        ) : null}
        {status.kind === "needs-account" ? (
          <Button size="xs" variant="outline" onClick={props.onOpenSettings}>
            {gt`Open Settings`}
          </Button>
        ) : null}
        {status.kind === "failed" ||
        status.kind === "cancelled" ||
        status.kind === "needs-account" ? (
          <Button size="xs" variant="outline" onClick={props.onRetry}>
            {status.kind === "failed" ? gt`Retry` : gt`Start again`}
          </Button>
        ) : null}
        {status.kind === "expired" ? (
          <Button size="xs" variant="outline" onClick={props.onReplace}>
            {gt`Start a new one`}
          </Button>
        ) : null}
        {status.kind === "failed" ? (
          <Button size="xs" variant="ghost" disabled={props.cancelling} onClick={props.onCancel}>
            {gt`Cancel`}
          </Button>
        ) : null}
        {stopped ? (
          <Button size="xs" variant="ghost" onClick={props.onSwitchToLocal}>
            {gt`Switch to Local`}
          </Button>
        ) : null}
      </span>
    </div>
  );
}

function switchToLocal(queueKey: string, draftId: DraftId | null) {
  const unsent = cloudThreads.takeUnsent(queueKey);
  if (draftId === null) return;
  const store = useComposerDraftStore.getState();
  for (const message of unsent) {
    if (message.payload) {
      restoreComposerDraft(draftId, message.payload.snapshot);
      continue;
    }
    const current = store.getComposerDraft(draftId)?.prompt ?? "";
    store.setPrompt(draftId, current.trim() ? `${current}\n\n${message.prompt}` : message.prompt);
  }
  appAtomRegistry.set(draftRunTargetAtom(draftId), "local");
}

export function CloudProvisionStatus(props: {
  readonly queueKey: string | null;
  readonly draftId: DraftId | null;
  readonly signInProvider: string | null;
  readonly claudeMachineId: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly onOpenSettings: () => void;
}) {
  const { queueKey, draftId, signInProvider, claudeMachineId, environmentId, onOpenSettings } =
    props;
  const thread = useCloudThread(queueKey);
  const now = useNowSecond();
  const [cancelling, setCancelling] = useState(false);
  if (queueKey === null) return null;
  const startedAt = thread.status.kind === "working" ? thread.status.startedAt : now;
  return (
    <CloudProvisionStatusView
      status={thread.status}
      inlineBuild={thread.inlineBuild}
      waiting={thread.messages.length}
      signInProvider={signInProvider}
      claudeMachineId={claudeMachineId}
      environmentId={environmentId}
      elapsedSeconds={Math.floor((now - startedAt) / 1000)}
      cancelling={cancelling}
      onCancel={() => {
        setCancelling(true);
        void cloudThreads.cancel(queueKey).finally(() => setCancelling(false));
      }}
      onRetry={() => cloudThreads.retry(queueKey)}
      onReplace={() => cloudThreads.replace(queueKey)}
      onSwitchToLocal={() => switchToLocal(queueKey, draftId)}
      onOpenSettings={onOpenSettings}
    />
  );
}
