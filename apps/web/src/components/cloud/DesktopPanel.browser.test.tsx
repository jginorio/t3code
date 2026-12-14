import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DesktopPanelView } from "./DesktopPanel";

const SIGNED = "https://6080-secret.proxy.example.test/vnc.html?autoconnect=true";

function view(props: Partial<Parameters<typeof DesktopPanelView>[0]>) {
  const noop = () => {};
  return (
    <div style={{ height: 400 }}>
      <DesktopPanelView
        state="starting"
        progress={null}
        webview={{ partition: "persist:test", webPreferences: "", preloadUrl: null }}
        src={null}
        loadKey="1:true"
        viewOnly
        onToggleViewOnly={noop}
        onReconnect={noop}
        onOpenInBrowser={noop}
        onStopDesktop={noop}
        onWake={noop}
        onStart={noop}
        onRetry={noop}
        onLoadFailed={noop}
        {...props}
      />
    </div>
  );
}

describe("Desktop panel", () => {
  it("shows a spinner while the desktop starts", async () => {
    await using _screen = await render(view({ state: "starting" }));
    await expect.element(page.getByText("Starting desktop…")).toBeVisible();
  });

  it("offers to wake a stopped machine", async () => {
    const onWake = vi.fn();
    await using _screen = await render(view({ state: "machine-stopped", onWake }));
    await page.getByRole("button", { name: "Wake machine" }).click();
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it("shows a plain error with Retry and never the link", async () => {
    const onRetry = vi.fn();
    await using screen = await render(view({ state: "error", src: SIGNED, onRetry }));
    await expect.element(page.getByRole("alert")).toHaveTextContent("Could not open the desktop.");
    expect(screen.container.textContent).not.toContain("secret");
    await page.getByRole("button", { name: "Retry" }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("embeds the desktop in the browser partition, with toolbar actions", async () => {
    const onToggleViewOnly = vi.fn();
    const onReconnect = vi.fn();
    const onOpenInBrowser = vi.fn();
    const onStopDesktop = vi.fn();
    await using screen = await render(
      view({
        state: "ready",
        src: SIGNED,
        onToggleViewOnly,
        onReconnect,
        onOpenInBrowser,
        onStopDesktop,
      }),
    );
    const frame = screen.container.querySelector("webview");
    expect(frame?.getAttribute("partition")).toBe("persist:test");
    expect(screen.container.querySelector("iframe")).toBeNull();

    await page.getByRole("button", { name: "Take control" }).click();
    await page.getByRole("button", { name: "Reconnect" }).click();
    await page.getByRole("button", { name: "Open in browser" }).click();
    await page.getByRole("button", { name: "Stop desktop" }).click();
    expect(onToggleViewOnly).toHaveBeenCalledTimes(1);
    expect(onReconnect).toHaveBeenCalledTimes(1);
    expect(onOpenInBrowser).toHaveBeenCalledTimes(1);
    expect(onStopDesktop).toHaveBeenCalledTimes(1);
  });

  it("names the mode it would switch to", async () => {
    await using _screen = await render(view({ state: "ready", src: SIGNED, viewOnly: false }));
    await expect
      .element(page.getByRole("button", { name: "View only" }))
      .toHaveAttribute("aria-pressed", "true");
  });
});
