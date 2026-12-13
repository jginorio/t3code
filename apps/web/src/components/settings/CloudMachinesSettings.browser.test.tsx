import type { CloudMachine } from "@t3tools/client-runtime/cloud";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import { CloudMachinesSettingsView, type CloudSettingsActions } from "./CloudMachinesSettings";

function setup(configured: boolean, machines: ReadonlyArray<CloudMachine> = []) {
  const actions = {
    cancel: vi.fn(),
    refresh: vi.fn(async () => {}),
    saveKey: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    desktop: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    preview: vi.fn(async () => {}),
    forward: vi.fn(async () => {}),
    closeForward: vi.fn(async () => {}),
  } satisfies CloudSettingsActions;
  const onDestroy = vi.fn();
  return {
    actions,
    onDestroy,
    ui: (
      <CloudMachinesSettingsView
        snapshot={{ configured, checked: true, phase: "idle", forwards: {}, machines }}
        actions={actions}
        onDestroy={onDestroy}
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
