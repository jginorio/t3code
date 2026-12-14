import { describe, expect, it } from "vite-plus/test";

import {
  formatProviderEnv,
  parseProviderEnv,
  providerCommandEnv,
  redactSecrets,
} from "./credentials.ts";

const secrets = {
  anthropicApiKey: "sk-ant-secret-value",
  openaiApiKey: "sk-openai-secret-value",
  cursorApiKey: "cursor-secret-value",
  codexAuthJson: '{"token":"codex-file-secret"}',
};

describe("provider credentials", () => {
  it("injects the Anthropic API key and never a Claude subscription token", () => {
    const env = providerCommandEnv(secrets);
    expect(env.ANTHROPIC_API_KEY).toBe(secrets.anthropicApiKey);
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(env.OPENAI_API_KEY).toBe(secrets.openaiApiKey);
    expect(env.CODEX_API_KEY).toBe(secrets.openaiApiKey);
    expect(env.CURSOR_API_KEY).toBe(secrets.cursorApiKey);
    expect(JSON.stringify(env)).not.toContain("codex-file-secret");
    expect(JSON.stringify(env)).not.toMatch(/oauth/i);
    const file = formatProviderEnv(env);
    expect(parseProviderEnv(file)).toEqual(env);
    expect(file).not.toMatch(/oauth/i);
  });

  it("strips secrets and drops pairing material", () => {
    const text = redactSecrets(`failed with ${secrets.anthropicApiKey} and bearer abc`, [
      secrets.anthropicApiKey,
    ]);
    expect(text).toBe("Cloud request failed");
    expect(redactSecrets(`token ${secrets.cursorApiKey}`, [secrets.cursorApiKey])).toBe(
      "token [redacted]",
    );
  });
});
