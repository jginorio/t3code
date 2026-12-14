import * as Effect from "effect/Effect";

// How long a signed preview link works, the headroom to replace it in, and how long to wait
// before asking again after a failed attempt.
export const DESKTOP_LINK_TTL_MS = 3_600_000;
const DESKTOP_REFRESH_MARGIN_MS = 300_000;
const DESKTOP_RETRY_MS = 30_000;
// Switching tabs or reopening a panel must not restart Computer Use, which is CPU-heavy.
export const DESKTOP_STOP_GRACE_MS = 60_000;

type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;
const sleepFor: Sleep = (ms, signal) => Effect.runPromise(Effect.sleep(ms), { signal });

/** How long to wait before replacing a link minted at `mintedAt`, so it never lapses in use. */
export function desktopRefreshDelayMs(
  mintedAt: number,
  now: number,
  ttlMs = DESKTOP_LINK_TTL_MS,
  marginMs = DESKTOP_REFRESH_MARGIN_MS,
) {
  return Math.max(0, mintedAt + ttlMs - marginMs - now);
}

/** The noVNC link with the control mode this view wants; view only is the safe default. */
export function withViewOnly(link: string, viewOnly: boolean) {
  const url = new URL(link);
  url.searchParams.set("view_only", String(viewOnly));
  return url.toString();
}

export type DesktopSessionStatus = "idle" | "starting" | "ready" | "error";

export interface DesktopSessionState {
  readonly status: DesktopSessionStatus;
  // The newest signed link. It is replaced quietly before it lapses; the view keeps the page it
  // loaded, since an open noVNC connection no longer needs the link.
  readonly url: string | null;
  // Counts the times the view must load the link afresh: the first start and each reconnect.
  readonly revision: number;
}

/** One embedded desktop: asks for a signed link, keeps it fresh, and reports where it stands. */
export function createDesktopSession(deps: {
  readonly mint: (signal: AbortSignal) => Promise<string | undefined>;
  readonly now?: () => number;
  readonly sleep?: Sleep;
  readonly ttlMs?: number;
  readonly marginMs?: number;
  readonly retryMs?: number;
}) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? sleepFor;
  const retryMs = deps.retryMs ?? DESKTOP_RETRY_MS;
  let state: DesktopSessionState = { status: "idle", url: null, revision: 0 };
  const listeners = new Set<() => void>();
  const publish = (next: Partial<DesktopSessionState>) => {
    state = { ...state, ...next };
    for (const notify of listeners) notify();
  };
  let active: AbortController | undefined;

  const attempt = async (signal: AbortSignal) => {
    try {
      const url = await deps.mint(signal);
      return signal.aborted ? undefined : url;
    } catch {
      return undefined;
    }
  };

  // Replaces the link a little before it lapses, then keeps doing so while the session lives.
  const keepFresh = async (mintedAt: number, signal: AbortSignal) => {
    let at = mintedAt;
    while (!signal.aborted) {
      const wait = desktopRefreshDelayMs(at, now(), deps.ttlMs, deps.marginMs);
      try {
        await sleep(wait > 0 ? wait : retryMs, signal);
      } catch {
        return;
      }
      const url = await attempt(signal);
      if (signal.aborted) return;
      // A failed attempt leaves the old link and tries again after the retry wait.
      if (url !== undefined) {
        at = now();
        publish({ url });
      }
    }
  };

  const begin = async (fresh: boolean) => {
    active?.abort();
    const controller = new AbortController();
    active = controller;
    publish({ status: "starting", ...(fresh ? { url: null } : {}) });
    const url = await attempt(controller.signal);
    if (controller.signal.aborted) return;
    if (url === undefined) {
      publish({ status: "error", url: null });
      return;
    }
    publish({ status: "ready", url, revision: state.revision + 1 });
    void keepFresh(now(), controller.signal);
  };

  return {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    /** Starts the desktop unless it is already starting or running. */
    start: () =>
      state.status === "starting" || state.status === "ready" ? undefined : begin(true),
    /** Always asks for a new link, because the old one may have lapsed or its session dropped. */
    reconnect: () => begin(true),
    /** Stops refreshing and forgets the link; the desktop itself keeps running. */
    stop() {
      active?.abort();
      active = undefined;
      publish({ status: "idle", url: null });
    },
  };
}

/**
 * Counts the open desktop views of each machine. Computer Use runs while any is open and is
 * stopped once the last has been closed for the grace period, so a quick reopen costs nothing.
 */
export function createDesktopLeases(deps: {
  readonly stop: (machineId: string) => Promise<void>;
  readonly graceMs?: number;
  readonly sleep?: Sleep;
}) {
  const graceMs = deps.graceMs ?? DESKTOP_STOP_GRACE_MS;
  const sleep = deps.sleep ?? sleepFor;
  const machines = new Map<string, { open: number; pending: AbortController | undefined }>();
  return {
    acquire(machineId: string) {
      const entry = machines.get(machineId) ?? { open: 0, pending: undefined };
      entry.pending?.abort();
      entry.pending = undefined;
      entry.open += 1;
      machines.set(machineId, entry);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        entry.open -= 1;
        if (entry.open > 0) return;
        const grace = new AbortController();
        entry.pending = grace;
        void sleep(graceMs, grace.signal).then(
          () => {
            if (entry.open > 0 || entry.pending !== grace) return;
            machines.delete(machineId);
            return deps.stop(machineId).catch(() => {});
          },
          () => {},
        );
      };
    },
  };
}
