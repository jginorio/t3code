import type { CloudMachine, DesktopSessionStatus } from "@t3tools/client-runtime/cloud";

export type DesktopPanelState =
  | "loading"
  | "waking"
  | "machine-stopped"
  | "starting"
  | "ready"
  | "desktop-stopped"
  | "error";

/** What the Desktop surface shows, from the machine, the embedded session and the user's choices. */
export function desktopPanelState(input: {
  /** Undefined until the machine list has loaded. */
  readonly machineState: CloudMachine["state"] | undefined;
  /** Whether this app is bringing the machine back up right now. */
  readonly waking: boolean;
  readonly session: DesktopSessionStatus;
  readonly stoppedByUser: boolean;
  readonly loadFailed: boolean;
}): DesktopPanelState {
  if (input.machineState === undefined) return "loading";
  if (input.waking || input.machineState === "starting") return "waking";
  if (input.machineState === "error") return "error";
  if (input.machineState !== "running") return "machine-stopped";
  if (input.session === "error" || input.loadFailed) return "error";
  if (input.stoppedByUser && input.session === "idle") return "desktop-stopped";
  return input.session === "ready" ? "ready" : "starting";
}

/** Whether the session should be asked to start: the machine runs and nobody has stopped it. */
export function desktopShouldStart(state: DesktopPanelState, session: DesktopSessionStatus) {
  return state === "starting" && session === "idle";
}
