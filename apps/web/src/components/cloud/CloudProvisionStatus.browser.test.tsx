import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import { CloudProvisionStatusView } from "./CloudProvisionStatus";

function setup(
  props: Partial<Parameters<typeof CloudProvisionStatusView>[0]> & {
    readonly status: Parameters<typeof CloudProvisionStatusView>[0]["status"];
  },
) {
  const actions = { onCancel: vi.fn(), onRetry: vi.fn(), onSwitchToLocal: vi.fn() };
  return {
    actions,
    ui: (
      <CloudProvisionStatusView
        inlineBuild={false}
        waiting={1}
        signInProvider={null}
        elapsedSeconds={0}
        cancelling={false}
        {...actions}
        {...props}
      />
    ),
  };
}

it("shows the step the sandbox is on with the time it has taken, and can be cancelled", async () => {
  const { ui, actions } = setup({
    status: { kind: "working", phase: "creating", startedAt: 0 },
    elapsedSeconds: 75,
  });
  await using screen = await render(ui);
  await expect.element(screen.getByText("Creating sandbox…")).toBeVisible();
  await expect.element(screen.getByText("1:15")).toBeVisible();
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(actions.onCancel).toHaveBeenCalledOnce();
});

it("hints at the snapshot permission only while the image builds inline", async () => {
  const working = { kind: "working", phase: "preparing", startedAt: 0 } as const;
  const hint = /Add the write:snapshots permission to your Daytona key/;
  {
    await using screen = await render(setup({ status: working, inlineBuild: true }).ui);
    await expect.element(screen.getByText(hint)).toBeVisible();
  }
  await using screen = await render(setup({ status: working }).ui);
  await expect.element(screen.getByText(hint)).not.toBeInTheDocument();
});

it("keeps the message and offers Retry or Local when starting failed", async () => {
  const { ui, actions } = setup({ status: { kind: "failed" } });
  await using screen = await render(ui);
  await expect.element(screen.getByText("Could not start the cloud sandbox.")).toBeVisible();
  await expect.element(screen.getByText(/have not been sent/)).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  await screen.getByRole("button", { name: "Switch to Local" }).click();
  expect(actions.onRetry).toHaveBeenCalledOnce();
  expect(actions.onSwitchToLocal).toHaveBeenCalledOnce();
});

it("says a cancelled thread did not send, and can switch to Local", async () => {
  const { ui, actions } = setup({ status: { kind: "cancelled" } });
  await using screen = await render(ui);
  await expect.element(screen.getByText("Sandbox cancelled.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Switch to Local" }).click();
  expect(actions.onSwitchToLocal).toHaveBeenCalledOnce();
});

it("shows nothing once the queue is empty and nothing is starting", async () => {
  await using screen = await render(setup({ status: { kind: "idle" }, waiting: 0 }).ui);
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
});

it("says which provider to sign in to when the sandbox is ready but signed out", async () => {
  await using screen = await render(
    setup({ status: { kind: "ready", environmentId: "env" }, signInProvider: "Claude" }).ui,
  );
  await expect
    .element(screen.getByText("Sign in to Claude on this sandbox to send your messages."))
    .toBeVisible();
});
