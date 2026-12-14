import { describe, expect, it, vi } from "vite-plus/test";

import {
  CLOUD_CREDENTIAL_ENV_NAMES,
  injectCloudProviderCredentials,
  resolveCloudProviderInjection,
  type CloudProviderInjection,
} from "./credentials.ts";

const empty = {
  "claude-oauth": null,
  "anthropic-api-key": null,
  "openai-api-key": null,
  "codex-auth-json": null,
  "cursor-api-key": null,
};

describe("cloud provider credential injection", () => {
  it("prefers the Claude OAuth token over an Anthropic API key", () => {
    expect(
      resolveCloudProviderInjection({
        ...empty,
        "claude-oauth": " oauth-token ",
        "anthropic-api-key": "sk-ant",
      }),
    ).toEqual({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-token" },
      codexAuthJson: null,
    });
    expect(
      resolveCloudProviderInjection({
        ...empty,
        "anthropic-api-key": " sk-ant ",
      }),
    ).toEqual({
      env: { ANTHROPIC_API_KEY: "sk-ant" },
      codexAuthJson: null,
    });
  });

  it("builds env and Codex auth.json from what is saved", () => {
    expect(
      resolveCloudProviderInjection({
        ...empty,
        "openai-api-key": "sk-openai",
        "codex-auth-json": '{"tokens":{}}',
        "cursor-api-key": "cursor-key",
      }),
    ).toEqual({
      env: { OPENAI_API_KEY: "sk-openai", CURSOR_API_KEY: "cursor-key" },
      codexAuthJson: '{"tokens":{}}',
    });
  });

  it("injects env and auth.json on create, and leaves nothing when unset", async () => {
    const calls: unknown[] = [];
    const machine = {
      updateEnv: vi.fn(async (_id, update) => {
        calls.push(["env", update]);
      }),
      uploadFile: vi.fn(async (_id, path, contents) => {
        calls.push(["upload", path, contents]);
      }),
      setFilePermissions: vi.fn(async (_id, path, permissions) => {
        calls.push(["chmod", path, permissions]);
      }),
      deleteFile: vi.fn(async (_id, path) => {
        calls.push(["delete", path]);
      }),
      exec: vi.fn(async () => ""),
    };
    const injection: CloudProviderInjection = {
      env: {
        CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth",
        OPENAI_API_KEY: "secret-openai",
        CURSOR_API_KEY: "secret-cursor",
      },
      codexAuthJson: '{"refresh_token":"secret-refresh"}',
    };
    await injectCloudProviderCredentials(machine, "box", injection, new AbortController().signal);
    expect(machine.updateEnv).toHaveBeenCalledWith(
      "box",
      {
        set: injection.env,
        unset: [...CLOUD_CREDENTIAL_ENV_NAMES],
      },
      expect.any(AbortSignal),
    );
    expect(machine.uploadFile).toHaveBeenCalledWith(
      "box",
      ".codex/auth.json",
      '{"refresh_token":"secret-refresh"}',
      expect.any(AbortSignal),
    );
    expect(machine.setFilePermissions).toHaveBeenCalledWith(
      "box",
      ".codex/auth.json",
      { mode: "0600" },
      expect.any(AbortSignal),
    );
    expect(machine.deleteFile).not.toHaveBeenCalled();
    // The inject APIs receive the secrets by design; only logs, labels and argv must not.
    expect(machine.exec).toHaveBeenCalled();
    expect(machine.exec.mock.calls.flat().join(" ")).not.toMatch(/secret-/);

    await injectCloudProviderCredentials(
      machine,
      "box",
      { env: {}, codexAuthJson: null },
      new AbortController().signal,
    );
    expect(machine.updateEnv).toHaveBeenLastCalledWith(
      "box",
      { set: {}, unset: [...CLOUD_CREDENTIAL_ENV_NAMES] },
      expect.any(AbortSignal),
    );
    expect(machine.deleteFile).toHaveBeenCalledWith(
      "box",
      ".codex/auth.json",
      expect.any(AbortSignal),
    );
  });

  it("keeps secrets out of exec argv and out of captured logs", async () => {
    const logs: string[] = [];
    const machine = {
      updateEnv: vi.fn(async () => {}),
      uploadFile: vi.fn(async () => {}),
      setFilePermissions: vi.fn(async () => {}),
      exec: vi.fn(async (_id, command) => {
        logs.push(command);
        return "";
      }),
    };
    await injectCloudProviderCredentials(
      machine,
      "box",
      {
        env: { CLAUDE_CODE_OAUTH_TOKEN: "do-not-log-me" },
        codexAuthJson: null,
      },
      new AbortController().signal,
    );
    expect(logs.join("\n")).not.toMatch(/do-not-log-me/);
    expect(machine.exec.mock.calls[0]?.[1]).not.toMatch(/do-not-log-me|CLAUDE_CODE/);
  });
});
