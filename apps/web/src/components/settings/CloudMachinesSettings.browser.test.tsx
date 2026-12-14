import type { CloudMachine, MacReservation } from "@t3tools/client-runtime/cloud";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import { CloudMachinesSettingsView, type CloudSettingsActions } from "./CloudMachinesSettings";

function setup(
  configured: boolean,
  machines: ReadonlyArray<CloudMachine> = [],
  reservations: ReadonlyArray<MacReservation> | null = [],
) {
  const actions = {
    cancel: vi.fn(),
    refresh: vi.fn(async () => {}),
    refreshReservations: vi.fn(async () => {}),
    saveKey: vi.fn(async () => {}),
    open: vi.fn(async () => undefined),
    desktop: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    preview: vi.fn(async () => {}),
    forward: vi.fn(async () => {}),
    closeForward: vi.fn(async () => {}),
  } satisfies CloudSettingsActions;
  const onDestroy = vi.fn();
  const onReserve = vi.fn();
  return {
    actions,
    onDestroy,
    onReserve,
    ui: (
      <CloudMachinesSettingsView
        snapshot={{
          configured,
          inlineBuild: false,
          checked: true,
          phase: "idle",
          forwards: {},
          machines,
          reservations,
          macAvailable: true,
        }}
        actions={actions}
        onDestroy={onDestroy}
        onReserve={onReserve}
      />
    ),
  };
}

it("asks for the Daytona key until one is saved", async () => {
  const { ui, actions } = setup(false);
  await using screen = await render(ui);
  await screen.getByLabelText("Daytona API key").fill("secret-key");
  await screen.getByRole("button", { name: "Save" }).click();
  expect(actions.saveKey).toHaveBeenCalledWith("secret-key");
  await expect.element(screen.getByLabelText("Machine name")).not.toBeInTheDocument();
});

it("is about setup and cleanup, not creating machines", async () => {
  const { ui, actions, onDestroy } = setup(true, [
    { id: "a", name: "app-1234abcd", state: "running", threadId: "1234abcd-0000", project: "app" },
    { id: "b", name: "old", state: "stopped" },
  ]);
  await using screen = await render(ui);
  await expect.element(screen.getByLabelText("Machine name")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Create" })).not.toBeInTheDocument();
  await expect.element(screen.getByLabelText("Idle timeout (min)")).toHaveValue(30);
  await expect.element(screen.getByText(/Thread 1234abcd/)).toBeVisible();
  await expect.element(screen.getByText(/Not linked to a thread/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Remove key" })).toBeVisible();

  const running = screen.getByRole("group", { name: "app-1234abcd" });
  await running.getByRole("button", { name: "VNC desktop" }).click();
  await running.getByRole("button", { name: "Stop" }).click();
  expect(actions.desktop).toHaveBeenCalledWith("a");
  expect(actions.stop).toHaveBeenCalledWith("a");
  await screen
    .getByRole("group", { name: "old" })
    .getByRole("button", { name: "Destroy…" })
    .click();
  expect(onDestroy).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }));
});

it("lists Mac reservations read-only and offers the reserve flow", async () => {
  const { ui, onReserve, actions } = setup(
    true,
    [{ id: "mac", name: "app-mac", state: "running", os: "macos" }],
    [
      {
        id: "res-1",
        status: "active",
        model: "m4-10c-16g",
        region: "us",
        periodEnd: "2999-01-01T12:00:00Z",
        free: null,
      },
      {
        id: "res-0",
        status: "released",
        model: "m4-10c-16g",
        region: "us",
        periodEnd: null,
        free: null,
      },
    ],
  );
  await using screen = await render(ui);
  const reservations = screen.getByText("Mac reservations");
  await expect.element(reservations).toBeVisible();
  await expect.element(screen.getByText("m4-10c-16g")).toBeVisible();
  await expect.element(screen.getByText(/us · Active · Ends /)).toBeVisible();
  // A reservation that ended is history, not something to act on.
  expect(document.querySelectorAll("[data-mac-reservation]")).toHaveLength(1);
  expect(onReserve).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Reserve a Mac…" }).click();
  expect(onReserve).toHaveBeenCalledOnce();
  // Opening the dialog's trigger never reserves anything by itself.
  expect(actions.saveKey).not.toHaveBeenCalled();
  // A Mac is reached through the Desktop surface, so Settings has no external VNC or preview.
  const mac = screen.getByRole("group", { name: "app-mac" });
  await expect.element(mac.getByRole("button", { name: "VNC desktop" })).not.toBeInTheDocument();
  await expect.element(mac.getByRole("button", { name: "Preview" })).not.toBeInTheDocument();
  await expect.element(mac.getByText(/macOS/)).toBeVisible();
});

it("says no Mac is reserved when the account has none", async () => {
  const { ui } = setup(true, [], []);
  await using screen = await render(ui);
  await expect.element(screen.getByText("No Mac reserved.")).toBeVisible();
});
