import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  CLOUD_CREDENTIAL_KINDS,
  cloudCredentialStatus,
  resolveCloudProviderInjection,
  type CloudCredentialKind,
  type CloudCredentialStatus,
  type CloudProviderInjection,
  type StoredCloudCredentials,
} from "@t3tools/client-runtime/cloud";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export class DesktopCloudCredentialsError extends Schema.TaggedError<DesktopCloudCredentialsError>()(
  "DesktopCloudCredentialsError",
  {
    operation: Schema.Literals(["key storage"]),
  },
) {
  override get message() {
    return "Cloud provider credential storage failed.";
  }
}

const isKind = (value: unknown): value is CloudCredentialKind =>
  typeof value === "string" && (CLOUD_CREDENTIAL_KINDS as readonly string[]).includes(value);

export class DesktopCloudCredentials extends Context.Service<
  DesktopCloudCredentials,
  {
    readonly status: Effect.Effect<CloudCredentialStatus, DesktopCloudCredentialsError>;
    readonly injection: Effect.Effect<CloudProviderInjection, DesktopCloudCredentialsError>;
    readonly write: (
      kind: unknown,
      value: unknown,
    ) => Effect.Effect<void, DesktopCloudCredentialsError>;
  }
>()("@t3tools/desktop/app/DesktopCloudCredentials") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const storageContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const lock = yield* Semaphore.make(1);
  const storageError = () => new DesktopCloudCredentialsError({ operation: "key storage" });

  const fileFor = (kind: CloudCredentialKind) =>
    path.join(environment.stateDir, `cloud-credential-${kind}.enc`);

  const requireEncryption = Effect.gen(function* () {
    if (!(yield* safeStorage.isEncryptionAvailable)) return yield* storageError();
    if (environment.platform === "linux") {
      const backend = Option.getOrNull(yield* safeStorage.selectedStorageBackend);
      if (!backend || backend === "basic_text" || backend === "unknown") {
        return yield* storageError();
      }
    }
  });

  const readKind = Effect.fn("DesktopCloudCredentials.readKind")(function* (
    kind: CloudCredentialKind,
  ) {
    const encoded = yield* fs.readFileString(fileFor(kind)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (encoded === null) return null;
    yield* requireEncryption;
    return yield* safeStorage.decryptString(yield* Effect.fromResult(Base64.decode(encoded)));
  }, Effect.mapError(storageError));

  const readAll = Effect.gen(function* () {
    const stored = {
      "claude-oauth": yield* readKind("claude-oauth"),
      "anthropic-api-key": yield* readKind("anthropic-api-key"),
      "openai-api-key": yield* readKind("openai-api-key"),
      "codex-auth-json": yield* readKind("codex-auth-json"),
      "cursor-api-key": yield* readKind("cursor-api-key"),
    } satisfies StoredCloudCredentials;
    return stored;
  }).pipe(lock.withPermits(1));

  const write = Effect.fn("DesktopCloudCredentials.write")(
    function* (kind: unknown, value: unknown) {
      if (!isKind(kind)) return yield* storageError();
      const filePath = fileFor(kind);
      if (value === null) return yield* fs.remove(filePath, { force: true });
      if (typeof value !== "string" || !value.trim()) return yield* storageError();
      yield* requireEncryption;
      const contents = Base64.encode(yield* safeStorage.encryptString(value));
      yield* writeFileStringAtomically({ filePath, contents }).pipe(Effect.provide(storageContext));
    },
    Effect.mapError(storageError),
    lock.withPermits(1),
  );

  return DesktopCloudCredentials.of({
    status: readAll.pipe(Effect.map(cloudCredentialStatus)),
    injection: readAll.pipe(Effect.map(resolveCloudProviderInjection)),
    write,
  });
});

export const layer = Layer.effect(DesktopCloudCredentials, make);
