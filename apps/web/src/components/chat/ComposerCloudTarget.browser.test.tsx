import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  ComposerCloudBoundIndicator,
  ComposerCloudTargetView,
  ComposerMachinePickerView,
} from "./ComposerCloudTarget";

it("starts a draft on Local and lets the user pick Cloud", async () => {
  const onTargetChange = vi.fn();
  await using screen = await render(
    <ComposerCloudTargetView
      target="local"
      disabled={false}
      hidden={false}
      size="sm"
      onTargetChange={onTargetChange}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Run location: Local" });
  await expect.element(trigger).toHaveTextContent("Local");
  await trigger.click();
  await page.getByRole("menuitemradio", { name: "Cloud" }).click();
  expect(onTargetChange).toHaveBeenCalledWith("cloud");
});

it("cannot change the location while a send is running", async () => {
  await using screen = await render(
    <ComposerCloudTargetView
      target="cloud"
      disabled
      hidden={false}
      size="sm"
      onTargetChange={() => {}}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Run location: Cloud" })).toBeDisabled();
});

it("is a read-only note once the thread is bound to a sandbox", async () => {
  await using screen = await render(<ComposerCloudBoundIndicator size="sm" />);
  await expect.element(screen.getByLabelText("This thread runs in a cloud sandbox.")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("offers only Linux and macOS and reports the choice", async () => {
  const onOsChange = vi.fn();
  await using screen = await render(
    <ComposerMachinePickerView
      os="linux"
      disabled={false}
      hidden={false}
      size="sm"
      onOsChange={onOsChange}
    />,
  );
  await screen.getByRole("button", { name: "Machine: Linux" }).click();
  expect(page.getByRole("menuitemradio").elements()).toHaveLength(2);
  await expect
    .element(page.getByText("Machine availability is configured in Settings → Environments"))
    .toBeVisible();
  await page.getByRole("menuitemradio", { name: "macOS" }).click();
  expect(onOsChange).toHaveBeenCalledWith("macos");
});

it("names the machine on a bound thread and cannot change it", async () => {
  await using screen = await render(<ComposerCloudBoundIndicator size="sm" os="macos" />);
  await expect.element(screen.getByText("· macOS")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
