import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { CloudThreadControlsView } from "./CloudThreadControls";

function view(overrides: Partial<Parameters<typeof CloudThreadControlsView>[0]> = {}) {
  const handlers = {
    onDesktop: vi.fn(),
    onPreview: vi.fn(),
    onForward: vi.fn(),
    onCloseTunnel: vi.fn(),
    onStop: vi.fn(),
    onDestroy: vi.fn(),
    onCancel: vi.fn(),
  };
  return {
    handlers,
    ui: (
      <CloudThreadControlsView
        name="app-1234abcd"
        state="running"
        busyPhase={null}
        failed={false}
        localPort={undefined}
        {...handlers}
        {...overrides}
      />
    ),
  };
}

it.each([
  ["starting", "Starting"],
  ["running", "Running"],
  ["stopped", "Stopped"],
] as const)("shows a %s sandbox as %s", async (state, label) => {
  await using screen = await render(view({ state }).ui);
  await expect
    .element(screen.getByRole("button", { name: `Cloud sandbox: ${label}` }))
    .toHaveTextContent(label);
});

it("offers the sandbox actions and only stops a running sandbox", async () => {
  const { ui, handlers } = view();
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Cloud sandbox: Running" }).click();
  await screen.getByRole("button", { name: "VNC desktop" }).click();
  await screen.getByRole("button", { name: "Preview port" }).click();
  await screen.getByRole("button", { name: "Forward via SSH" }).click();
  await screen.getByRole("button", { name: "Stop" }).click();
  await screen.getByRole("button", { name: "Destroy…" }).click();
  expect(handlers.onDesktop).toHaveBeenCalledOnce();
  expect(handlers.onPreview).toHaveBeenCalledWith(3000);
  expect(handlers.onForward).toHaveBeenCalledWith(3000);
  expect(handlers.onStop).toHaveBeenCalledOnce();
  expect(handlers.onDestroy).toHaveBeenCalledOnce();
});

it("disables Stop on a stopped sandbox and rejects ports Daytona cannot preview", async () => {
  await using screen = await render(view({ state: "stopped" }).ui);
  await screen.getByRole("button", { name: "Cloud sandbox: Stopped" }).click();
  await expect.element(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
  await screen.getByRole("spinbutton").fill("80");
  await expect.element(screen.getByRole("button", { name: "Preview port" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Forward via SSH" })).toBeDisabled();
});

it("shows progress with a cancel while the sandbox wakes, and the open tunnel", async () => {
  const { ui, handlers } = view({ state: "starting", busyPhase: "starting", localPort: 4500 });
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Cloud sandbox: Starting" }).click();
  await expect.element(screen.getByText("Starting sandbox…")).toBeVisible();
  await expect.element(screen.getByText("Local port: 4500")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(handlers.onCancel).toHaveBeenCalledOnce();
});

it("warns before a Mac reservation ends and has no external VNC button", async () => {
  await using screen = await render(
    view({ os: "macos", reservation: { periodEnd: "2999-01-01T12:00:00Z", ending: "soon" } }).ui,
  );
  await screen.getByRole("button", { name: "Cloud sandbox: Running" }).click();
  await expect.element(screen.getByText(/Mac reserved until/)).toBeVisible();
  await expect.element(screen.getByText(/ends in under 2 hours/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "VNC desktop" })).not.toBeInTheDocument();
});

it("says so once the reservation has ended", async () => {
  await using screen = await render(
    view({ os: "macos", reservation: { periodEnd: "2000-01-01T12:00:00Z", ending: "ended" } }).ui,
  );
  await screen.getByRole("button", { name: "Cloud sandbox: Running" }).click();
  await expect.element(screen.getByText(/reservation has ended/)).toBeVisible();
});
