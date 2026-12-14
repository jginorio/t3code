// oxlint-disable-next-line effecttsgo/node-builtin-import -- hashes a thread id; Effect Crypto is a service.
import * as NodeCrypto from "node:crypto";

import { Sandbox } from "@vercel/sandbox";

import {
  formatProviderEnv,
  providerCommandEnv,
  publicCloudError,
  secretValues,
  type CloudProviderSecrets,
  type StoredCloudCredentials,
  type VercelAccount,
} from "./credentials.ts";
import { readClaudeAuthLoginUrl } from "./claudeLogin.ts";
import { CloudMachineExpired, isCloudMachineExpired } from "./errors.ts";
import type { CloudCreateInput, CloudMachine, CloudMachineProvider } from "./provider.ts";
import {
  MAX_EXPOSED_PORTS,
  SANDBOX_IMAGES,
  SERVER_PORT,
  TOOLCHAIN_MARKER,
  TOOLCHAIN_SCRIPT,
} from "./vercelBootstrap.ts";

export { SERVE_SCRIPT } from "./vercelBootstrap.ts";

/** Hobby sessions last 45 minutes. Pro and Enterprise last 24 hours. Extend while the thread is open. */
const SESSION_TIMEOUT_MS = 45 * 60 * 1000;
const EXTEND_TIMEOUT_MS = 10 * 60 * 1000;
const TOOLCHAIN_NAME_PREFIX = "t3-toolchain-";
let toolchainSerial = 0;
const APP_TAG = "t3";

export interface VercelCommandResult {
  readonly exitCode: number | null;
  stdout(): Promise<string>;
  stderr(): Promise<string>;
  logs?(opts?: {
    signal?: AbortSignal;
  }): AsyncIterable<{ readonly stream: string; readonly data: string }>;
  writeStdin?(data: string, opts?: { abortSignal?: AbortSignal }): Promise<void>;
  wait?(opts?: { signal?: AbortSignal }): Promise<{ exitCode: number }>;
  kill?(signal?: string, opts?: { abortSignal?: AbortSignal }): Promise<void>;
}

export interface VercelCommandParams {
  readonly cmd: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly sudo?: boolean;
  readonly detached?: boolean;
  readonly stdin?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface VercelFile {
  readonly path: string;
  readonly content: Buffer | string;
  readonly mode?: number;
}

export interface VercelSandboxHandle {
  readonly name: string;
  readonly status: string;
  readonly tags: Readonly<Record<string, string>>;
  domain(port: number): string;
  runCommand(params: VercelCommandParams): Promise<VercelCommandResult>;
  writeFiles(files: readonly VercelFile[], opts?: { signal?: AbortSignal }): Promise<void>;
  stop(opts?: { signal?: AbortSignal }): Promise<unknown>;
  delete(opts?: { signal?: AbortSignal }): Promise<void>;
  extendTimeout(duration: number, opts?: { signal?: AbortSignal }): Promise<void>;
  update(
    params: { ports?: number[]; tags?: Record<string, string> },
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
  snapshot(opts?: { expiration?: number; signal?: AbortSignal }): Promise<{ snapshotId: string }>;
  createUser?(username: string, opts?: { signal?: AbortSignal }): Promise<VercelSandboxHandle>;
  getDefaultUser?(opts?: { signal?: AbortSignal }): Promise<{ username: string }>;
}

export interface VercelListedSandbox {
  readonly name: string;
  readonly status?: string;
  readonly tags?: Readonly<Record<string, string>>;
}

export interface VercelSandboxApi {
  create(params: Record<string, unknown>): Promise<VercelSandboxHandle>;
  get(params: Record<string, unknown>): Promise<VercelSandboxHandle>;
  /**
   * Used when a named sandbox's snapshot is gone. The SDK deletes that name and
   * creates a fresh sandbox; there is no public delete-by-name.
   */
  getOrCreate(params: Record<string, unknown>): Promise<VercelSandboxHandle>;
  list(params: Record<string, unknown>): Promise<AsyncIterable<VercelListedSandbox>>;
}

export interface VercelCredentialStore {
  read(): Promise<StoredCloudCredentials | null>;
  write(value: StoredCloudCredentials): Promise<void>;
}

export function sandboxNameForThread(threadId: string): string {
  return `t3-${NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 32)}`;
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "";
  return String(error.code);
}

function isSnapshotMissing(error: unknown): boolean {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  return code === "snapshot_not_found" || /snapshot_not_found/i.test(message);
}

function isAlreadyExists(error: unknown): boolean {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  return code === "conflict" || /already exists/i.test(message);
}

function isImageRejected(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /image|runtime/i.test(message);
}

function mapState(status: string | undefined): CloudMachine["state"] {
  switch (status) {
    case "running":
      return "running";
    case "pending":
      return "starting";
    case "stopping":
    case "snapshotting":
      return "stopping";
    case "stopped":
      return "stopped";
    default:
      return "error";
  }
}

function machineFrom(record: {
  readonly name: string;
  readonly status?: string;
  readonly tags?: Readonly<Record<string, string>>;
}): CloudMachine {
  const threadId = record.tags?.thread;
  const project = record.tags?.project;
  return {
    id: record.name,
    name: record.name,
    state: mapState(record.status),
    ...(threadId ? { threadId } : {}),
    ...(project ? { project } : {}),
  };
}

function authParams(account: VercelAccount, signal?: AbortSignal) {
  return {
    token: account.accessToken,
    teamId: account.teamId,
    projectId: account.projectId,
    ...(signal ? { signal } : {}),
  };
}

async function commandText(result: VercelCommandResult): Promise<string> {
  return (await result.stdout()).trim();
}

async function runChecked(
  sandbox: VercelSandboxHandle,
  params: VercelCommandParams,
  secrets: readonly string[],
): Promise<string> {
  let result: VercelCommandResult;
  try {
    result = await sandbox.runCommand(params);
  } catch (error) {
    throw publicCloudError(error, secrets);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Command failed (${result.exitCode ?? "unknown"})`);
  }
  return commandText(result);
}

interface SdkSandbox {
  readonly name: string;
  readonly status: string;
  readonly tags?: Record<string, string>;
  domain(port: number): string;
  runCommand(params: {
    cmd: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    sudo?: boolean;
    detached?: boolean;
    stdin?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<VercelCommandResult>;
  writeFiles(files: VercelFile[], opts?: { signal?: AbortSignal }): Promise<void>;
  stop(opts?: { signal?: AbortSignal }): Promise<unknown>;
  delete(opts?: { signal?: AbortSignal }): Promise<void>;
  extendTimeout(duration: number, opts?: { signal?: AbortSignal }): Promise<void>;
  update(
    params: { ports?: number[]; tags?: Record<string, string> },
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
  snapshot(opts?: { expiration?: number; signal?: AbortSignal }): Promise<{ snapshotId: string }>;
  createUser?(username: string, opts?: { signal?: AbortSignal }): Promise<SdkSandbox>;
  getDefaultUser?(opts?: { signal?: AbortSignal }): Promise<{ username: string }>;
}

function adaptSandbox(sandbox: SdkSandbox): VercelSandboxHandle {
  return {
    name: sandbox.name,
    status: sandbox.status,
    tags: sandbox.tags ?? {},
    domain: (port) => sandbox.domain(port),
    runCommand: (params) =>
      sandbox.runCommand({
        cmd: params.cmd,
        ...(params.args ? { args: [...params.args] } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.env ? { env: { ...params.env } } : {}),
        ...(params.sudo ? { sudo: true } : {}),
        ...(params.detached ? { detached: true } : {}),
        ...(params.stdin ? { stdin: true } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      }),
    writeFiles: (files, opts) => sandbox.writeFiles([...files], opts),
    stop: (opts) => sandbox.stop(opts),
    delete: (opts) => sandbox.delete(opts),
    extendTimeout: (duration, opts) => sandbox.extendTimeout(duration, opts),
    update: (params, opts) => sandbox.update(params, opts),
    snapshot: async (opts) => ({ snapshotId: (await sandbox.snapshot(opts)).snapshotId }),
    ...(sandbox.getDefaultUser ? { getDefaultUser: (opts) => sandbox.getDefaultUser!(opts) } : {}),
    ...(sandbox.createUser
      ? {
          createUser: async (username: string, opts?: { signal?: AbortSignal }) =>
            adaptSandbox(await sandbox.createUser!(username, opts)),
        }
      : {}),
  };
}

function realApi(): VercelSandboxApi {
  const asHandle = (sandbox: unknown) => adaptSandbox(sandbox as SdkSandbox);
  return {
    create: async (params) => asHandle(await Sandbox.create(params as never)),
    get: async (params) => asHandle(await Sandbox.get(params as never)),
    getOrCreate: async (params) => asHandle(await Sandbox.getOrCreate(params as never)),
    list: async (params) =>
      Sandbox.list(params as never) as Promise<AsyncIterable<VercelListedSandbox>>,
  };
}

async function collect(listed: AsyncIterable<VercelListedSandbox>): Promise<VercelListedSandbox[]> {
  const records: VercelListedSandbox[] = [];
  for await (const record of listed) records.push(record);
  return records;
}

/**
 * Persistent sandboxes snapshot the filesystem when a session stops. Processes do not survive.
 * The next open boots a new session from that snapshot and starts `t3` again. If the snapshot
 * is gone, the machine is expired: Vercel cannot resume a stopped VM without one.
 */
export function createVercelCloudProvider(input: {
  readonly account: VercelAccount;
  readonly secrets: CloudProviderSecrets;
  readonly store: VercelCredentialStore;
  readonly api?: VercelSandboxApi;
}): CloudMachineProvider {
  const api = input.api ?? realApi();
  const secrets = secretValues(input.secrets, input.account);
  const commandEnv = providerCommandEnv(input.secrets);
  const expired = new Set<string>();
  const claudeLogins = new Map<string, VercelCommandResult>();

  const fail = (error: unknown): never => {
    if (isSnapshotMissing(error)) throw new CloudMachineExpired();
    throw publicCloudError(error, secrets);
  };

  const get = async (name: string, resume: boolean, signal: AbortSignal) => {
    try {
      return await api.get({ ...authParams(input.account, signal), name, resume });
    } catch (error) {
      if (isSnapshotMissing(error)) {
        expired.add(name);
        throw new CloudMachineExpired();
      }
      return fail(error);
    }
  };

  const installToolchain = async (sandbox: VercelSandboxHandle, signal: AbortSignal) => {
    await sandbox.writeFiles(
      [{ path: "/tmp/t3-toolchain.sh", content: TOOLCHAIN_SCRIPT, mode: 0o755 }],
      { signal },
    );
    await runChecked(
      sandbox,
      { cmd: "bash", args: ["/tmp/t3-toolchain.sh"], sudo: true, signal },
      secrets,
    );
  };

  const ensureUser = async (sandbox: VercelSandboxHandle, signal: AbortSignal) => {
    const username = sandbox.getDefaultUser
      ? (await sandbox.getDefaultUser({ signal })).username
      : await runChecked(sandbox, { cmd: "id", args: ["-un"], signal }, secrets);
    if (username !== "root") return sandbox;
    if (!sandbox.createUser) return sandbox;
    return sandbox.createUser("t3", { signal });
  };

  const sandboxHome = async (sandbox: VercelSandboxHandle, signal: AbortSignal) => {
    const username = sandbox.getDefaultUser
      ? (await sandbox.getDefaultUser({ signal })).username
      : await runChecked(sandbox, { cmd: "id", args: ["-un"], signal }, secrets);
    if (username === "root") await ensureUser(sandbox, signal);
    const reportedHome =
      username === "root"
        ? "/home/t3"
        : await runChecked(
            sandbox,
            { cmd: "bash", args: ["-c", 'printf %s "$HOME"'], signal },
            secrets,
          );
    const home = /^\/[A-Za-z0-9._/-]+$/.test(reportedHome) ? reportedHome : "/tmp";
    const ownerName = /^[a-z_][a-z0-9_-]{0,31}$/.test(username) ? username : "t3";
    const owner = username === "root" ? "t3:t3" : ownerName;
    return { home, owner };
  };

  const writeProviderEnv = async (sandbox: VercelSandboxHandle, signal: AbortSignal) => {
    const { home, owner } = await sandboxHome(sandbox, signal);
    const directory = `${home}/.config/t3`;
    await runChecked(sandbox, { cmd: "mkdir", args: ["-p", directory], signal }, secrets);
    await sandbox.writeFiles(
      [
        {
          path: `${directory}/provider.env`,
          content: `${formatProviderEnv(commandEnv)}\n`,
          mode: 0o600,
        },
      ],
      { signal },
    );
    await runChecked(
      sandbox,
      {
        cmd: "bash",
        args: [
          "-c",
          `chown ${owner} ${directory}/provider.env && chmod 600 ${directory}/provider.env`,
        ],
        signal,
      },
      secrets,
    );
  };

  const writeCodexAuth = async (sandbox: VercelSandboxHandle, signal: AbortSignal) => {
    const authJson = input.secrets.codexAuthJson?.trim();
    if (!authJson) return;
    const { home, owner } = await sandboxHome(sandbox, signal);
    await runChecked(
      sandbox,
      { cmd: "mkdir", args: ["-p", `${home}/.codex`], sudo: true, signal },
      secrets,
    );
    await sandbox.writeFiles(
      [{ path: `${home}/.codex/auth.json`, content: authJson, mode: 0o600 }],
      {
        signal,
      },
    );
    await runChecked(
      sandbox,
      {
        cmd: "bash",
        args: ["-c", `chown -R ${owner} ${home}/.codex && chmod 600 ${home}/.codex/auth.json`],
        sudo: true,
        signal,
      },
      secrets,
    );
  };

  const rememberSnapshot = async (snapshotId: string) => {
    const current = await input.store.read();
    if (!current) return;
    await input.store.write({ ...current, toolchainSnapshotId: snapshotId });
  };

  const buildToolchainSnapshot = async (signal: AbortSignal): Promise<string | null> => {
    const saved = (await input.store.read())?.toolchainSnapshotId;
    if (saved) return saved;
    let builder: VercelSandboxHandle | null = null;
    try {
      builder = await createWithImage({
        name: `${TOOLCHAIN_NAME_PREFIX}${(toolchainSerial += 1).toString(36)}`,
        persistent: false,
        ports: [],
        tags: { role: "toolchain" },
        signal,
      });
      await installToolchain(builder, signal);
      const snap = await builder.snapshot({ expiration: 0, signal });
      await rememberSnapshot(snap.snapshotId);
      await builder.delete({ signal }).catch(() => undefined);
      return snap.snapshotId;
    } catch (error) {
      if (builder) await builder.delete({ signal }).catch(() => undefined);
      if (signal.aborted) throw error;
      return null;
    }
  };

  async function createWithImage(params: Record<string, unknown>): Promise<VercelSandboxHandle> {
    let last: unknown;
    for (const image of SANDBOX_IMAGES) {
      try {
        return await api.create({
          ...authParams(input.account, params.signal as AbortSignal | undefined),
          image,
          architecture: "amd64",
          resources: { vcpus: 2 },
          timeout: SESSION_TIMEOUT_MS,
          persistent: true,
          snapshotExpiration: 30 * 24 * 60 * 60 * 1000,
          keepLastSnapshots: { count: 1 },
          ...params,
        });
      } catch (error) {
        last = error;
        if (!isImageRejected(error)) break;
      }
    }
    return fail(last);
  }

  const createSandbox = async (
    spec: CloudCreateInput,
    signal: AbortSignal,
  ): Promise<VercelSandboxHandle> => {
    const threadId = spec.threadId ?? spec.name;
    const name = spec.threadId ? sandboxNameForThread(spec.threadId) : spec.name;
    const tags: Record<string, string> = {
      app: APP_TAG,
      thread: threadId.slice(0, 200),
      ports: String(SERVER_PORT),
      ...(spec.project ? { project: spec.project.slice(0, 80) } : {}),
    };
    const snapshotId = await buildToolchainSnapshot(signal);
    const base = {
      ...authParams(input.account, signal),
      name,
      ports: [SERVER_PORT],
      resources: { vcpus: 2 },
      timeout: SESSION_TIMEOUT_MS,
      persistent: true,
      env: commandEnv,
      tags,
      snapshotExpiration: 30 * 24 * 60 * 60 * 1000,
      keepLastSnapshots: { count: 1 },
      signal,
    };
    try {
      if (snapshotId) {
        try {
          return await api.create({ ...base, source: { type: "snapshot", snapshotId } });
        } catch (error) {
          if (!isSnapshotMissing(error)) throw error;
          await input.store.read().then(async (current) => {
            if (!current) return;
            const { toolchainSnapshotId: _dropped, ...rest } = current;
            await input.store.write(rest);
          });
          spec.onInlineBuild?.();
          const created = await createWithImage({
            name,
            ports: [SERVER_PORT],
            env: commandEnv,
            tags,
            signal,
          });
          await installToolchain(created, signal);
          return created;
        }
      }
      spec.onPreparingImage?.();
      spec.onInlineBuild?.();
      const created = await createWithImage({
        name,
        ports: [SERVER_PORT],
        env: commandEnv,
        tags,
        signal,
      });
      await installToolchain(created, signal);
      return created;
    } catch (error) {
      // A missing snapshot leaves the name reserved. getOrCreate drops that name
      // and creates the replacement. A name that still has a snapshot is resumed.
      if (isSnapshotMissing(error)) {
        return api.getOrCreate({
          ...base,
          image: SANDBOX_IMAGES[0],
          architecture: "amd64",
        });
      }
      if (isAlreadyExists(error)) return get(name, false, signal);
      return fail(error);
    }
  };

  return {
    id: "vercel",
    async list(signal) {
      try {
        const records = await collect(
          await api.list({ ...authParams(input.account, signal), tags: { app: APP_TAG } }),
        );
        return records
          .filter((record) => !record.name.startsWith(TOOLCHAIN_NAME_PREFIX))
          .map((record) =>
            expired.has(record.name)
              ? { ...machineFrom(record), state: "expired" as const }
              : machineFrom(record),
          );
      } catch (error) {
        return fail(error);
      }
    },
    async create(spec, signal) {
      const sandbox = await createSandbox(spec, signal);
      await writeProviderEnv(sandbox, signal);
      await writeCodexAuth(sandbox, signal);
      const ready = await runChecked(
        sandbox,
        { cmd: "test", args: ["-f", TOOLCHAIN_MARKER], sudo: true, signal },
        secrets,
      ).then(
        () => true,
        () => false,
      );
      if (!ready) {
        spec.onInlineBuild?.();
        await installToolchain(sandbox, signal);
      }
      return {
        ...machineFrom({ name: sandbox.name, status: "running", tags: sandbox.tags }),
        state: "running",
      };
    },
    async status(id, signal) {
      if (expired.has(id)) {
        return { id, name: id, state: "expired" };
      }
      const sandbox = await get(id, false, signal);
      return machineFrom({ name: sandbox.name, status: sandbox.status, tags: sandbox.tags });
    },
    async start(id, signal) {
      const sandbox = await get(id, true, signal);
      await writeProviderEnv(sandbox, signal);
      await writeCodexAuth(sandbox, signal);
    },
    async syncCredentials(id, signal) {
      const sandbox = await get(id, true, signal);
      await writeProviderEnv(sandbox, signal);
      await writeCodexAuth(sandbox, signal);
    },
    async stop(id, signal) {
      const sandbox = await get(id, false, signal);
      try {
        await sandbox.stop({ signal });
      } catch (error) {
        return fail(error);
      }
    },
    async destroy(id, signal) {
      expired.delete(id);
      try {
        const sandbox = await api.get({
          ...authParams(input.account, signal),
          name: id,
          resume: false,
        });
        await sandbox.delete({ signal });
      } catch (error) {
        if (errorCode(error) === "not_found" || isSnapshotMissing(error)) return;
        return fail(error);
      }
    },
    async exec(id, command, signal) {
      const sandbox = await get(id, true, signal);
      try {
        // No command env here. A partial env replaces HOME, and a background
        // `t3 serve` does not keep the command env after this shell exits.
        const result = await sandbox.runCommand({
          cmd: "bash",
          args: ["-c", command],
          signal,
        });
        if (result.exitCode !== 0)
          throw new Error(`Command failed (${result.exitCode ?? "unknown"})`);
        return await result.stdout();
      } catch (error) {
        if (isCloudMachineExpired(error)) throw error;
        if (isSnapshotMissing(error)) {
          expired.add(id);
          throw new CloudMachineExpired();
        }
        throw publicCloudError(error, secrets);
      }
    },
    async getConnection(id, port, signal) {
      const sandbox = await get(id, false, signal);
      signal.throwIfAborted();
      try {
        return sandbox.domain(port);
      } catch (error) {
        return fail(error);
      }
    },
    async expose(id, port, signal) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
      const sandbox = await get(id, true, signal);
      const current = (sandbox.tags.ports ?? String(SERVER_PORT))
        .split(",")
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value));
      const ports = [...new Set([SERVER_PORT, ...current, port])].slice(0, MAX_EXPOSED_PORTS);
      if (!ports.includes(port)) throw new Error("Too many exposed ports");
      try {
        await sandbox.update(
          { ports, tags: { ...sandbox.tags, ports: ports.join(",") } },
          { signal },
        );
        return sandbox.domain(port);
      } catch (error) {
        return fail(error);
      }
    },
    async signInClaude(id, signal) {
      const previous = claudeLogins.get(id);
      claudeLogins.delete(id);
      await previous?.kill?.("SIGTERM", { abortSignal: signal }).catch(() => undefined);
      const sandbox = await get(id, true, signal);
      let command: VercelCommandResult;
      try {
        command = await sandbox.runCommand({
          cmd: "/usr/local/bin/claude",
          args: ["auth", "login"],
          detached: true,
          stdin: true,
          timeoutMs: 10 * 60 * 1000,
          signal,
        });
      } catch {
        throw new Error("Cloud request failed");
      }
      claudeLogins.set(id, command);
      if (!command.logs) {
        claudeLogins.delete(id);
        throw new Error("Cloud request failed");
      }
      const url = await readClaudeAuthLoginUrl(command.logs({ signal }), signal).catch(() => null);
      if (!url) {
        claudeLogins.delete(id);
        await command.kill?.("SIGTERM").catch(() => undefined);
        throw new Error("Cloud request failed");
      }
      return url;
    },
    async completeClaudeSignIn(id, code, signal) {
      const command = claudeLogins.get(id);
      const submitted = code.trim();
      if (!command?.writeStdin || !command.wait || !submitted || submitted.length > 400) {
        throw new Error("Cloud request failed");
      }
      try {
        await command.writeStdin(`${submitted}\n`, { abortSignal: signal });
        const finished = await command.wait({ signal });
        if (finished.exitCode !== 0) throw new Error("Cloud request failed");
      } catch (error) {
        await command.kill?.("SIGTERM").catch(() => undefined);
        if (error instanceof Error && error.message === "Cloud request failed") throw error;
        // The caught error can quote the one-time code, so it is not kept as the cause.
        // oxlint-disable-next-line preserve-caught-error
        throw new Error("Cloud request failed");
      } finally {
        claudeLogins.delete(id);
      }
    },
    async extend(id, signal) {
      const sandbox = await get(id, false, signal);
      if (sandbox.status !== "running") return;
      try {
        await sandbox.extendTimeout(EXTEND_TIMEOUT_MS, { signal });
      } catch (error) {
        if (isSnapshotMissing(error)) {
          expired.add(id);
          throw new CloudMachineExpired();
        }
        // Past the plan cap (45 minutes on Hobby, 24 hours on Pro and Enterprise) this rejects.
      }
    },
  };
}
