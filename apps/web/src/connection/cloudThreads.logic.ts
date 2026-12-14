import {
  cloudProviderSupportsDesktop,
  reservationHasRoom,
  type MacReservation,
} from "@t3tools/client-runtime/cloud";

export const DEFAULT_CLOUD_IDLE_MINUTES = 30;

// The server stops an idle sandbox, so a day is already far past anything useful.
const MAX_CLOUD_IDLE_MINUTES = 24 * 60;

/** A whole number of minutes the user can save as the default, or null when the text is not one. */
export function parseCloudIdleMinutes(text: string): number | null {
  if (!/^\d+$/u.test(text.trim())) return null;
  const minutes = Number(text);
  return Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= MAX_CLOUD_IDLE_MINUTES
    ? minutes
    : null;
}

/**
 * A sandbox name that is readable in Daytona and unique to its thread: the project, then the start
 * of the thread ID.
 */
export function cloudSandboxName(projectTitle: string | undefined, threadId: string): string {
  const project = (projectTitle ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 24)
    .replace(/-+$/u, "");
  const thread = threadId.replace(/[^a-zA-Z0-9]/gu, "").slice(0, 8) || "thread";
  return `${project || "thread"}-${thread}`;
}

/** What a draft tells Daytona about itself; a scratch project has no name worth recording. */
export function cloudDraftTags(input: {
  readonly threadId: string;
  readonly projectTitle: string | undefined;
  readonly projectIsScratch: boolean;
}) {
  const project = input.projectIsScratch ? undefined : input.projectTitle?.trim() || undefined;
  return {
    name: cloudSandboxName(project, input.threadId),
    threadId: input.threadId,
    ...(project ? { project } : {}),
  };
}

/** A dev-server port Daytona can sign a preview URL or an SSH tunnel for. */
export function parseCloudPort(text: string): number | null {
  if (!/^\d+$/u.test(text.trim())) return null;
  const port = Number(text);
  return port >= 3000 && port <= 9999 ? port : null;
}

/** A reserved Mac a new sandbox can run on right now, or null when none has room. */
export function usableMacReservation(
  reservations: readonly MacReservation[] | null,
  now: number,
): MacReservation | null {
  return reservations?.find((reservation) => reservationHasRoom(reservation, now)) ?? null;
}

/** Why a draft set to Cloud cannot send yet; null when it can, or when it runs locally. */
export function cloudSendBlock(input: {
  readonly cloudSelected: boolean;
  readonly provisioning: boolean;
  readonly keyChecked: boolean;
  readonly keyConfigured: boolean;
  /** A macOS draft also needs a reserved Mac; Linux needs nothing more than the key. */
  readonly mac?: {
    readonly reservationsLoaded: boolean;
    readonly accountSupported: boolean;
    readonly hasReservation: boolean;
  };
}): "provisioning" | "missing-key" | "checking" | "mac-unavailable" | "no-mac" | null {
  if (!input.cloudSelected) return null;
  if (input.provisioning) return "provisioning";
  if (!input.keyChecked) return "checking";
  if (!input.keyConfigured) return "missing-key";
  const { mac } = input;
  if (mac === undefined) return null;
  if (!mac.reservationsLoaded) return "checking";
  if (!mac.accountSupported) return "mac-unavailable";
  return mac.hasReservation ? null : "no-mac";
}

const MAC_ENDING_SOON_MS = 2 * 60 * 60 * 1000;

/**
 * Where a Mac reservation stands. When it ends the Mac is wiped with no grace, so anything under
 * two hours away is worth saying out loud.
 */
export function macReservationEnding(
  periodEnd: string | null,
  now: number,
): "ended" | "soon" | "later" | null {
  if (periodEnd === null) return null;
  const end = Date.parse(periodEnd);
  if (!Number.isFinite(end)) return null;
  if (end <= now) return "ended";
  return end - now < MAC_ENDING_SOON_MS ? "soon" : "later";
}

/** Whether a thread can show its machine's desktop: a cloud thread whose provider offers one. */
export function desktopSurfaceAvailable(input: {
  readonly bridgeAvailable: boolean;
  readonly cloudMachine: { readonly provider: string } | null;
  readonly capabilities?: Parameters<typeof cloudProviderSupportsDesktop>[1];
}): boolean {
  return (
    input.bridgeAvailable &&
    input.cloudMachine !== null &&
    cloudProviderSupportsDesktop(input.cloudMachine.provider, input.capabilities)
  );
}
