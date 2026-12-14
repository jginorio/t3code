// oxlint-disable effecttsgo/node-builtin-import -- Runs the settings script the same way the sandbox's node does.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { CloudMachineExpired } from "./errors.ts";
import {
  parseProviderEnv,
  type CloudProviderSecrets,
  type StoredCloudCredentials,
  type VercelAccount,
} from "./credentials.ts";
import {
  createVercelCloudProvider,
  sandboxNameForThread,
  type VercelCommandParams,
  type VercelFile,
  type VercelSandboxApi,
  type VercelSandboxHandle,
} from "./vercel.ts";
import {
  CURSOR_PROVIDER_SETTINGS_SCRIPT,
  SANDBOX_IMAGES,
  SERVER_PORT,
  SERVE_SCRIPT,
  TOOLCHAIN_SCRIPT,
} from "./vercelBootstrap.ts";

const account: VercelAccount = {
  accessToken: "vercel-access-token-value",
  teamId: "team_123",
  projectId: "prj_123",
};

const secrets: CloudProviderSecrets = {
  anthropicApiKey: "sk-ant-secret-value",
  openaiApiKey: "sk-openai-secret-value",
  cursorApiKey: "cursor-secret-value",
  codexAuthJson: '{"token":"codex-file-secret"}',
};

function fakeSandbox(overrides: Partial<VercelSandboxHandle> = {}): VercelSandboxHandle & {
  readonly commands: VercelCommandParams[];
  readonly files: VercelFile[];
} {
  const commands: VercelCommandParams[] = [];
  const files: VercelFile[] = [];
  const sandbox: VercelSandboxHandle & { commands: VercelCommandParams[]; files: VercelFile[] } = {
    name: "t3-thread",
    status: "running",
    tags: { app: "t3", thread: "thread-1", ports: String(SERVER_PORT) },
    commands,
    files,
    domain: (port) => `https://port-${port}.vercel.run`,
    async runCommand(params) {
      commands.push(params);
      if (params.cmd === "id")
        return { exitCode: 0, stdout: async () => "vercel", stderr: async () => "" };
      if (params.args?.includes('printf %s "$HOME"')) {
        return { exitCode: 0, stdout: async () => "/home/vercel", stderr: async () => "" };
      }
      if (params.args?.[0] === "-f") {
        return { exitCode: 0, stdout: async () => "", stderr: async () => "" };
      }
      if (params.cmd === "/usr/local/bin/claude") {
        let written = "";
        return {
          exitCode: null,
          stdout: async () => "",
          stderr: async () => "",
          async *logs() {
            yield {
              stream: "stdout",
              data: "Opening browser\nhttps://claude.com/cai/oauth/authorize?state=login-state-value\nPaste code here",
            };
          },
          async writeStdin(data: string) {
            written = data;
          },
          async wait() {
            if (!written.startsWith("one-time-code\n")) {
              throw new Error(`rejected ${written}`);
            }
            return { exitCode: 0 };
          },
          async kill() {},
        };
      }
      return { exitCode: 0, stdout: async () => "", stderr: async () => "" };
    },
    async writeFiles(next) {
      files.push(...next);
    },
    async stop() {},
    async delete() {},
    async extendTimeout() {},
    async update() {},
    async snapshot() {
      return { snapshotId: "snap_new" };
    },
    async getDefaultUser() {
      return { username: "vercel" };
    },
    ...overrides,
  };
  return sandbox;
}

function harness(
  options: { readonly snapshotId?: string; readonly sandbox?: ReturnType<typeof fakeSandbox> } = {},
) {
  const sandbox = options.sandbox ?? fakeSandbox();
  const created: Record<string, unknown>[] = [];
  const api: VercelSandboxApi = {
    async create(params) {
      created.push(params);
      return sandbox;
    },
    async get() {
      return sandbox;
    },
    async getOrCreate(params) {
      created.push(params);
      return sandbox;
    },
    async list() {
      return (async function* () {
        yield sandbox;
      })();
    },
  };
  let stored: StoredCloudCredentials | null = {
    account,
    secrets,
    ...(options.snapshotId ? { toolchainSnapshotId: options.snapshotId } : {}),
  };
  const provider = createVercelCloudProvider({
    account,
    secrets,
    store: {
      async read() {
        return stored;
      },
      async write(value) {
        stored = value;
      },
    },
    api,
  });
  return { provider, api, sandbox, created, read: () => stored };
}

const secretText = Object.values(secrets).join(" ") + account.accessToken;

describe("vercel sandbox driver", () => {
  it("builds the toolchain script outside home, with checksums and https git", () => {
    expect(TOOLCHAIN_SCRIPT).toContain("/opt/t3");
    expect(TOOLCHAIN_SCRIPT).toContain("/opt/t3-tools");
    expect(TOOLCHAIN_SCRIPT).toContain(
      "f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca",
    );
    expect(TOOLCHAIN_SCRIPT).toContain('insteadOf "git@github.com:"');
    expect(TOOLCHAIN_SCRIPT).toContain('insteadOf "ssh://git@github.com/"');
    expect(TOOLCHAIN_SCRIPT).not.toMatch(/vercel-access-token|oauth-token|sk-ant/);
  });

  it("reuses a toolchain snapshot and injects credentials only through env and a mode 600 file", async () => {
    const logs: unknown[][] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args));
    const info = vi.spyOn(console, "info").mockImplementation((...args) => logs.push(args));
    const error = vi.spyOn(console, "error").mockImplementation((...args) => logs.push(args));
    try {
      const { provider, created, sandbox } = harness({ snapshotId: "snap_tools" });
      await provider.create(
        { name: "ignored", autoStopInterval: 45, threadId: "thread-1" },
        AbortSignal.timeout(1000),
      );
      expect(created[0]?.name).toBe(sandboxNameForThread("thread-1"));
      const params = created[0]!;
      expect(params).toMatchObject({
        source: { type: "snapshot", snapshotId: "snap_tools" },
        ports: [SERVER_PORT],
        timeout: 45 * 60 * 1000,
        env: {
          ANTHROPIC_API_KEY: secrets.anthropicApiKey,
          OPENAI_API_KEY: secrets.openaiApiKey,
          CODEX_API_KEY: secrets.openaiApiKey,
          CURSOR_API_KEY: secrets.cursorApiKey,
        },
      });
      expect(params).not.toHaveProperty("image");
      expect(params.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(JSON.stringify(params)).not.toMatch(/oauth/i);
      const auth = sandbox.files.find((file) => String(file.path).endsWith("auth.json"));
      expect(auth).toMatchObject({ content: secrets.codexAuthJson, mode: 0o600 });
      const argv = sandbox.commands
        .flatMap((command) => [command.cmd, ...(command.args ?? [])])
        .join(" ");
      expect(argv).not.toContain(secrets.codexAuthJson);
      expect(argv).not.toContain(account.accessToken);
      expect(JSON.stringify(logs)).not.toContain(account.accessToken);
      expect(JSON.stringify(logs)).not.toContain(secrets.anthropicApiKey);
    } finally {
      spy.mockRestore();
      info.mockRestore();
      error.mockRestore();
    }
  });

  it("puts the API key in the env file the server sources, and not on the command line", async () => {
    const { provider, sandbox } = harness({ snapshotId: "snap_tools" });
    await provider.create(
      { name: "ignored", autoStopInterval: 45, threadId: "thread-1" },
      AbortSignal.timeout(1000),
    );
    await provider.syncCredentials!(sandbox.name, AbortSignal.timeout(1000));
    await provider.exec(sandbox.name, SERVE_SCRIPT, AbortSignal.timeout(1000));
    const envFile = sandbox.files.find((file) => String(file.path).endsWith("/provider.env"));
    expect(envFile).toMatchObject({ mode: 0o600 });
    const serverEnv = parseProviderEnv(String(envFile?.content));
    expect(serverEnv.ANTHROPIC_API_KEY).toBe(secrets.anthropicApiKey);
    expect(serverEnv.CURSOR_API_KEY).toBe(secrets.cursorApiKey);
    expect(serverEnv.CODEX_API_KEY).toBe(secrets.openaiApiKey);
    expect(serverEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    const serve = sandbox.commands.find((command) =>
      (command.args ?? []).join(" ").includes("t3 serve"),
    );
    expect(serve?.args?.join(" ")).toContain('. "$ENV_FILE"');
    expect(serve?.args?.join(" ")).not.toContain(secrets.anthropicApiKey);
    expect(serve?.env).toBeUndefined();
    expect(SERVE_SCRIPT.indexOf('. "$ENV_FILE"')).toBeLessThan(
      SERVE_SCRIPT.indexOf("nohup t3 serve"),
    );
    expect(SERVE_SCRIPT).toContain(CURSOR_PROVIDER_SETTINGS_SCRIPT);
    expect(SERVE_SCRIPT.indexOf("cursor.desired")).toBeLessThan(
      SERVE_SCRIPT.indexOf("nohup t3 serve"),
    );
    expect(TOOLCHAIN_SCRIPT).not.toContain("cursor-agent");
    expect(SERVE_SCRIPT).not.toContain(secrets.cursorApiKey);
  });

  it("enables the Cursor provider from CURSOR_API_KEY without writing the key into settings", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cursor-settings-"));
    const settingsPath = NodePath.join(home, ".t3", "userdata", "settings.json");
    try {
      NodeFS.mkdirSync(NodePath.join(home, ".t3", "userdata"), { recursive: true });
      NodeFS.writeFileSync(
        settingsPath,
        `${JSON.stringify({ theme: "ocean", providerInstances: { codex: { driver: "codex" } } })}\n`,
      );
      NodeChildProcess.execFileSync(process.execPath, ["-e", CURSOR_PROVIDER_SETTINGS_SCRIPT], {
        env: { ...process.env, HOME: home, CURSOR_API_KEY: "cursor-secret-value" },
      });
      const settings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")) as {
        theme: string;
        providerInstances: {
          cursor: { driver: string; enabled: boolean };
          codex: { driver: string };
        };
      };
      expect(settings).toMatchObject({ theme: "ocean" });
      expect(settings.providerInstances.cursor).toEqual({ driver: "cursor", enabled: true });
      expect(settings.providerInstances).toMatchObject({ codex: { driver: "codex" } });
      expect(NodeFS.readFileSync(settingsPath, "utf8")).not.toContain("cursor-secret-value");
      expect(
        NodeFS.readFileSync(NodePath.join(home, ".config", "t3", "cursor.desired"), "utf8"),
      ).toBe("on\n");
      NodeChildProcess.execFileSync(process.execPath, ["-e", CURSOR_PROVIDER_SETTINGS_SCRIPT], {
        env: { ...process.env, HOME: home, CURSOR_API_KEY: "" },
      });
      expect(JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"))).toMatchObject({
        providerInstances: { cursor: { driver: "cursor", enabled: true } },
      });
      expect(
        NodeFS.readFileSync(NodePath.join(home, ".config", "t3", "cursor.desired"), "utf8"),
      ).toBe("off\n");
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("installs inline when no snapshot is saved, using node 24 first", async () => {
    const sandbox = fakeSandbox();
    sandbox.runCommand = async (params) => {
      sandbox.commands.push(params);
      if (params.args?.[0] === "-f") {
        return { exitCode: 1, stdout: async () => "", stderr: async () => "" };
      }
      return { exitCode: 0, stdout: async () => "vercel", stderr: async () => "" };
    };
    sandbox.snapshot = async () => {
      throw new Error("snapshot unavailable");
    };
    const { provider, created } = harness({ sandbox });
    const seen: string[] = [];
    await provider.create(
      {
        name: "box",
        autoStopInterval: 45,
        onInlineBuild: () => seen.push("inline"),
        onPreparingImage: () => seen.push("preparing"),
      },
      AbortSignal.timeout(1000),
    );
    expect(seen).toContain("inline");
    expect(created.some((params) => params.image === SANDBOX_IMAGES[0])).toBe(true);
    expect(sandbox.files.some((file) => file.path === "/tmp/t3-toolchain.sh")).toBe(true);
  });

  it("reports an expired sandbox and does not delete it until asked", async () => {
    const sandbox = fakeSandbox();
    const api: VercelSandboxApi = {
      async create() {
        return sandbox;
      },
      async get() {
        throw Object.assign(new Error("snapshot_not_found"), { code: "snapshot_not_found" });
      },
      async getOrCreate() {
        return sandbox;
      },
      async list() {
        return (async function* () {
          yield { ...fakeSandbox(), name: "t3-thread", status: "stopped" };
        })();
      },
    };
    const provider = createVercelCloudProvider({
      account,
      secrets: {},
      store: {
        async read() {
          return { account, secrets: {} };
        },
        async write() {},
      },
      api,
    });
    await expect(provider.start("t3-thread", AbortSignal.timeout(1000))).rejects.toBeInstanceOf(
      CloudMachineExpired,
    );
    const deleted = vi.fn();
    sandbox.delete = deleted;
    await provider.destroy("t3-thread", AbortSignal.timeout(1000));
    expect(deleted).not.toHaveBeenCalled();
  });

  it("keeps secrets out of command failures", async () => {
    const sandbox = fakeSandbox();
    sandbox.runCommand = async () => {
      throw new Error(`boom ${account.accessToken} ${secrets.anthropicApiKey}`);
    };
    const { provider } = harness({ sandbox, snapshotId: "snap_tools" });
    await expect(provider.exec("t3-thread", "true", AbortSignal.timeout(1000))).rejects.toThrow(
      /Cloud request failed|\[redacted\]/,
    );
    try {
      await provider.exec("t3-thread", "true", AbortSignal.timeout(1000));
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      expect(message).not.toContain(account.accessToken);
      expect(message).not.toContain(secrets.anthropicApiKey);
      expect(message).not.toContain(secretText);
    }
  });

  it("lists by the app tag and exposes an extra port without dropping the server port", async () => {
    const listed: Record<string, unknown>[] = [];
    const sandbox = fakeSandbox();
    let updated: { ports?: number[] } = {};
    sandbox.update = async (params) => {
      updated = params;
    };
    const api: VercelSandboxApi = {
      async create() {
        return sandbox;
      },
      async get() {
        return sandbox;
      },
      async getOrCreate() {
        return sandbox;
      },
      async list(params) {
        listed.push(params);
        return (async function* () {
          yield {
            ...fakeSandbox(),
            name: "t3-toolchain-abc",
            tags: { role: "toolchain" },
          };
          yield sandbox;
        })();
      },
    };
    const provider = createVercelCloudProvider({
      account,
      secrets: {},
      store: {
        async read() {
          return null;
        },
        async write() {},
      },
      api,
    });
    const machines = await provider.list(AbortSignal.timeout(1000));
    expect(listed[0]).toMatchObject({ tags: { app: "t3" } });
    expect(machines.map((machine) => machine.id)).toEqual(["t3-thread"]);
    const extendTimeout = vi.fn(async () => {});
    sandbox.extendTimeout = extendTimeout;
    Object.assign(sandbox, { status: "stopped" });
    const extend = provider.extend;
    if (!extend) throw new Error("extend is required");
    await extend("t3-thread", AbortSignal.timeout(1000));
    expect(extendTimeout).not.toHaveBeenCalled();
    Object.assign(sandbox, { status: "running" });
    await extend("t3-thread", AbortSignal.timeout(1000));
    expect(extendTimeout).toHaveBeenCalledOnce();
    const expose = provider.expose;
    if (!expose) throw new Error("expose is required");
    const url = await expose("t3-thread", 3000, AbortSignal.timeout(1000));
    expect(url).toBe("https://port-3000.vercel.run");
    expect(updated.ports).toEqual(expect.arrayContaining([SERVER_PORT, 3000]));
  });

  it("runs claude auth login in the sandbox and does not keep the url or the code", async () => {
    const logs: unknown[][] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args));
    const info = vi.spyOn(console, "info").mockImplementation((...args) => logs.push(args));
    const error = vi.spyOn(console, "error").mockImplementation((...args) => logs.push(args));
    try {
      const { provider, sandbox } = harness({ snapshotId: "snap_tools" });
      const signIn = provider.signInClaude;
      const complete = provider.completeClaudeSignIn;
      if (!signIn || !complete) throw new Error("Claude sign-in is required");
      const url = await signIn("t3-thread", AbortSignal.timeout(1000));
      expect(url).toBe("https://claude.com/cai/oauth/authorize?state=login-state-value");
      const command = sandbox.commands.find((entry) => entry.cmd === "/usr/local/bin/claude");
      expect(command).toMatchObject({
        args: ["auth", "login"],
        detached: true,
        stdin: true,
      });
      expect(JSON.stringify(command)).not.toMatch(/CLAUDE_CODE_OAUTH|sk-ant|oauth-token/);
      await expect(complete("t3-thread", "bad-code", AbortSignal.timeout(1000))).rejects.toThrow(
        /^Cloud request failed$/,
      );
      await signIn("t3-thread", AbortSignal.timeout(1000));
      await complete("t3-thread", "one-time-code", AbortSignal.timeout(1000));
      const recorded = JSON.stringify(logs) + JSON.stringify(sandbox.commands);
      expect(recorded).not.toContain("one-time-code");
      expect(recorded).not.toContain("bad-code");
      expect(recorded).not.toContain("login-state-value");
    } finally {
      spy.mockRestore();
      info.mockRestore();
      error.mockRestore();
    }
  });
});
