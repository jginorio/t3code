import { describe, expect, it, vi } from "vite-plus/test";

import { createDaytonaProvider } from "./daytona.ts";
import {
  DESKTOP_LINK_TTL_MS,
  DESKTOP_STOP_GRACE_MS,
  createDesktopLeases,
  createDesktopSession,
  desktopRefreshDelayMs,
  withViewOnly,
} from "./desktop.ts";
import { cloudProviderSupportsDesktop } from "./provider.ts";

// A sleep the test finishes by hand, that ends early when aborted like the real one.
function manualSleep() {
  const waits: Array<{ ms: number; wake: () => void }> = [];
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      waits.push({ ms, wake: resolve });
    });
  return { sleep, waits };
}
// Lets chained promises run; nothing here waits on a clock.
async function settle() {
  for (let turn = 0; turn < 25; turn++) await Promise.resolve();
}

describe("desktop link", () => {
  it("is replaced before the signed link lapses, never after", () => {
    expect(desktopRefreshDelayMs(0, 0)).toBe(DESKTOP_LINK_TTL_MS - 300_000);
    expect(desktopRefreshDelayMs(1_000, 1_000 + 3_000_000)).toBe(300_000);
    expect(desktopRefreshDelayMs(0, DESKTOP_LINK_TTL_MS)).toBe(0);
  });

  it("asks for view only or control by the view_only parameter", () => {
    const link = "https://6080-token.proxy.example.test/vnc.html?autoconnect=true&resize=scale";
    expect(new URL(withViewOnly(link, true)).searchParams.get("view_only")).toBe("true");
    expect(new URL(withViewOnly(link, false)).searchParams.get("view_only")).toBe("false");
    expect(new URL(withViewOnly(link, true)).searchParams.get("autoconnect")).toBe("true");
  });
});

describe("desktop session", () => {
  it("quietly replaces the link before it expires, without reloading the view", async () => {
    const { sleep, waits } = manualSleep();
    let now = 0;
    const mint = vi.fn(async () => `https://desktop.example.test/${mint.mock.calls.length}`);
    const session = createDesktopSession({ mint, sleep, now: () => now });
    await session.start();
    expect(session.getSnapshot()).toMatchObject({
      status: "ready",
      url: "https://desktop.example.test/1",
      revision: 1,
    });
    expect(waits.map((wait) => wait.ms)).toEqual([DESKTOP_LINK_TTL_MS - 300_000]);

    now = DESKTOP_LINK_TTL_MS - 300_000;
    waits[0]!.wake();
    await settle();
    expect(mint).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot()).toMatchObject({
      url: "https://desktop.example.test/2",
      revision: 1,
    });
    expect(waits.map((wait) => wait.ms)).toEqual([
      DESKTOP_LINK_TTL_MS - 300_000,
      DESKTOP_LINK_TTL_MS - 300_000,
    ]);
  });

  it("keeps the old link and tries again when a refresh fails", async () => {
    const { sleep, waits } = manualSleep();
    let now = 0;
    const mint = vi
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce("https://desktop.example.test/1")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("https://desktop.example.test/3");
    const session = createDesktopSession({ mint, sleep, now: () => now, retryMs: 30_000 });
    await session.start();
    now = DESKTOP_LINK_TTL_MS - 300_000;
    waits[0]!.wake();
    await settle();
    expect(session.getSnapshot()).toMatchObject({
      status: "ready",
      url: "https://desktop.example.test/1",
    });
    expect(waits[1]!.ms).toBe(30_000);
    waits[1]!.wake();
    await settle();
    expect(session.getSnapshot().url).toBe("https://desktop.example.test/3");
  });

  it("reports an error, then starts again on request, and reconnects with a new link", async () => {
    const { sleep } = manualSleep();
    const mint = vi
      .fn<() => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error("private https://signed.example.test"))
      .mockResolvedValueOnce("https://desktop.example.test/2")
      .mockResolvedValueOnce("https://desktop.example.test/3");
    const session = createDesktopSession({ mint, sleep });
    await session.start();
    expect(session.getSnapshot()).toEqual({ status: "error", url: null, revision: 0 });
    expect(JSON.stringify(session.getSnapshot())).not.toContain("signed.example.test");
    await session.start();
    expect(session.getSnapshot()).toMatchObject({ status: "ready", revision: 1 });
    await session.reconnect();
    expect(session.getSnapshot()).toMatchObject({
      status: "ready",
      url: "https://desktop.example.test/3",
      revision: 2,
    });
  });

  it("does not mint a second link while one is starting or ready", async () => {
    const { sleep } = manualSleep();
    const mint = vi.fn(async () => "https://desktop.example.test/1");
    const session = createDesktopSession({ mint, sleep });
    await Promise.all([session.start(), session.start()]);
    await session.start();
    expect(mint).toHaveBeenCalledOnce();
  });
});

describe("desktop leases", () => {
  it("stops the desktop once the last view has been closed for the grace period", async () => {
    const { sleep, waits } = manualSleep();
    const stop = vi.fn(async () => {});
    const leases = createDesktopLeases({ stop, sleep });
    const first = leases.acquire("machine");
    const second = leases.acquire("machine");
    first();
    expect(waits).toEqual([]);
    second();
    expect(waits.map((wait) => wait.ms)).toEqual([DESKTOP_STOP_GRACE_MS]);
    expect(stop).not.toHaveBeenCalled();
    waits[0]!.wake();
    await settle();
    expect(stop).toHaveBeenCalledExactlyOnceWith("machine");
  });

  it("keeps the desktop when a view reopens within the grace period", async () => {
    const { sleep, waits } = manualSleep();
    const stop = vi.fn(async () => {});
    const leases = createDesktopLeases({ stop, sleep });
    leases.acquire("machine")();
    const reopened = leases.acquire("machine");
    await settle();
    expect(stop).not.toHaveBeenCalled();
    reopened();
    expect(waits).toHaveLength(2);
    waits[1]!.wake();
    await settle();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("counts machines apart and ignores a view released twice", async () => {
    const { sleep, waits } = manualSleep();
    const stop = vi.fn(async () => {});
    const leases = createDesktopLeases({ stop, sleep });
    const a = leases.acquire("a");
    leases.acquire("a");
    const b = leases.acquire("b");
    a();
    a();
    expect(waits).toEqual([]);
    b();
    waits[0]!.wake();
    await settle();
    expect(stop.mock.calls).toEqual([["b"]]);
  });
});

describe("desktop capability", () => {
  it("reads a provider's declared capability, and no provider by default has it unknown", () => {
    const capabilities = { fake: { desktop: true }, plain: { desktop: false } };
    expect(cloudProviderSupportsDesktop("fake", capabilities)).toBe(true);
    expect(cloudProviderSupportsDesktop("plain", capabilities)).toBe(false);
    expect(cloudProviderSupportsDesktop("unknown", capabilities)).toBe(false);
  });

  it("declares Daytona as supporting a desktop it can also stop", () => {
    const provider = createDaytonaProvider(async () => new Response("{}"));
    expect(cloudProviderSupportsDesktop(provider.id)).toBe(true);
    expect(provider.desktop).toBeTypeOf("function");
    expect(provider.stopDesktop).toBeTypeOf("function");
  });
});
