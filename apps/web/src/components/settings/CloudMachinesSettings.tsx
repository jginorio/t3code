import type { CloudMachine } from "@t3tools/client-runtime/cloud";
import type { CloudAccountStatus, CloudCredentialPatch } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import {
  cloudMachines,
  readCloudAccountStatus,
  saveCloudCredentials,
} from "~/connection/cloudMachines";
import { parseCloudIdleMinutes, parseCloudPort } from "~/connection/cloudThreads.logic";
import { useCloudIdleMinutes, useCloudMachinesSnapshot } from "~/state/cloudThreads";
import { cloudMachineStates, cloudPhaseLabels } from "../cloud/cloudLabels";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const EMPTY_PRESENCE: CloudAccountStatus["secrets"] = {
  anthropicApiKey: false,
  openaiApiKey: false,
  codexAuthJson: false,
  cursorApiKey: false,
};

export function CloudMachinesSettings() {
  const snapshot = useCloudMachinesSnapshot();
  const [account, setAccount] = useState<CloudAccountStatus>({
    configured: false,
    secrets: EMPTY_PRESENCE,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads whether a Vercel account is saved, an external system
  useEffect(() => {
    let cancelled = false;
    void readCloudAccountStatus().then((status) => {
      if (!cancelled) setAccount(status);
    });
    if (cloudMachines.getSnapshot().phase === "idle") void cloudMachines.refresh();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <CloudMachinesSettingsView snapshot={snapshot} account={account} onAccountChange={setAccount} />
  );
}

function CloudMachinesSettingsView(props: {
  readonly snapshot: ReturnType<typeof cloudMachines.getSnapshot>;
  readonly account: CloudAccountStatus;
  readonly onAccountChange: (status: CloudAccountStatus) => void;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { phase, machines, expiredIds } = props.snapshot;
  const busy = phase !== "idle" && phase !== "failed";
  const label = phase in cloudPhaseLabels ? cloudPhaseLabels[phase] : cloudPhaseLabels.loading;

  return (
    <SettingsSection
      {...searchableSetting("cloud-machines")}
      description={gt`Cloud sandboxes run in your Vercel account. Tokens stay on this device.`}
      headerAction={
        busy ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner size="sm" />
            <span role="status">{m(label)}</span>
            <Button size="sm" variant="outline" onClick={() => cloudMachines.cancel()}>
              <T>Cancel</T>
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => void cloudMachines.refresh()}>
            <T>Refresh</T>
          </Button>
        )
      }
    >
      <AccountForm
        account={props.account}
        busy={busy}
        onSaved={(status) => {
          props.onAccountChange(status);
          void cloudMachines.refresh();
        }}
      />
      <p className={`${ITEM_ROW_CLASSNAME} text-xs text-muted-foreground`}>
        <T>
          Start a cloud sandbox from a new thread by choosing Cloud in the composer. Each cloud
          thread gets its own sandbox. A Vercel URL is public; pairing is what keeps other people
          out.
        </T>
      </p>
      <IdleTimeoutField />
      {machines.length === 0 && phase === "idle" ? (
        <p className={`${ITEM_ROW_CLASSNAME} text-xs text-muted-foreground`}>
          <T>No cloud machines yet.</T>
        </p>
      ) : null}
      {machines.map((machine) => (
        <MachineRow
          key={machine.id}
          machine={machine}
          expired={machine.state === "expired" || expiredIds.includes(machine.id)}
          busy={busy}
        />
      ))}
    </SettingsSection>
  );
}

function IdleTimeoutField() {
  const gt = useGT();
  const [minutes, setMinutes] = useCloudIdleMinutes();
  const [text, setText] = useState(String(minutes));
  return (
    <div className={`${ITEM_ROW_CLASSNAME} space-y-1`}>
      <Label htmlFor="cloud-idle-minutes">{gt`Session length (minutes)`}</Label>
      <Input
        id="cloud-idle-minutes"
        value={text}
        inputMode="numeric"
        className="max-w-32"
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          const parsed = parseCloudIdleMinutes(text);
          if (parsed === null) {
            setText(String(minutes));
            return;
          }
          setMinutes(parsed);
          setText(String(parsed));
        }}
      />
      <p className="text-xs text-muted-foreground">
        <T>
          While a cloud thread is open, the session is extended. Hobby plans cap a session at 45
          minutes. Pro and Enterprise cap it at 24 hours. When that ends, the filesystem snapshot is
          what the next open boots from. If the snapshot is gone, start a new sandbox.
        </T>
      </p>
    </div>
  );
}

function AccountForm(props: {
  readonly account: CloudAccountStatus;
  readonly busy: boolean;
  readonly onSaved: (status: CloudAccountStatus) => void;
}) {
  const gt = useGT();
  const [accessToken, setAccessToken] = useState("");
  const [teamId, setTeamId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [anthropic, setAnthropic] = useState("");
  const [openai, setOpenai] = useState("");
  const [codexAuth, setCodexAuth] = useState("");
  const [cursor, setCursor] = useState("");
  const [error, setError] = useState<string | null>(null);
  const saved = props.account.configured;
  const secrets = props.account.secrets;

  const save = async () => {
    setError(null);
    const replacingAccount = !saved || accessToken !== "" || teamId !== "" || projectId !== "";
    if (replacingAccount && (!accessToken.trim() || !teamId.trim() || !projectId.trim())) {
      setError(gt`Access token, team ID, and project ID are required.`);
      return;
    }
    const patch: CloudCredentialPatch = {
      ...(replacingAccount
        ? {
            account: {
              accessToken: accessToken.trim(),
              teamId: teamId.trim(),
              projectId: projectId.trim(),
            },
          }
        : {}),
      secrets: {
        ...(anthropic.trim() ? { anthropicApiKey: anthropic } : {}),
        ...(openai.trim() ? { openaiApiKey: openai } : {}),
        ...(codexAuth.trim() ? { codexAuthJson: codexAuth } : {}),
        ...(cursor.trim() ? { cursorApiKey: cursor } : {}),
      },
    };
    try {
      const status = await saveCloudCredentials(patch);
      setAccessToken("");
      setTeamId("");
      setProjectId("");
      setAnthropic("");
      setOpenai("");
      setCodexAuth("");
      setCursor("");
      props.onSaved(status);
    } catch {
      setError(gt`Cloud credentials could not be saved.`);
    }
  };

  const clearSecret = async (key: keyof CloudAccountStatus["secrets"]) => {
    setError(null);
    try {
      props.onSaved(await saveCloudCredentials({ secrets: { [key]: null } }));
    } catch {
      setError(gt`Cloud credentials could not be saved.`);
    }
  };

  const clearAccount = async () => {
    setError(null);
    try {
      props.onSaved(await saveCloudCredentials({ account: null }));
    } catch {
      setError(gt`Cloud credentials could not be saved.`);
    }
  };

  return (
    <div className={`${ITEM_ROW_CLASSNAME} space-y-3`}>
      <SecretField
        id="vercel-access-token"
        label={gt`Vercel access token`}
        value={accessToken}
        placeholder={saved ? gt`Saved` : ""}
        onChange={setAccessToken}
      />
      <SecretField
        id="vercel-team-id"
        label={gt`Team ID`}
        value={teamId}
        placeholder={saved ? gt`Saved` : ""}
        onChange={setTeamId}
      />
      <SecretField
        id="vercel-project-id"
        label={gt`Project ID`}
        value={projectId}
        placeholder={saved ? gt`Saved` : ""}
        onChange={setProjectId}
      />
      <SecretField
        id="anthropic-api-key"
        label={gt`Anthropic API key`}
        value={anthropic}
        placeholder={secrets.anthropicApiKey ? gt`Saved` : gt`Optional`}
        onChange={setAnthropic}
        {...(secrets.anthropicApiKey ? { onClear: () => void clearSecret("anthropicApiKey") } : {})}
      />
      <SecretField
        id="openai-api-key"
        label={gt`OpenAI API key`}
        value={openai}
        placeholder={secrets.openaiApiKey ? gt`Saved` : gt`Optional`}
        onChange={setOpenai}
        {...(secrets.openaiApiKey ? { onClear: () => void clearSecret("openaiApiKey") } : {})}
      />
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="codex-auth-json">{gt`Codex auth.json`}</Label>
          {secrets.codexAuthJson ? (
            <Button size="xs" variant="ghost" onClick={() => void clearSecret("codexAuthJson")}>
              <T>Remove</T>
            </Button>
          ) : null}
        </div>
        <Textarea
          id="codex-auth-json"
          value={codexAuth}
          placeholder={secrets.codexAuthJson ? gt`Saved` : gt`Optional ~/.codex/auth.json contents`}
          onChange={(event) => setCodexAuth(event.target.value)}
          spellCheck={false}
          rows={3}
        />
        <p className="text-xs text-muted-foreground">
          <T>Paste your own Codex login. Don't use a shared auth.json.</T>
        </p>
      </div>
      <SecretField
        id="cursor-api-key"
        label={gt`Cursor API key`}
        value={cursor}
        placeholder={secrets.cursorApiKey ? gt`Saved` : gt`Optional`}
        onChange={setCursor}
        {...(secrets.cursorApiKey ? { onClear: () => void clearSecret("cursorApiKey") } : {})}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={props.busy} onClick={() => void save()}>
          <T>Save</T>
        </Button>
        {saved ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={props.busy}
            onClick={() => void clearAccount()}
          >
            <T>Remove Vercel account</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function SecretField(props: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly placeholder: string;
  readonly onChange: (value: string) => void;
  readonly onClear?: () => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={props.id}>{props.label}</Label>
        {props.onClear ? (
          <Button size="xs" variant="ghost" onClick={props.onClear}>
            <T>Remove</T>
          </Button>
        ) : null}
      </div>
      <Input
        id={props.id}
        type="password"
        autoComplete="off"
        value={props.value}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </div>
  );
}

function MachineRow(props: {
  readonly machine: CloudMachine;
  readonly expired: boolean;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [portText, setPortText] = useState("3000");
  const [confirming, setConfirming] = useState(false);
  const state = props.expired ? "expired" : props.machine.state;
  return (
    <div className={`${ITEM_ROW_CLASSNAME} flex flex-wrap items-center gap-2 text-sm`}>
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{props.machine.name}</div>
        <div className="text-xs text-muted-foreground">{m(cloudMachineStates[state])}</div>
      </div>
      <Input
        aria-label={gt`Preview port`}
        value={portText}
        inputMode="numeric"
        className="w-20"
        onChange={(event) => setPortText(event.target.value)}
      />
      <Button
        size="sm"
        variant="outline"
        disabled={props.busy}
        onClick={() => {
          const port = parseCloudPort(portText);
          if (port !== null) void cloudMachines.preview(props.machine.id, port);
        }}
      >
        <T>Preview</T>
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={props.busy}
        onClick={() => void cloudMachines.stop(props.machine.id)}
      >
        <T>Stop</T>
      </Button>
      {confirming ? (
        <Button
          size="sm"
          variant="destructive"
          disabled={props.busy}
          onClick={() => {
            setConfirming(false);
            void cloudMachines.destroy(props.machine.id);
          }}
        >
          <T>Destroy</T>
        </Button>
      ) : (
        <Button size="sm" variant="ghost" disabled={props.busy} onClick={() => setConfirming(true)}>
          <T>Destroy…</T>
        </Button>
      )}
    </div>
  );
}
