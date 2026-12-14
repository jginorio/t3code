import { describe, expect, it } from "vite-plus/test";

import {
  cloudDraftTags,
  cloudSendBlock,
  cloudSandboxName,
  desktopSurfaceAvailable,
  macReservationEnding,
  parseCloudIdleMinutes,
  parseCloudPort,
  usableMacReservation,
} from "./cloudThreads.logic";

describe("cloud thread sandboxes", () => {
  it("accepts only whole, bounded idle timeouts", () => {
    expect(parseCloudIdleMinutes("30")).toBe(30);
    expect(parseCloudIdleMinutes(" 45 ")).toBe(45);
    for (const text of ["", "0", "-5", "1.5", "abc", "1441", "1e3"]) {
      expect(parseCloudIdleMinutes(text)).toBeNull();
    }
  });

  it("accepts only ports Daytona can preview", () => {
    expect(parseCloudPort("3000")).toBe(3000);
    expect(parseCloudPort("9999")).toBe(9999);
    for (const text of ["", "2999", "10000", "80", "3000.5", "abc", "-3000"]) {
      expect(parseCloudPort(text)).toBeNull();
    }
  });

  it("names a sandbox after its project and thread", () => {
    expect(cloudSandboxName("My App!", "3f2a9c1e-aaaa-bbbb")).toBe("my-app-3f2a9c1e");
    expect(cloudSandboxName(undefined, "3f2a9c1e-aaaa")).toBe("thread-3f2a9c1e");
    expect(cloudSandboxName("日本語", "abc")).toBe("thread-abc");
    expect(cloudSandboxName("a".repeat(40), "12345678")).toBe(`${"a".repeat(24)}-12345678`);
  });

  it("records the thread, and the project unless it is scratch", () => {
    expect(
      cloudDraftTags({ threadId: "thread-1234abcd", projectTitle: "app", projectIsScratch: false }),
    ).toEqual({ name: "app-thread12", threadId: "thread-1234abcd", project: "app" });
    expect(
      cloudDraftTags({
        threadId: "thread-1234abcd",
        projectTitle: "Scratch",
        projectIsScratch: true,
      }),
    ).toEqual({ name: "thread-thread12", threadId: "thread-1234abcd" });
  });

  it("blocks a Cloud send until the key is known to be saved, and never blocks Local", () => {
    const base = {
      cloudSelected: true,
      provisioning: false,
      keyChecked: true,
      keyConfigured: true,
    };
    expect(cloudSendBlock(base)).toBeNull();
    expect(cloudSendBlock({ ...base, keyConfigured: false })).toBe("missing-key");
    expect(cloudSendBlock({ ...base, keyChecked: false, keyConfigured: false })).toBe("checking");
    expect(cloudSendBlock({ ...base, provisioning: true })).toBe("provisioning");
    expect(cloudSendBlock({ ...base, cloudSelected: false, keyConfigured: false })).toBeNull();
  });
});

describe("macOS cloud drafts", () => {
  const base = {
    cloudSelected: true,
    provisioning: false,
    keyChecked: true,
    keyConfigured: true,
  };
  const free = { cores: 10, memoryMib: 16384, diskMib: 400_000 };
  const reservation = {
    id: "res",
    status: "active",
    model: "m4-10c-16g",
    region: "us",
    periodEnd: "2999-01-01T00:00:00Z",
    free,
  };

  it("blocks the send until a Mac is reserved, and says why", () => {
    const mac = { reservationsLoaded: true, accountSupported: true, hasReservation: false };
    expect(cloudSendBlock({ ...base, mac })).toBe("no-mac");
    expect(cloudSendBlock({ ...base, mac: { ...mac, hasReservation: true } })).toBeNull();
    expect(cloudSendBlock({ ...base, mac: { ...mac, reservationsLoaded: false } })).toBe(
      "checking",
    );
    expect(cloudSendBlock({ ...base, mac: { ...mac, accountSupported: false } })).toBe(
      "mac-unavailable",
    );
    expect(cloudSendBlock({ ...base, keyConfigured: false, mac })).toBe("missing-key");
  });

  it("uses only an active reservation that has not ended and still has room", () => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    expect(usableMacReservation([reservation], now)).toBe(reservation);
    expect(usableMacReservation(null, now)).toBeNull();
    expect(usableMacReservation([{ ...reservation, status: "ending" }], now)).toBeNull();
    expect(
      usableMacReservation([{ ...reservation, periodEnd: "2029-01-01T00:00:00Z" }], now),
    ).toBeNull();
    expect(usableMacReservation([{ ...reservation, free: { ...free, cores: 2 } }], now)).toBeNull();
    expect(usableMacReservation([{ ...reservation, free: null }], now)).toBeNull();
  });

  it("warns when a reservation has under two hours left, because the Mac is wiped at its end", () => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    expect(macReservationEnding("2030-01-01T01:59:00Z", now)).toBe("soon");
    expect(macReservationEnding("2030-01-01T02:01:00Z", now)).toBe("later");
    expect(macReservationEnding("2029-12-31T23:59:00Z", now)).toBe("ended");
    expect(macReservationEnding(null, now)).toBeNull();
    expect(macReservationEnding("not a date", now)).toBeNull();
  });
});

describe("desktop surface availability", () => {
  const capabilities = { fake: { desktop: true }, plain: { desktop: false } };
  const bridgeAvailable = true;

  it("is off for a local thread", () => {
    expect(desktopSurfaceAvailable({ bridgeAvailable, cloudMachine: null, capabilities })).toBe(
      false,
    );
  });

  it("is on for a cloud thread whose provider offers a desktop", () => {
    expect(
      desktopSurfaceAvailable({
        bridgeAvailable,
        cloudMachine: { provider: "fake" },
        capabilities,
      }),
    ).toBe(true);
  });

  it("is off when the provider has no desktop, is unknown, or the app cannot reach clouds", () => {
    for (const provider of ["plain", "unknown"]) {
      expect(
        desktopSurfaceAvailable({ bridgeAvailable, cloudMachine: { provider }, capabilities }),
      ).toBe(false);
    }
    expect(
      desktopSurfaceAvailable({
        bridgeAvailable: false,
        cloudMachine: { provider: "fake" },
        capabilities,
      }),
    ).toBe(false);
  });

  it("offers Daytona's desktop by default", () => {
    expect(
      desktopSurfaceAvailable({ bridgeAvailable, cloudMachine: { provider: "daytona" } }),
    ).toBe(true);
  });
});
