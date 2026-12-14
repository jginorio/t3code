import {
  CloudAccountStatus,
  CloudCredentialPatch,
  type CloudProviderSecretPresence,
} from "@t3tools/contracts";
import {
  emptySecrets,
  secretPresence,
  type CloudProviderSecrets,
  type StoredCloudCredentials,
  type VercelAccount,
} from "@t3tools/client-runtime/cloud";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const SECRET_KEYS = [
  "anthropicApiKey",
  "openaiApiKey",
  "codexAuthJson",
  "cursorApiKey",
] as const satisfies readonly (keyof CloudProviderSecrets)[];

const StoredSecrets = Schema.Struct({
  // Older files may still contain a Claude subscription token. It is dropped on read.
  claudeCodeOauthToken: Schema.optionalKey(Schema.String),
  anthropicApiKey: Schema.optionalKey(Schema.String),
  openaiApiKey: Schema.optionalKey(Schema.String),
  codexAuthJson: Schema.optionalKey(Schema.String),
  cursorApiKey: Schema.optionalKey(Schema.String),
});

const StoredBlob = Schema.Struct({
  account: Schema.optionalKey(
    Schema.Struct({
      accessToken: Schema.String,
      teamId: Schema.String,
      projectId: Schema.String,
    }),
  ),
  secrets: StoredSecrets,
  toolchainSnapshotId: Schema.optionalKey(Schema.String),
});
type StoredBlob = typeof StoredBlob.Type;

const EncryptedFile = Schema.Struct({
  version: Schema.Literal(1),
  encrypted: Schema.String,
});

export interface DesktopVercelBlob {
  readonly account: VercelAccount | null;
  readonly secrets: CloudProviderSecrets;
  readonly toolchainSnapshotId?: string;
}

const EncryptedFileJson = Schema.fromJsonString(EncryptedFile);
const decodeEncryptedFile = Schema.decodeEffect(EncryptedFileJson);
const encodeEncryptedFile = Schema.encodeEffect(EncryptedFileJson);
const StoredBlobJson = Schema.fromJsonString(StoredBlob);
const decodeStoredBlob = Schema.decodeEffect(StoredBlobJson);
const encodeStoredBlob = Schema.encodeEffect(StoredBlobJson);

class DesktopCloudCredentialsError extends Schema.TaggedError<DesktopCloudCredentialsError>()(
  "DesktopCloudCredentialsError",
  {
    reason: Schema.Literals(["unreadable", "refused"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "refused"
      ? "Cloud credentials could not be saved"
      : "Cloud request failed";
  }
}

const unreadable = (cause: unknown) =>
  new DesktopCloudCredentialsError({ reason: "unreadable", cause });
const refused = (cause?: unknown) =>
  new DesktopCloudCredentialsError(
    cause === undefined ? { reason: "refused" } : { reason: "refused", cause },
  );
const dropCause = (reason: "unreadable" | "refused") => () =>
  new DesktopCloudCredentialsError({ reason });

const credentialsPath = Effect.gen(function* () {
  const env = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  return path.join(env.stateDir, "vercel-cloud.json");
});

function presentAccount(account: VercelAccount | undefined): VercelAccount | null {
  if (!account) return null;
  const accessToken = account.accessToken.trim();
  const teamId = account.teamId.trim();
  const projectId = account.projectId.trim();
  if (!accessToken || !teamId || !projectId) return null;
  return { accessToken, teamId, projectId };
}

export function cloudAccountStatus(blob: DesktopVercelBlob | null): CloudAccountStatus {
  const secrets: CloudProviderSecretPresence = secretPresence(blob?.secrets ?? emptySecrets());
  return { configured: blob?.account !== null && blob?.account !== undefined, secrets };
}

export const readVercelCredentials = Effect.fn("DesktopVercelCredentials.read")(function* () {
  const file = yield* credentialsPath;
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file).pipe(Effect.mapError(unreadable)))) return null;
  const text = yield* fs.readFileString(file).pipe(Effect.mapError(unreadable));
  const encrypted = yield* decodeEncryptedFile(text).pipe(Effect.mapError(unreadable));
  const bytes = yield* Effect.fromResult(Base64.decode(encrypted.encrypted)).pipe(
    Effect.mapError(unreadable),
  );
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const json = yield* safeStorage.decryptString(bytes).pipe(Effect.mapError(unreadable));
  // The decode error quotes the plaintext, which holds the token, so the cause is dropped.
  const stored = yield* decodeStoredBlob(json).pipe(Effect.mapError(dropCause("unreadable")));
  const account = presentAccount(stored.account);
  const { claudeCodeOauthToken: legacyClaudeToken, ...secrets } = stored.secrets;
  if (legacyClaudeToken && account) {
    yield* persistBlob({
      account,
      secrets,
      ...(stored.toolchainSnapshotId ? { toolchainSnapshotId: stored.toolchainSnapshotId } : {}),
    }).pipe(Effect.ignore);
  }
  return {
    account,
    secrets,
    ...(stored.toolchainSnapshotId ? { toolchainSnapshotId: stored.toolchainSnapshotId } : {}),
  } satisfies DesktopVercelBlob;
});

function mergeSecrets(
  current: CloudProviderSecrets,
  patch: CloudCredentialPatch["secrets"],
): CloudProviderSecrets {
  if (!patch) return current;
  const next: Record<string, string | undefined> = { ...current };
  for (const key of SECRET_KEYS) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null || value.trim() === "") delete next[key];
    else next[key] = value;
  }
  return next;
}

function hasSecret(secrets: CloudProviderSecrets) {
  return SECRET_KEYS.some((key) => Boolean(secrets[key]?.trim()));
}

export const writeVercelCredentials = Effect.fn("DesktopVercelCredentials.write")(function* (
  patch: CloudCredentialPatch,
) {
  const current = yield* readVercelCredentials().pipe(Effect.orElseSucceed(() => null));
  const account =
    patch.account === null
      ? null
      : patch.account
        ? presentAccount(patch.account)
        : (current?.account ?? null);
  if (patch.account && account === null) return yield* refused();
  const next: DesktopVercelBlob = {
    account,
    secrets: mergeSecrets(current?.secrets ?? emptySecrets(), patch.secrets),
    ...(current?.toolchainSnapshotId ? { toolchainSnapshotId: current.toolchainSnapshotId } : {}),
  };
  if (next.account === null && !hasSecret(next.secrets) && !next.toolchainSnapshotId) {
    yield* removeCredentialsFile;
  } else {
    yield* persistBlob(next);
  }
  return cloudAccountStatus(next);
});

/** Writes the driver's blob as given, so a cleared toolchain snapshot id stays cleared. */
export const persistVercelBlob = Effect.fn("DesktopVercelCredentials.persist")(function* (
  value: StoredCloudCredentials,
) {
  const account = presentAccount(value.account);
  if (!account) return yield* refused();
  yield* persistBlob({
    account,
    secrets: value.secrets,
    ...(value.toolchainSnapshotId ? { toolchainSnapshotId: value.toolchainSnapshotId } : {}),
  });
});

const persistBlob = Effect.fn("DesktopVercelCredentials.persistBlob")(function* (
  blob: DesktopVercelBlob,
) {
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const available = yield* safeStorage.isEncryptionAvailable.pipe(Effect.mapError(refused));
  if (!available) return yield* refused();
  const stored: StoredBlob = {
    ...(blob.account ? { account: blob.account } : {}),
    secrets: blob.secrets,
    ...(blob.toolchainSnapshotId ? { toolchainSnapshotId: blob.toolchainSnapshotId } : {}),
  };
  // The encode error quotes the plaintext, which holds the token, so the cause is dropped.
  const json = yield* encodeStoredBlob(stored).pipe(Effect.mapError(dropCause("refused")));
  const encrypted = Base64.encode(
    yield* safeStorage.encryptString(json).pipe(Effect.mapError(refused)),
  );
  const body = yield* encodeEncryptedFile({
    version: 1,
    encrypted,
  }).pipe(Effect.mapError(refused));
  const file = yield* credentialsPath;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.mapError(refused));
  const temporary = `${file}.tmp`;
  yield* fs.writeFileString(temporary, body).pipe(Effect.mapError(refused));
  yield* fs.rename(temporary, file).pipe(Effect.mapError(refused));
});

const removeCredentialsFile = Effect.gen(function* () {
  const file = yield* credentialsPath;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(file).pipe(Effect.ignore);
});
