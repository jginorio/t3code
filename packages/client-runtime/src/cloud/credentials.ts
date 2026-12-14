/**
 * Provider logins injected into a cloud sandbox. Claude Code reads CLAUDE_CODE_OAUTH_TOKEN (from
 * `claude setup-token`) or ANTHROPIC_API_KEY; Codex reads OPENAI_API_KEY and ~/.codex/auth.json;
 * Grok Build / Cursor reads CURSOR_API_KEY. Verified against each CLI's authentication docs.
 */

export const CLOUD_CREDENTIAL_KINDS = [
  "claude-oauth",
  "anthropic-api-key",
  "openai-api-key",
  "codex-auth-json",
  "cursor-api-key",
] as const;

export type CloudCredentialKind = (typeof CLOUD_CREDENTIAL_KINDS)[number];

export type CloudCredentialStatus = Readonly<Record<CloudCredentialKind, boolean>>;

export const EMPTY_CLOUD_CREDENTIAL_STATUS: CloudCredentialStatus = {
  "claude-oauth": false,
  "anthropic-api-key": false,
  "openai-api-key": false,
  "codex-auth-json": false,
  "cursor-api-key": false,
};

/** Env names that may be set or cleared on a sandbox for provider sign-in. */
export const CLOUD_CREDENTIAL_ENV_NAMES = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CURSOR_API_KEY",
] as const;

export type CloudCredentialEnvName = (typeof CLOUD_CREDENTIAL_ENV_NAMES)[number];

/** What a sandbox needs before its providers can start signed in. */
export interface CloudProviderInjection {
  readonly env: Readonly<Record<string, string>>;
  readonly codexAuthJson: string | null;
}

export interface StoredCloudCredentials {
  readonly "claude-oauth": string | null;
  readonly "anthropic-api-key": string | null;
  readonly "openai-api-key": string | null;
  readonly "codex-auth-json": string | null;
  readonly "cursor-api-key": string | null;
}

/** OAuth wins over an Anthropic API key when both are saved. */
export function resolveCloudProviderInjection(
  stored: StoredCloudCredentials,
): CloudProviderInjection {
  const env: Record<string, string> = {};
  const oauth = stored["claude-oauth"]?.trim();
  const anthropic = stored["anthropic-api-key"]?.trim();
  if (oauth) env.CLAUDE_CODE_OAUTH_TOKEN = oauth;
  else if (anthropic) env.ANTHROPIC_API_KEY = anthropic;
  const openai = stored["openai-api-key"]?.trim();
  if (openai) env.OPENAI_API_KEY = openai;
  const cursor = stored["cursor-api-key"]?.trim();
  if (cursor) env.CURSOR_API_KEY = cursor;
  const auth = stored["codex-auth-json"]?.trim();
  return { env, codexAuthJson: auth ? auth : null };
}

export function cloudCredentialStatus(stored: StoredCloudCredentials): CloudCredentialStatus {
  return {
    "claude-oauth": Boolean(stored["claude-oauth"]?.trim()),
    "anthropic-api-key": Boolean(stored["anthropic-api-key"]?.trim()),
    "openai-api-key": Boolean(stored["openai-api-key"]?.trim()),
    "codex-auth-json": Boolean(stored["codex-auth-json"]?.trim()),
    "cursor-api-key": Boolean(stored["cursor-api-key"]?.trim()),
  };
}

function injectionHasSecrets(injection: CloudProviderInjection) {
  return Object.keys(injection.env).length > 0 || injection.codexAuthJson !== null;
}

/** Path of Codex's ChatGPT login cache inside the sandbox home. */
const CODEX_AUTH_JSON_PATH = ".codex/auth.json";

/**
 * Applies saved provider credentials to a running sandbox: daemon env for new processes, Codex
 * auth.json via the toolbox file API, and a restart of `t3 serve` when it was already up so it
 * inherits the new env. Secrets never go on a command line.
 */
export async function injectCloudProviderCredentials(
  machine: {
    updateEnv(
      id: string,
      update: {
        readonly set: Readonly<Record<string, string>>;
        readonly unset: ReadonlyArray<string>;
      },
      signal: AbortSignal,
    ): Promise<void>;
    uploadFile(id: string, path: string, contents: string, signal: AbortSignal): Promise<void>;
    setFilePermissions(
      id: string,
      path: string,
      permissions: { readonly mode: string; readonly owner?: string },
      signal: AbortSignal,
    ): Promise<void>;
    deleteFile?(id: string, path: string, signal: AbortSignal): Promise<void>;
    exec(id: string, command: string, signal: AbortSignal): Promise<string>;
  },
  id: string,
  injection: CloudProviderInjection,
  signal: AbortSignal,
) {
  const set: Record<string, string> = { ...injection.env };
  await machine.updateEnv(id, { set, unset: [...CLOUD_CREDENTIAL_ENV_NAMES] }, signal);
  signal.throwIfAborted();
  if (injection.codexAuthJson !== null) {
    await machine.uploadFile(id, CODEX_AUTH_JSON_PATH, injection.codexAuthJson, signal);
    signal.throwIfAborted();
    // Upload runs as the sandbox user, so ownership is already correct; mode 600 keeps the login private.
    await machine.setFilePermissions(id, CODEX_AUTH_JSON_PATH, { mode: "0600" }, signal);
  } else if (machine.deleteFile) {
    await machine.deleteFile(id, CODEX_AUTH_JSON_PATH, signal).catch(() => undefined);
  }
  signal.throwIfAborted();
  if (!injectionHasSecrets(injection)) return;
  // A server that was already up still has its old environment; stop it so bootstrap starts a new one.
  await machine
    .exec(
      id,
      `if curl -fsS --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment >/dev/null 2>&1; then pkill -f 't3 serve --host 0.0.0.0 --port 3773' || true; fi`,
      signal,
    )
    .catch(() => undefined);
}
