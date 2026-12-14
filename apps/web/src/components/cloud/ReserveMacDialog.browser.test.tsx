import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ReserveMacDialogView } from "./ReserveMacDialog";

const quote = {
  model: "m4-10c-16g",
  modelName: "Mac mini M4",
  region: "us",
  cores: 10,
  memoryMib: 16384,
  currency: "usd",
  periodCents: 2400,
  periodSeconds: 86_400,
  available: 3,
};

function view(state: Parameters<typeof ReserveMacDialogView>[0]["state"]) {
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  return {
    onConfirm,
    onClose,
    ui: <ReserveMacDialogView state={state} onConfirm={onConfirm} onClose={onClose} />,
  };
}

it("shows the model, region, period and price, and buys nothing until confirmed", async () => {
  const { ui, onConfirm } = view({
    status: "ready",
    quote,
    idempotencyKey: "key",
    reserving: false,
    failed: false,
  });
  await using _screen = await render(ui);
  await expect.element(page.getByText("Mac mini M4 · 10 cores · 16 GB")).toBeVisible();
  await expect.element(page.getByText("us", { exact: true })).toBeVisible();
  await expect.element(page.getByText("24 hours")).toBeVisible();
  await expect.element(page.getByText("$24.00", { exact: true })).toBeVisible();
  expect(onConfirm).not.toHaveBeenCalled();
  // Base UI keeps an inert layer over a dialog that opens on mount, so click the node directly.
  page
    .getByRole("dialog")
    .getByRole("button", { name: "Reserve for $24.00" })
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(onConfirm).toHaveBeenCalledOnce();
});

it("offers no purchase when no Mac can be reserved", async () => {
  await using _screen = await render(view({ status: "unavailable" }).ui);
  await expect.element(page.getByText("No Mac is available to reserve right now.")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Reserve for/ })).not.toBeInTheDocument();
});
