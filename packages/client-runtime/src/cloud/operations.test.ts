import { describe, expect, it, vi } from "vite-plus/test";

import { createCloudMachines, type CloudPlatform } from "./operations.ts";
import type { CloudMachine, CloudMachineProvider } from "./provider.ts";
import { SERVE_SCRIPT } from "./vercelBootstrap.ts";

function setup(initial: CloudMachine["state"] = "running", issuance = "issuance", account = true) {
  let machine: CloudMachine = { id: "box", name: "Workspace", state: initial };
  const start = async () => {
    machine = { ...machine, state: "running" };
  };
  const provider = {
    id: "vercel",
    list: async () => [machine],
    status: async () => machine,
    start: vi.fn(start),
    stop: vi.fn(async () => {
      machine = { ...machine, state: "stopped" };
    }),
    destroy: vi.fn(async () => {}),
    create: vi.fn(async () => machine),
    exec: vi.fn(async (_id: string, command: string) => {
      if (command.includes("t3 serve --host 0.0.0.0 --port 3773")) {
        return JSON.stringify({ environmentId: "env" });
      }
      if (command === "t3 auth pairing create --json") {
        return JSON.stringify({ id: issuance, credential: "synthetic-pairing" });
      }
      throw new Error("Unexpected command");
    }),
    getConnection: vi.fn(async (_id: string, port: number) => `https://${port}.example.test`),
    expose: vi.fn(async (_id: string, port: number) => `https://${port}.example.test`),
    extend: vi.fn(async () => {}),
    syncCredentials: vi.fn(async () => {}),
  } satisfies CloudMachineProvider;
  const platform = {
    provider: async () => (account ? provider : null),
    reconnect: vi.fn(async () => false),
    pair: vi.fn(async () => {}),
    forget: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
  };
  return { provider, platform, machines: createCloudMachines(platform as CloudPlatform) };
}

describe("cloud machine operations", () => {
  it("redeems a pairing once and keeps the credential out of the snapshot", async () => {
    const { machines, platform } = setup();
    const phases = new Set<string>();
    const unsubscribe = machines.subscribe(() => phases.add(machines.getSnapshot().phase));
    platform.pair.mockRejectedValueOnce(new Error("private response"));
    await machines.create({ name: "Workspace", autoStopInterval: 30 });
    unsubscribe();
    expect([...phases]).toEqual(["creating", "starting", "connecting", "pairing", "failed"]);
    expect(JSON.stringify(machines.getSnapshot())).not.toMatch(
      /private|synthetic-pairing|example\.test/,
    );
    await createCloudMachines(platform as CloudPlatform).open("box");
    expect(platform.pair).toHaveBeenCalledTimes(1);
  });

  it("starts t3 on every interface and fails git ssh quickly", async () => {
    const { machines, provider } = setup("running", "serve");
    await machines.create({ name: "Workspace", autoStopInterval: 30 });
    const bootstrap = provider.exec.mock.calls
      .map((call) => call[1])
      .find((command) => command.includes("t3 serve"));
    expect(bootstrap).toBe(SERVE_SCRIPT);
    expect(bootstrap).toContain("--host 0.0.0.0 --port 3773");
    expect(bootstrap).toContain("ConnectTimeout=5");
    expect(bootstrap).toContain('. "$ENV_FILE"');
    const serveIndex = provider.exec.mock.calls.findIndex((call) =>
      String(call[1]).includes("t3 serve"),
    );
    expect(provider.syncCredentials.mock.invocationCallOrder[0]).toBeLessThan(
      provider.exec.mock.invocationCallOrder[serveIndex] ?? 0,
    );
  });

  it("opens an exposed preview port and refuses one that is not a dev port", async () => {
    const { machines, provider, platform } = setup("stopped", "preview");
    await machines.preview("box", 80);
    expect(provider.start).not.toHaveBeenCalled();
    await machines.preview("box", 3000);
    expect(provider.expose).toHaveBeenCalledWith("box", 3000, expect.any(AbortSignal));
    expect(platform.openExternal).toHaveBeenCalledWith("https://3000.example.test");
  });

  it("reports a missing account without treating it as a failed machine", async () => {
    const { machines } = setup("running", "missing-account", false);
    await expect(machines.create({ name: "Workspace", autoStopInterval: 30 })).rejects.toThrow(
      /account required/i,
    );
    expect(machines.getSnapshot()).toMatchObject({
      configured: false,
      checked: true,
      phase: "idle",
    });
  });
});
