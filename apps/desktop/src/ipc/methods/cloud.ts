// A decode failure can echo the credential payload, so the public error drops that cause.
// oxlint-disable t3code/require-error-cause, effecttsgo/global-error-in-effect-failure, effecttsgo/global-error-in-effect-catch, effecttsgo/abort-controller-in-effect
import { CloudAccountStatus, CloudCredentialPatch, DesktopCloudCommand } from "@t3tools/contracts";
import { createVercelCloudProvider, SERVE_SCRIPT } from "@t3tools/client-runtime/cloud/vercel";
import { isCloudAccountRequired, isCloudMachineExpired } from "@t3tools/client-runtime/cloud";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopVercelCredentials from "../../app/DesktopVercelCredentials.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

type CredentialServices =
  | FileSystem.FileSystem
  | Path.Path
  | DesktopEnvironment.DesktopEnvironment
  | ElectronSafeStorage.ElectronSafeStorage;

const decodeCredentialPatch = Schema.decodeUnknownEffect(CloudCredentialPatch);
const decodeCloudCommand = Schema.decodeUnknownEffect(DesktopCloudCommand);

let operationAbort: AbortController | null = null;

function publicError(error: unknown): Error {
  if (isCloudAccountRequired(error)) return new Error("Cloud account required");
  if (isCloudMachineExpired(error)) return new Error("Cloud machine expired");
  return new Error("Cloud request failed");
}

const providerFor = Effect.fn("desktop.ipc.cloud.provider")(function* () {
  const context = yield* Effect.context<CredentialServices>();
  const runPromise = Effect.runPromiseWith(context);
  const blob = yield* DesktopVercelCredentials.readVercelCredentials();
  if (!blob?.account) return null;
  const account = blob.account;
  return createVercelCloudProvider({
    account,
    secrets: blob.secrets,
    store: {
      read: () =>
        runPromise(DesktopVercelCredentials.readVercelCredentials()).then((current) =>
          current?.account
            ? {
                account: current.account,
                secrets: current.secrets,
                ...(current.toolchainSnapshotId
                  ? { toolchainSnapshotId: current.toolchainSnapshotId }
                  : {}),
              }
            : null,
        ),
      write: (value) => runPromise(DesktopVercelCredentials.persistVercelBlob(value)),
    },
  });
});

export const cloudAccountStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_ACCOUNT_STATUS_CHANNEL,
  payload: Schema.Void,
  result: CloudAccountStatus,
  handler: Effect.fn("desktop.ipc.cloud.accountStatus")(function* () {
    const blob = yield* DesktopVercelCredentials.readVercelCredentials().pipe(
      Effect.orElseSucceed(() => null),
    );
    return DesktopVercelCredentials.cloudAccountStatus(blob);
  }),
});

const pushCredentials = Effect.fn("desktop.ipc.cloud.pushCredentials")(function* () {
  const provider = yield* providerFor().pipe(Effect.orElseSucceed(() => null));
  if (!provider?.syncCredentials) return;
  const signal = AbortSignal.timeout(90_000);
  const machines = yield* Effect.tryPromise({
    try: () => provider.list(signal),
    catch: () => new Error("Cloud request failed"),
  }).pipe(Effect.orElseSucceed(() => []));
  for (const machine of machines) {
    if (machine.state !== "running") continue;
    yield* Effect.tryPromise({
      try: async () => {
        await provider.syncCredentials!(machine.id, signal);
        await provider.exec(machine.id, SERVE_SCRIPT, signal);
      },
      catch: () => new Error("Cloud request failed"),
    }).pipe(Effect.ignore);
  }
});

export const cloudSaveCredentials = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_SAVE_CREDENTIALS_CHANNEL,
  payload: Schema.Unknown,
  result: CloudAccountStatus,
  handler: Effect.fn("desktop.ipc.cloud.saveCredentials")(function* (raw) {
    const patch = yield* decodeCredentialPatch(raw).pipe(
      Effect.mapError(() => new Error("Invalid cloud credentials")),
    );
    const status = yield* DesktopVercelCredentials.writeVercelCredentials(patch).pipe(
      Effect.mapError(publicError),
    );
    // A running sandbox still has the env it started with. Push the new file and restart t3.
    yield* pushCredentials().pipe(Effect.ignore);
    return status;
  }),
});

export const cloudAbort = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_ABORT_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: () =>
    Effect.sync(() => {
      operationAbort?.abort();
      operationAbort = null;
    }),
});

function emitProgress(
  event: DesktopIpc.DesktopIpcInvokeEvent | undefined,
  phase: "preparing" | "inline",
) {
  if (!event) return;
  Electron.webContents.fromId(event.sender.id)?.send(IpcChannels.CLOUD_PROGRESS_CHANNEL, phase);
}

export const cloudCommand = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_COMMAND_CHANNEL,
  payload: Schema.Unknown,
  result: Schema.Unknown,
  handler: Effect.fn("desktop.ipc.cloud.command")(function* (raw, event) {
    const command = yield* decodeCloudCommand(raw).pipe(
      Effect.mapError(() => new Error("Cloud request failed")),
    );
    const provider = yield* providerFor().pipe(Effect.mapError(publicError));
    if (!provider) return yield* Effect.fail(new Error("Cloud account required"));
    const background =
      command.op === "extend" ||
      command.op === "claude-login-start" ||
      command.op === "claude-login-submit";
    if (!background) {
      operationAbort?.abort();
      operationAbort = new AbortController();
    }
    const signal =
      command.op === "extend"
        ? AbortSignal.timeout(20_000)
        : command.op === "claude-login-start"
          ? AbortSignal.timeout(60_000)
          : command.op === "claude-login-submit"
            ? AbortSignal.timeout(120_000)
            : operationAbort!.signal;
    const run = Effect.tryPromise({
      try: async () => {
        switch (command.op) {
          case "list":
            return await provider.list(signal);
          case "create":
            return await provider.create(
              {
                name: command.name,
                autoStopInterval: command.autoStopInterval,
                ...(command.threadId ? { threadId: command.threadId } : {}),
                ...(command.project ? { project: command.project } : {}),
                onPreparingImage: () => emitProgress(event, "preparing"),
                onInlineBuild: () => emitProgress(event, "inline"),
              },
              signal,
            );
          case "status":
            return await provider.status(command.id, signal);
          case "start":
            await provider.start(command.id, signal);
            return null;
          case "stop":
            await provider.stop(command.id, signal);
            return null;
          case "destroy":
            await provider.destroy(command.id, signal);
            return null;
          case "exec":
            return await provider.exec(command.id, command.command, signal);
          case "connection":
            return await provider.getConnection(command.id, command.port, signal);
          case "expose":
            if (!provider.expose) throw new Error("Port exposure unavailable");
            return await provider.expose(command.id, command.port, signal);
          case "extend":
            await provider.extend?.(command.id, signal);
            return null;
          case "claude-login-start":
            if (!provider.signInClaude) throw new Error("Cloud request failed");
            return await provider.signInClaude(command.id, signal);
          case "claude-login-submit":
            if (!provider.completeClaudeSignIn) throw new Error("Cloud request failed");
            await provider.completeClaudeSignIn(command.id, command.code, signal);
            return null;
        }
      },
      catch: publicError,
    });
    return yield* run;
  }),
});
