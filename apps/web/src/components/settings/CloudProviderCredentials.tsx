import type { CloudCredentialKind, CloudCredentialStatus } from "@t3tools/client-runtime/cloud";
import { EMPTY_CLOUD_CREDENTIAL_STATUS } from "@t3tools/client-runtime/cloud";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import {
  cloudProviderCredentialsAvailable,
  readCloudProviderCredentialStatus,
  writeCloudProviderCredential,
} from "~/connection/cloudMachines";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ITEM_ROW_CLASSNAME } from "./itemRows";

function credentialCopy(
  kind: CloudCredentialKind,
  gt: ReturnType<typeof useGT>,
): { readonly label: string; readonly hint: string; readonly file?: boolean } {
  switch (kind) {
    case "claude-oauth":
      return {
        label: gt`Claude Code OAuth token`,
        hint: gt`CLAUDE_CODE_OAUTH_TOKEN from claude setup-token. Wins over an API key when both are set.`,
      };
    case "anthropic-api-key":
      return {
        label: gt`Anthropic API key`,
        hint: gt`ANTHROPIC_API_KEY. Used only when no OAuth token is saved.`,
      };
    case "openai-api-key":
      return {
        label: gt`Codex API key`,
        hint: gt`OPENAI_API_KEY for Codex.`,
      };
    case "codex-auth-json":
      return {
        label: gt`Codex ChatGPT login`,
        hint: gt`Import ~/.codex/auth.json from a machine where you already signed in with ChatGPT.`,
        file: true,
      };
    case "cursor-api-key":
      return {
        label: gt`Grok Build / Cursor API key`,
        hint: gt`CURSOR_API_KEY.`,
      };
  }
}

const CREDENTIAL_KINDS: readonly CloudCredentialKind[] = [
  "claude-oauth",
  "anthropic-api-key",
  "openai-api-key",
  "codex-auth-json",
  "cursor-api-key",
];

export function CloudProviderCredentialsView(props: {
  readonly available: boolean;
  readonly status: CloudCredentialStatus;
  readonly busy: boolean;
  readonly onSave: (kind: CloudCredentialKind, value: string) => void | Promise<void>;
  readonly onClear: (kind: CloudCredentialKind) => void | Promise<void>;
}) {
  const gt = useGT();
  const [drafts, setDrafts] = useState<Partial<Record<CloudCredentialKind, string>>>({});

  if (!props.available) {
    return (
      <div className={`${ITEM_ROW_CLASSNAME} space-y-1`} data-provider-credentials="unavailable">
        <h3 className="text-sm font-medium">
          <T>Provider credentials</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>
            Saving provider credentials for cloud sandboxes is only available in the desktop app.
          </T>
        </p>
      </div>
    );
  }

  return (
    <div className={`${ITEM_ROW_CLASSNAME} space-y-3`} data-provider-credentials="ready">
      <div>
        <h3 className="text-sm font-medium">
          <T>Provider credentials</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          <T>
            Optional. New cloud sandboxes start signed in with these. Values are stored on this
            device and never shown again after you save.
          </T>
        </p>
      </div>
      <ul className="space-y-3">
        {CREDENTIAL_KINDS.map((kind) => {
          const row = credentialCopy(kind, gt);
          const configured = props.status[kind];
          const draft = drafts[kind] ?? "";
          return (
            <li key={kind} className="space-y-1.5" data-credential={kind}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-xs font-medium">{row.label}</span>
                <span className="text-xs text-muted-foreground">
                  {configured ? gt`Configured` : gt`Not configured`}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">{row.hint}</p>
              <div className="flex flex-wrap items-center gap-2">
                {row.file ? (
                  <Input
                    size="sm"
                    type="file"
                    accept="application/json,.json"
                    aria-label={row.label}
                    disabled={props.busy}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      if (!file) return;
                      void file.text().then((text) => {
                        if (!text.trim()) return;
                        void props.onSave(kind, text);
                      });
                    }}
                  />
                ) : (
                  <>
                    <Input
                      size="sm"
                      type="password"
                      autoComplete="off"
                      aria-label={row.label}
                      placeholder={configured ? gt`Replace saved value` : gt`Paste value`}
                      disabled={props.busy}
                      value={draft}
                      onChange={(event) =>
                        setDrafts((current) => ({ ...current, [kind]: event.target.value }))
                      }
                    />
                    <Button
                      size="sm"
                      disabled={props.busy || !draft.trim()}
                      onClick={() => {
                        const value = draft.trim();
                        if (!value) return;
                        void Promise.resolve(props.onSave(kind, value)).then(() =>
                          setDrafts((current) => ({ ...current, [kind]: "" })),
                        );
                      }}
                    >
                      <T>Save</T>
                    </Button>
                  </>
                )}
                {configured ? (
                  <Button
                    size="sm"
                    variant="ghost-destructive"
                    disabled={props.busy}
                    onClick={() => void props.onClear(kind)}
                  >
                    <T>Clear</T>
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function CloudProviderCredentials({ busy }: { readonly busy: boolean }) {
  const available = cloudProviderCredentialsAvailable();
  const [status, setStatus] = useState<CloudCredentialStatus>(EMPTY_CLOUD_CREDENTIAL_STATUS);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads which credentials are saved from the desktop host.
  useEffect(() => {
    if (!available) return;
    void readCloudProviderCredentialStatus()
      .then(setStatus)
      .catch(() => setStatus(EMPTY_CLOUD_CREDENTIAL_STATUS));
  }, [available]);

  const refresh = () =>
    readCloudProviderCredentialStatus()
      .then(setStatus)
      .catch(() => setStatus(EMPTY_CLOUD_CREDENTIAL_STATUS));

  return (
    <CloudProviderCredentialsView
      available={available}
      status={status}
      busy={busy}
      onSave={async (kind, value) => {
        await writeCloudProviderCredential(kind, value);
        await refresh();
      }}
      onClear={async (kind) => {
        await writeCloudProviderCredential(kind, null);
        await refresh();
      }}
    />
  );
}
