/** Saved Vercel account. The access token is never written to logs or command arguments. */
export interface VercelAccount {
  readonly accessToken: string;
  readonly teamId: string;
  readonly projectId: string;
}

/**
 * Optional CLI credentials injected into a sandbox. Empty strings are treated as unset.
 * Claude subscription sign-in is not stored here. It runs inside the sandbox.
 */
export interface CloudProviderSecrets {
  readonly anthropicApiKey?: string;
  readonly openaiApiKey?: string;
  readonly codexAuthJson?: string;
  readonly cursorApiKey?: string;
}

export interface StoredCloudCredentials {
  readonly account: VercelAccount;
  readonly secrets: CloudProviderSecrets;
  readonly toolchainSnapshotId?: string;
}

const EMPTY_SECRETS: CloudProviderSecrets = {};

export function secretPresence(secrets: CloudProviderSecrets) {
  return {
    anthropicApiKey: Boolean(secrets.anthropicApiKey?.trim()),
    openaiApiKey: Boolean(secrets.openaiApiKey?.trim()),
    codexAuthJson: Boolean(secrets.codexAuthJson?.trim()),
    cursorApiKey: Boolean(secrets.cursorApiKey?.trim()),
  };
}

/**
 * Claude Code reads `ANTHROPIC_API_KEY`. Subscription sign-in stays inside the sandbox.
 * Codex logs in with `CODEX_API_KEY` (the OpenAI key is copied there) or `~/.codex/auth.json`.
 */
export function providerCommandEnv(secrets: CloudProviderSecrets): Record<string, string> {
  const env: Record<string, string> = {};
  const anthropic = secrets.anthropicApiKey?.trim();
  if (anthropic) env.ANTHROPIC_API_KEY = anthropic;
  const openai = secrets.openaiApiKey?.trim();
  if (openai) {
    env.OPENAI_API_KEY = openai;
    env.CODEX_API_KEY = openai;
  }
  const cursor = secrets.cursorApiKey?.trim();
  if (cursor) env.CURSOR_API_KEY = cursor;
  return env;
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Shell assignments the sandbox server sources before `t3 serve`. Values stay out of argv. */
export function formatProviderEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${quoteShell(value)}`)
    .join("\n");
}

/** Reads the file `formatProviderEnv` writes. This is the environment `t3 serve` inherits. */
export function parseProviderEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (!line) continue;
    const split = line.indexOf("=");
    if (split <= 0) continue;
    const key = line.slice(0, split);
    const raw = line.slice(split + 1);
    if (!(raw.startsWith("'") && raw.endsWith("'"))) continue;
    env[key] = raw.slice(1, -1).replaceAll("'\\''", "'");
  }
  return env;
}

export function secretValues(secrets: CloudProviderSecrets, account?: VercelAccount): string[] {
  return [
    account?.accessToken,
    secrets.anthropicApiKey,
    secrets.openaiApiKey,
    secrets.codexAuthJson,
    secrets.cursorApiKey,
  ].flatMap((value) => {
    const trimmed = value?.trim();
    return trimmed && trimmed.length >= 6 ? [trimmed] : [];
  });
}

/** Replaces saved secrets in text that might be shown. Pairing material is dropped entirely. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length < 6) continue;
    redacted = redacted.split(secret).join("[redacted]");
  }
  if (/pairing|credential|authorization|bearer |sk-|ghp_|eyJ/iu.test(redacted)) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- error code matched by the desktop bridge, not UI copy
    return "Cloud request failed";
  }
  return redacted.slice(0, 300);
}

export function publicCloudError(error: unknown, secrets: readonly string[]): Error {
  const message = error instanceof Error ? error.message : "Cloud request failed";
  const redacted = redactSecrets(message, secrets);
  return new Error(
    redacted === message && message.length < 300 ? message : redacted || "Cloud request failed",
  );
}

export function emptySecrets(): CloudProviderSecrets {
  return EMPTY_SECRETS;
}
