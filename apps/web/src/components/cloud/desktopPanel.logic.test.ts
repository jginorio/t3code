import { describe, expect, it } from "vite-plus/test";

import { desktopPanelState, desktopShouldStart } from "./desktopPanel.logic";

const running = {
  machineState: "running",
  waking: false,
  session: "idle",
  stoppedByUser: false,
  loadFailed: false,
} as const;

describe("desktop panel state", () => {
  it("waits for the machine list, then follows the machine", () => {
    expect(desktopPanelState({ ...running, machineState: undefined })).toBe("loading");
    for (const machineState of ["stopped", "paused", "stopping"] as const) {
      expect(desktopPanelState({ ...running, machineState })).toBe("machine-stopped");
    }
    expect(desktopPanelState({ ...running, machineState: "starting" })).toBe("waking");
    expect(desktopPanelState({ ...running, machineState: "stopped", waking: true })).toBe("waking");
    expect(desktopPanelState({ ...running, machineState: "error" })).toBe("error");
  });

  it("starts the desktop of a running machine, and shows it once the link is ready", () => {
    expect(desktopPanelState(running)).toBe("starting");
    expect(desktopPanelState({ ...running, session: "starting" })).toBe("starting");
    expect(desktopPanelState({ ...running, session: "ready" })).toBe("ready");
  });

  it("reports a failed link or page, and does not restart a desktop the user stopped", () => {
    expect(desktopPanelState({ ...running, session: "error" })).toBe("error");
    expect(desktopPanelState({ ...running, session: "ready", loadFailed: true })).toBe("error");
    expect(desktopPanelState({ ...running, stoppedByUser: true })).toBe("desktop-stopped");
    expect(desktopShouldStart("desktop-stopped", "idle")).toBe(false);
  });

  it("asks the session to start only when it is waiting and idle", () => {
    expect(desktopShouldStart("starting", "idle")).toBe(true);
    expect(desktopShouldStart("starting", "starting")).toBe(false);
    expect(desktopShouldStart("machine-stopped", "idle")).toBe(false);
    expect(desktopShouldStart("error", "idle")).toBe(false);
  });
});
