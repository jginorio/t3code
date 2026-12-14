import { describe, expect, it, vi } from "vite-plus/test";
import { createCloudMachines } from "./operations.ts";
import type { CloudMachine, CloudMachineProvider } from "./provider.ts";

function setup(initial: CloudMachine["state"] = "running", issuance = "issuance") {
  let machine: CloudMachine = { id: "box", name: "Workspace", state: initial };
  const start = async () => {
    machine = { ...machine, state: "running" };
  };
  let removed = false;
  const provider = {
    id: "fake",
    list: async () => (removed ? [] : [machine]),
    status: async () => machine,
    start: vi.fn(start),
    resume: vi.fn(start),
    stop: vi.fn(async () => {
      machine = { ...machine, state: "stopped" };
    }),
    destroy: async () => {
      removed = true;
    },
    create: vi.fn(async (_input?: Parameters<CloudMachineProvider["create"]>[0]) => machine),
    exec: vi.fn(async (_id: string, command: string) => {
      if (command.includes("t3 serve --host 0.0.0.0 --port 3773"))
        return JSON.stringify({ environmentId: "env" });
      if (command === "t3 auth pairing create --json")
        return JSON.stringify({ id: issuance, credential: "synthetic" });
      throw new Error("Unexpected command");
    }),
    getConnection: vi.fn(async (_id: string, port: number) => `https://${port}.example.test`),
    desktop: vi.fn(async () => "https://desktop.example.test"),
    stopDesktop: vi.fn(async () => {}),
    sshAccess: async () => "temporary",
  } satisfies CloudMachineProvider;
  const platform = {
    provider: async () => provider,
    saveKey: async () => {},
    providerCredentials: async (): Promise<{
      env: Record<string, string>;
      codexAuthJson: string | null;
    }> => ({ env: {}, codexAuthJson: null }),
    reconnect: vi.fn(async () => false),
    pair: vi.fn(async () => {}),
    forget: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
    forward: vi.fn(async () => 4500),
    closeForward: vi.fn(async () => {}),
  };
  return { provider, platform, machines: createCloudMachines(platform) };
}

describe("device cloud operations", () => {
  it("redeems once, including across controllers after an ambiguous pairing failure", async () => {
    const { machines, platform } = setup();
    const phases = new Set<string>();
    const unsubscribe = machines.subscribe(() => phases.add(machines.getSnapshot().phase));
    platform.pair.mockRejectedValueOnce(new Error("private response"));
    await machines.create({ name: "Workspace", autoStopInterval: 30 });
    unsubscribe();
    expect([...phases]).toEqual(["creating", "starting", "connecting", "pairing", "failed"]);
    expect(JSON.stringify(machines.getSnapshot())).not.toMatch(/private|synthetic|example\.test/);
    await createCloudMachines(platform).open("box");
    expect(platform.pair).toHaveBeenCalledTimes(1);
    expect(platform.pair).toHaveBeenCalledWith(
      {
        provider: "fake",
        machineId: "box",
        environmentId: "env",
        host: "https://3773.example.test",
      },
      "synthetic",
    );
  });

  it("mints a desktop link for an embedded view, and stops Computer Use without a busy slot", async () => {
    const { machines, provider, platform } = setup("running", "desktop-link");
    expect(await machines.desktopUrl("box")).toBe("https://desktop.example.test");
    expect(platform.openExternal).not.toHaveBeenCalled();
    expect(machines.getSnapshot().phase).toBe("idle");
    await machines.stopDesktop("box");
    expect(provider.stopDesktop).toHaveBeenCalledWith("box", expect.any(AbortSignal));
  });

  it("wakes a stopped machine before starting its desktop, and stays quiet when it cannot", async () => {
    const { machines, provider } = setup("stopped", "desktop-wake");
    expect(await machines.desktopUrl("box")).toBe("https://desktop.example.test");
    expect(provider.start).toHaveBeenCalledOnce();
    Reflect.deleteProperty(provider, "desktop");
    expect(await machines.desktopUrl("box")).toBeUndefined();
    expect(machines.getSnapshot().phase).toBe("failed");
    Reflect.deleteProperty(provider, "stopDesktop");
    await expect(machines.stopDesktop("box")).resolves.toBeUndefined();
  });

  it("starts the server with a fast-failing ssh for git URLs the image does not rewrite", async () => {
    const { machines, provider } = setup("running", "fast-ssh");
    await machines.create({ name: "Workspace", autoStopInterval: 30 });
    const bootstrap = provider.exec.mock.calls
      .map(([, command]) => command)
      .find((command) => command.includes("t3 serve --host 0.0.0.0 --port 3773"));
    expect(bootstrap).toContain('GIT_SSH_COMMAND="ssh -o ConnectTimeout=5 -o BatchMode=yes"');
  });

  it("binds a new machine to its thread and resolves to its environment once paired", async () => {
    const { machines, provider, platform } = setup("running", "bound-thread");
    const environmentId = await machines.create({
      name: "app-1234abcd",
      autoStopInterval: 45,
      threadId: "thread-1234abcd",
      project: "app",
    });
    expect(environmentId).toBe("env");
    expect(provider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "app-1234abcd",
        autoStopInterval: 45,
        threadId: "thread-1234abcd",
        project: "app",
      }),
      expect.any(AbortSignal),
    );
    expect(platform.pair).toHaveBeenCalledOnce();
    expect(machines.getSnapshot()).toMatchObject({ configured: true, checked: true });
  });

  it("injects provider env and Codex auth on create, and re-injects an updated credential on open", async () => {
    const { machines, provider, platform } = setup("running", "with-creds");
    const updateEnv = vi.fn(async () => {});
    const uploadFile = vi.fn(async () => {});
    const setFilePermissions = vi.fn(async () => {});
    const cloudProvider = provider as typeof provider & {
      updateEnv: typeof updateEnv;
      uploadFile: typeof uploadFile;
      setFilePermissions: typeof setFilePermissions;
    };
    cloudProvider.updateEnv = updateEnv;
    cloudProvider.uploadFile = uploadFile;
    cloudProvider.setFilePermissions = setFilePermissions;
    platform.providerCredentials = async () => ({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "create-token" },
      codexAuthJson: '{"tokens":{"access":"create-auth"}}',
    });
    await machines.create({ name: "Workspace", autoStopInterval: 30 });
    expect(provider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        env: { CLAUDE_CODE_OAUTH_TOKEN: "create-token" },
      }),
      expect.any(AbortSignal),
    );
    expect(updateEnv).toHaveBeenCalledOnce();
    expect(uploadFile).toHaveBeenCalledWith(
      "box",
      ".codex/auth.json",
      '{"tokens":{"access":"create-auth"}}',
      expect.any(AbortSignal),
    );
    expect(JSON.stringify(provider.create.mock.calls)).not.toMatch(/create-auth|PRIVATE/);
    expect(JSON.stringify(machines.getSnapshot())).not.toMatch(/create-token|create-auth/);

    platform.providerCredentials = async () => ({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "updated-token" },
      codexAuthJson: null,
    });
    await machines.open("box");
    expect(updateEnv).toHaveBeenCalledTimes(2);
    expect(updateEnv.mock.calls.at(1)?.at(1)).toMatchObject({
      set: { CLAUDE_CODE_OAUTH_TOKEN: "updated-token" },
    });
  });

  it("injects nothing when no provider credentials are saved", async () => {
    const { machines, provider } = setup("running", "no-creds");
    const updateEnv = vi.fn(async () => {});
    const cloudProvider = provider as typeof provider & {
      updateEnv: typeof updateEnv;
      uploadFile: ReturnType<typeof vi.fn>;
      setFilePermissions: ReturnType<typeof vi.fn>;
    };
    cloudProvider.updateEnv = updateEnv;
    cloudProvider.uploadFile = vi.fn(async () => {});
    cloudProvider.setFilePermissions = vi.fn(async () => {});
    await machines.create({ name: "Workspace", autoStopInterval: 30 });
    expect(provider.create).toHaveBeenCalledWith(
      expect.not.objectContaining({ env: expect.anything() }),
      expect.any(AbortSignal),
    );
    expect(updateEnv).toHaveBeenCalledWith(
      "box",
      { set: {}, unset: expect.any(Array) },
      expect.any(AbortSignal),
    );
  });

  it("finds a thread's machine by its label, and opens it to its environment", async () => {
    const { machines, provider } = setup("running", "find-then-open");
    provider.list = async () => [
      { id: "box", name: "Workspace", state: "running", threadId: "t-1" },
    ];
    expect(await machines.findForThread("t-1")).toMatchObject({ id: "box" });
    expect(await machines.findForThread("other")).toBeNull();
    expect(await machines.open("box")).toBe("env");
  });

  it("says when the image is built inline, because the key cannot cache one", async () => {
    const { machines, provider } = setup("running", "inline-build");
    provider.create.mockImplementationOnce(async (input) => {
      input?.onInlineBuild?.();
      return { id: "box", name: "Workspace", state: "running" };
    });
    const seen: boolean[] = [];
    machines.subscribe(() => seen.push(machines.getSnapshot().inlineBuild));
    await machines.create({ name: "Workspace", autoStopInterval: 30 });
    expect(seen).toContain(true);
  });

  it("resolves to nothing when a new machine is cancelled or fails to pair", async () => {
    const { machines, platform } = setup("running", "failed-pairing");
    platform.pair.mockRejectedValueOnce(new Error("private response"));
    expect(await machines.create({ name: "a", autoStopInterval: 30 })).toBeUndefined();
    expect(machines.getSnapshot().phase).toBe("failed");
  });

  it("knows whether a key is saved only once Daytona was asked", async () => {
    const { machines, platform } = setup();
    expect(machines.getSnapshot()).toMatchObject({ configured: false, checked: false });
    platform.provider = async () => null as never;
    await machines.refresh();
    expect(machines.getSnapshot()).toMatchObject({ configured: false, checked: true });
  });

  it.each(["stopped", "paused"] as const)(
    "wakes a %s machine once and refreshes a saved route without pairing",
    async (state) => {
      const { machines, platform, provider } = setup(state);
      platform.reconnect.mockResolvedValue(true);
      await Promise.all([machines.open("box"), machines.open("box")]);
      expect(provider.start).toHaveBeenCalledTimes(state === "stopped" ? 1 : 0);
      expect(provider.resume).toHaveBeenCalledTimes(state === "paused" ? 1 : 0);
      expect(provider.exec).toHaveBeenCalledTimes(1);
      expect(platform.reconnect).toHaveBeenCalledOnce();
      expect(platform.pair).not.toHaveBeenCalled();
      expect(machines.getSnapshot().phase).toBe("idle");
    },
  );

  it("fails closed when the provider cannot resume", async () => {
    const { machines, provider } = setup("paused");
    Reflect.deleteProperty(provider, "resume");
    await machines.open("box");
    expect(machines.getSnapshot().phase).toBe("failed");
    expect(provider.start).not.toHaveBeenCalled();
    expect(provider.exec).not.toHaveBeenCalled();
  });

  it("stops newly allocated compute when cancelled during bootstrap, even if exec ignores abort", async () => {
    const { machines, provider, platform } = setup();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<string>();
    provider.exec.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const creating = machines.create({ name: "Workspace", autoStopInterval: 30 });
    await started.promise;
    machines.cancel();
    response.resolve(JSON.stringify({ environmentId: "env" }));
    await creating;
    expect(provider.stop).toHaveBeenCalledOnce();
    expect(platform.pair).not.toHaveBeenCalled();
    expect(machines.getSnapshot().phase).toBe("idle");
  });

  it("validates dev ports before waking and closes the tunnel before stop or destruction", async () => {
    const { machines, platform, provider } = setup("stopped");
    await machines.preview("box", 2999);
    await machines.forward("box", 10000);
    expect(provider.start).not.toHaveBeenCalled();
    await machines.preview("box", 3000);
    expect(platform.openExternal).toHaveBeenCalledWith("https://3000.example.test");
    await machines.forward("box", 9999);
    expect(machines.getSnapshot().forwards).toEqual({ box: 4500 });
    await machines.stop("box");
    expect(platform.closeForward).toHaveBeenCalledBefore(provider.stop);
    expect(machines.getSnapshot().machines[0]?.state).toBe("stopped");
    await machines.desktop("box");
    expect(platform.openExternal).toHaveBeenCalledWith("https://desktop.example.test");
    await machines.forward("box", 3000);
    await machines.destroy("box");
    expect(platform.closeForward).toHaveBeenCalledTimes(2);
    expect(platform.forget).toHaveBeenCalledWith("box");
    expect(machines.getSnapshot()).toMatchObject({ machines: [], forwards: {} });
  });
});

function setupMac(issuance: string) {
  const machine: CloudMachine = { id: "mac", name: "Workspace", state: "running", os: "macos" };
  const reserved = {
    id: "res",
    status: "active",
    model: "m4",
    region: "us",
    periodEnd: null,
    free: null,
  };
  const reserve = vi.fn(async () => reserved);
  const quote = vi.fn(async () => null);
  const reservations = vi.fn(async () => [reserved]);
  const provider = {
    id: "fake",
    list: async () => [machine],
    status: async () => machine,
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    destroy: async () => {},
    create: vi.fn(async (_input?: Parameters<CloudMachineProvider["create"]>[0]) => machine),
    exec: vi.fn(async (_id: string, command: string) => {
      if (command.includes("t3 serve") || command.includes('"$T3_DIR/t3" serve')) {
        return JSON.stringify({ environmentId: "mac-env" });
      }
      if (command === "t3 auth pairing create --json") {
        return JSON.stringify({ id: issuance, credential: "synthetic" });
      }
      throw new Error("Unexpected command");
    }),
    getConnection: vi.fn(async () => "https://never-used.example.test"),
    sshGateway: vi.fn(async () => ({
      token: "gateway-token",
      host: "ssh.example.daytona.io",
      port: 2222,
    })),
    macos: { reservations, quote, reserve },
  } satisfies CloudMachineProvider;
  const platform = {
    provider: async () => provider,
    saveKey: async () => {},
    providerCredentials: async (): Promise<{
      env: Record<string, string>;
      codexAuthJson: string | null;
    }> => ({ env: {}, codexAuthJson: null }),
    reconnect: vi.fn(async () => false),
    pair: vi.fn(async () => {}),
    forget: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
    forward: vi.fn(async () => 4711),
    closeForward: vi.fn(async () => {}),
  };
  return {
    provider,
    platform,
    reserve,
    quote,
    reservations,
    machines: createCloudMachines(platform),
  };
}

describe("macOS cloud operations", () => {
  it("reaches the server through an SSH tunnel to the Mac's loopback, not a preview URL", async () => {
    const { machines, provider, platform } = setupMac("mac-tunnel");
    await machines.open("mac");
    expect(platform.forward).toHaveBeenCalledWith({
      machineId: "mac",
      token: "gateway-token",
      port: 3773,
      gateway: { host: "ssh.example.daytona.io", port: 2222 },
      slot: "server",
    });
    expect(provider.getConnection).not.toHaveBeenCalled();
    expect(platform.pair).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: "mac", host: "http://127.0.0.1:4711" }),
      "synthetic",
    );
    const bootstrap = provider.exec.mock.calls[0]?.[1] ?? "";
    expect(bootstrap).toContain("--host 127.0.0.1 --port 3773");
    expect(bootstrap).not.toContain("0.0.0.0");
  });

  it("forwards a dev port through the Mac's own gateway", async () => {
    const { machines, platform } = setupMac("mac-dev-port");
    await machines.forward("mac", 5173);
    expect(platform.forward).toHaveBeenCalledWith({
      machineId: "mac",
      token: "gateway-token",
      port: 5173,
      gateway: { host: "ssh.example.daytona.io", port: 2222 },
    });
  });

  it("only reading reservations and prices never reserves; the confirm call does", async () => {
    const { machines, reserve, quote, reservations } = setupMac("mac-reserve");
    await machines.refreshReservations();
    await machines.quoteMac();
    expect(reservations).toHaveBeenCalledOnce();
    expect(quote).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    expect(machines.getSnapshot().reservations).toHaveLength(1);
    const input = { model: "m4", region: "us", idempotencyKey: "key" };
    await machines.reserveMac(input);
    expect(reserve).toHaveBeenCalledExactlyOnceWith(input, expect.any(AbortSignal));
  });
});
