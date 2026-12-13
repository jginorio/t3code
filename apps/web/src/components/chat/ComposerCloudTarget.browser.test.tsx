import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerCloudBoundIndicator, ComposerCloudTargetView } from "./ComposerCloudTarget";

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
