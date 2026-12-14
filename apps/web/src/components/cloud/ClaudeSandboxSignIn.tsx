import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { startClaudeSandboxLogin, submitClaudeSandboxLogin } from "~/connection/cloudMachines";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/**
 * Runs `claude auth login` in the sandbox and opens Anthropic's URL here.
 * The one-time code is written to that process and then discarded.
 */
export function ClaudeSandboxSignIn(props: {
  readonly machineId: string;
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
}) {
  const gt = useGT();
  const [phase, setPhase] = useState<"idle" | "starting" | "code" | "submitting" | "error">("idle");
  const [code, setCode] = useState("");
  const canRefresh = useAtomValue(
    serverEnvironment.refreshProviders.permissionAtom(props.environmentId),
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "Refresh provider status",
  });

  const start = async () => {
    setPhase("starting");
    setCode("");
    let opened = false;
    try {
      const url = await startClaudeSandboxLogin(props.machineId);
      opened = (await window.desktopBridge?.openExternal(url)) === true;
    } catch {
      opened = false;
    }
    setPhase(opened ? "code" : "error");
  };

  const submit = async () => {
    const value = code.trim();
    setCode("");
    if (!value) {
      setPhase("code");
      return;
    }
    setPhase("submitting");
    try {
      await submitClaudeSandboxLogin(props.machineId, value);
      if (canRefresh) {
        await refreshProviders({
          environmentId: props.environmentId,
          input: {
            ...(props.instanceId ? { instanceId: props.instanceId } : {}),
            refreshModels: true,
          },
        });
      }
      setPhase("idle");
    } catch {
      setPhase("error");
    }
  };

  return (
    <div className="flex max-w-full flex-wrap items-center gap-1.5">
      {phase === "code" || phase === "submitting" ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Input
            aria-label={gt`Code from Claude`}
            value={code}
            spellCheck={false}
            autoComplete="off"
            size="sm"
            onChange={(event) => setCode(event.target.value)}
            disabled={phase === "submitting"}
          />
          <Button size="xs" type="submit" disabled={phase === "submitting" || code.trim() === ""}>
            {gt`Submit code`}
          </Button>
        </form>
      ) : (
        <Button
          size="xs"
          variant="outline"
          disabled={phase === "starting"}
          onClick={() => void start()}
        >
          {phase === "starting" ? gt`Opening Claude...` : gt`Sign in to Claude in this sandbox`}
        </Button>
      )}
      {phase === "error" ? (
        <span className="text-destructive">
          <T>Claude sign-in did not finish.</T>
        </span>
      ) : phase === "code" ? (
        <span className="text-muted-foreground">
          <T>Paste the code Claude shows. T3 does not save it.</T>
        </span>
      ) : null}
    </div>
  );
}
