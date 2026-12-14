import { describe, expect, it } from "vite-plus/test";

import {
  cloudDraftTags,
  cloudSendBlock,
  cloudSandboxName,
  desktopSurfaceAvailable,
  parseCloudIdleMinutes,
  parseCloudPort,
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
