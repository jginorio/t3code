import { EMPTY_CLOUD_CREDENTIAL_STATUS } from "@t3tools/client-runtime/cloud";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import { CloudProviderCredentialsView } from "./CloudProviderCredentials";

it("shows only configured state and never a saved value", async () => {
  const onSave = vi.fn(async () => {});
  const onClear = vi.fn(async () => {});
  await using screen = await render(
    <CloudProviderCredentialsView
      available
      status={{ ...EMPTY_CLOUD_CREDENTIAL_STATUS, "claude-oauth": true }}
      busy={false}
      onSave={onSave}
      onClear={onClear}
    />,
  );
  await expect.element(screen.getByText("Configured")).toBeVisible();
  await expect.element(screen.getByText("Not configured").first()).toBeVisible();
  await expect.element(screen.getByLabelText("Claude Code OAuth token")).toHaveValue("");
  await screen.getByRole("button", { name: "Clear" }).click();
  expect(onClear).toHaveBeenCalledWith("claude-oauth");
  expect(JSON.stringify(onSave.mock.calls)).not.toMatch(/sk-|token|secret/);
});

it("says credentials cannot be saved outside the desktop app", async () => {
  await using screen = await render(
    <CloudProviderCredentialsView
      available={false}
      status={EMPTY_CLOUD_CREDENTIAL_STATUS}
      busy={false}
      onSave={vi.fn()}
      onClear={vi.fn()}
    />,
  );
  await expect.element(screen.getByText(/only available in the desktop app/)).toBeVisible();
  await expect.element(screen.getByLabelText("Claude Code OAuth token")).not.toBeInTheDocument();
});
