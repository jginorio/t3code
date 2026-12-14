import { createCloudThreadProvisioner, type QueuedMessage } from "@t3tools/client-runtime/cloud";
import { useSyncExternalStore } from "react";

import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import type { ComposerSendSnapshot } from "../components/ChatView.logic";
import type { ChatMessage } from "../types";
import { cloudMachines } from "./cloudMachines";

/** What a message sent before its sandbox was ready needs to be sent for real later. */
export interface CloudQueuePayload {
  readonly sendContext: ReturnType<ChatComposerHandle["getSendContext"]>;
  readonly snapshot: ComposerSendSnapshot;
  readonly message: ChatMessage;
}

const STORAGE_KEY = "t3code:cloud-thread-provision:v1";

export const cloudThreads = createCloudThreadProvisioner<CloudQueuePayload>({
  machines: {
    getSnapshot: cloudMachines.getSnapshot,
    subscribe: cloudMachines.subscribe,
    cancel: cloudMachines.cancel,
    findForThread: cloudMachines.findForThread,
    open: cloudMachines.open,
    create: cloudMachines.create,
    destroy: async (machineId) => {
      await cloudMachines.destroy(machineId);
    },
  },
  storage: {
    read() {
      try {
        return window.localStorage.getItem(STORAGE_KEY);
      } catch {
        return null;
      }
    },
    write(value) {
      try {
        if (value === null) window.localStorage.removeItem(STORAGE_KEY);
        else window.localStorage.setItem(STORAGE_KEY, value);
      } catch {}
    },
  },
  now: () => Date.now(),
  // Durations only: no thread, project, key or pairing detail goes in the log.
  onPhaseTiming: ({ phase, ms }) => console.info("[cloud-sandbox] phase", phase, `${ms}ms`),
});

/** The queue a thread's messages share, which a promoted thread keeps under its draft's key. */
const queueKeyByThreadKey = new Map<string, string>();

export function linkCloudQueue(threadKey: string, queueKey: string) {
  queueKeyByThreadKey.set(threadKey, queueKey);
}

export function cloudQueueKeyFor(draftId: string | null, threadKey: string) {
  return draftId ?? queueKeyByThreadKey.get(threadKey) ?? null;
}

/** Sends a thread's messages out of the queue; set by whichever chat view is showing the thread. */
export type CloudQueueSender = (
  message: QueuedMessage<CloudQueuePayload>,
  take: () => void,
) => Promise<boolean>;

const senders = new Map<string, CloudQueueSender>();

export function registerCloudQueueSender(queueKey: string, sender: CloudQueueSender) {
  senders.set(queueKey, sender);
  return () => {
    if (senders.get(queueKey) === sender) senders.delete(queueKey);
  };
}

/** Delivers what is queued through the view showing the thread, or leaves it queued if none is. */
export function drainCloudQueue(queueKey: string) {
  return cloudThreads.drain(
    queueKey,
    (message, take) => senders.get(queueKey)?.(message, take) ?? Promise.resolve(false),
  );
}

export function useCloudThread(queueKey: string | null) {
  return useSyncExternalStore(
    cloudThreads.subscribe,
    () => cloudThreads.getSnapshot(queueKey ?? ""),
    () => cloudThreads.getSnapshot(""),
  );
}
