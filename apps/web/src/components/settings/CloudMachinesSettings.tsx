import type { CloudMachine } from "@t3tools/client-runtime/cloud";
import { AuthEnvironmentMaintainScope, type EnvironmentId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { cloudMachines } from "~/connection/cloudMachines";
import { readEnvironmentScope } from "~/state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const machineStates = {
  running: msg("Running"),
  stopped: msg("Stopped"),
  paused: msg("Paused"),
  starting: msg("Starting"),
  stopping: msg("Stopping"),
  error: msg("Error"),
};

const progress = {
  loading: msg("Loading…"),
  creating: msg("Creating…"),
  preparing: msg("Preparing environment image…"),
  starting: msg("Starting…"),
  connecting: msg("Connecting…"),
  pairing: msg("Pairing…"),
  stopping: msg("Stopping…"),
  destroying: msg("Destroying machine…"),
  preview: msg("Opening preview…"),
  desktop: msg("Opening desktop…"),
  forward: msg("Forwarding port…"),
};

export function CloudMachinesSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { configured, machines, phase, forwards } = useSyncExternalStore(
    cloudMachines.subscribe,
    cloudMachines.getSnapshot,
  );
  const busy = phase !== "idle" && phase !== "failed";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Check the desktop key and refresh Daytona when opening settings.
  useEffect(() => {
    if (cloudMachines.getSnapshot().phase === "idle") void cloudMachines.refresh();
  }, []);

  const confirmDestroy = async ({ id, name }: CloudMachine) => {
    const confirmed = await requestConfirmDialog(
      gt`Destroy ${{ name }}? This permanently deletes the machine and all its files.`,
      { variant: "destructive", initialFocus: "cancel" },
    );
    if (confirmed && readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope)) {
      void cloudMachines.destroy(id);
    }
  };

  return (
    <SettingsSection
      {...searchableSetting("cloud-machines")}
      description={gt`Run Linux machines in your Daytona account. Your API key is saved on this device.`}
      headerAction={
        busy ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner size="sm" />
            <span role="status">{m(progress[phase])}</span>
            <Button size="sm" variant="outline" onClick={() => cloudMachines.cancel()}>
              <T>Cancel</T>
            </Button>
          </div>
        ) : configured || phase === "failed" ? (
          <Button size="sm" variant="outline" onClick={() => void cloudMachines.refresh()}>
            <T>Refresh</T>
          </Button>
        ) : null
      }
    >
      {phase === "failed" ? (
        <div role="alert" className={`${ITEM_ROW_CLASSNAME} text-xs text-destructive`}>
          <T>Daytona request failed. Check your API key and try again.</T>
        </div>
      ) : null}
      {configured ? (
        <>
          <CreateMachineForm busy={busy} />
          <p className={`${ITEM_ROW_CLASSNAME} text-xs text-muted-foreground`}>
            <T>
              The first machine builds its environment image, which takes several minutes. Add the{" "}
              <code>write:snapshots</code> permission to your API key to cache the image for faster
              launches after that.
            </T>
          </p>
          {machines.length === 0 && phase === "idle" ? (
            <p className={`${ITEM_ROW_CLASSNAME} text-xs text-muted-foreground`}>
              <T>No cloud machines yet.</T>
            </p>
          ) : null}
          {machines.map((machine) => (
            <MachineRow
              key={machine.id}
              machine={machine}
              localPort={forwards[machine.id]}
              busy={busy}
              onDestroy={() => void confirmDestroy(machine)}
            />
          ))}
          <div
            className={`${ITEM_ROW_CLASSNAME} flex items-center justify-between gap-2 text-xs text-muted-foreground`}
          >
            <T>Removing the key won't stop running machines.</T>
            <Button
              size="sm"
              variant="ghost-destructive"
              disabled={busy}
              onClick={() => void cloudMachines.saveKey(null)}
            >
              <T>Remove key</T>
            </Button>
          </div>
        </>
      ) : (
        <DaytonaKeyForm busy={busy} />
      )}
    </SettingsSection>
  );
}

function DaytonaKeyForm({ busy }: { readonly busy: boolean }) {
  const gt = useGT();
  const [key, setKey] = useState("");
  return (
    <form
      className={`${ITEM_ROW_CLASSNAME} flex items-center gap-2`}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !key.trim()) return;
        void cloudMachines.saveKey(key.trim());
        setKey("");
      }}
    >
      <Input
        size="sm"
        type="password"
        autoComplete="off"
        aria-label={gt`Daytona API key`}
        placeholder={gt`Daytona API key`}
        disabled={busy}
        value={key}
        onChange={(event) => setKey(event.target.value)}
      />
      <Button size="sm" type="submit" disabled={busy || !key.trim()}>
        <T>Save</T>
      </Button>
    </form>
  );
}

function CreateMachineForm({ busy }: { readonly busy: boolean }) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [minutes, setMinutes] = useState("30");
  const interval = Number(minutes);
  const canCreate = !busy && name.trim() !== "" && Number.isSafeInteger(interval) && interval > 0;
  return (
    <form
      className={`${ITEM_ROW_CLASSNAME} flex flex-wrap items-center gap-2`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!canCreate) return;
        void cloudMachines.create(name.trim(), interval);
        setName("");
      }}
    >
      <div className="min-w-32 flex-1">
        <Input
          size="sm"
          aria-label={gt`Machine name`}
          placeholder={gt`Machine name`}
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <Label>
        <T>Idle timeout (min)</T>
        <span className="w-20">
          <Input
            size="sm"
            type="number"
            required
            min={1}
            value={minutes}
            disabled={busy}
            onChange={(event) => setMinutes(event.target.value)}
          />
        </span>
      </Label>
      <Button size="sm" type="submit" disabled={!canCreate}>
        <T>Create</T>
      </Button>
    </form>
  );
}

function MachineRow({
  machine: { id, name, state },
  localPort,
  busy,
  onDestroy,
}: {
  readonly machine: CloudMachine;
  readonly localPort: number | undefined;
  readonly busy: boolean;
  readonly onDestroy: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [port, setPort] = useState("3000");
  const portNumber = Number(port);
  const validPort = Number.isInteger(portNumber) && portNumber >= 3000 && portNumber <= 9999;
  const transitioning = state === "starting" || state === "stopping";
  return (
    <fieldset
      className={`${ITEM_ROW_CLASSNAME} min-w-0 space-y-2`}
      disabled={busy}
      aria-label={name}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-32">
          <h3 className="wrap-anywhere text-sm font-medium">{name}</h3>
          <p className="text-xs text-muted-foreground">{m(machineStates[state])}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={transitioning}
          onClick={() => void cloudMachines.open(id)}
        >
          <T context="verb, open a cloud machine">Open</T>
        </Button>
        {state === "running" ? (
          <>
            <Button size="sm" variant="outline" onClick={() => void cloudMachines.desktop(id)}>
              <T>VNC desktop</T>
            </Button>
            <Button size="sm" variant="outline" onClick={() => void cloudMachines.stop(id)}>
              <T>Stop</T>
            </Button>
          </>
        ) : null}
        <Button size="sm" variant="ghost-destructive" disabled={transitioning} onClick={onDestroy}>
          <T>Destroy…</T>
        </Button>
      </div>
      {state === "running" || localPort !== undefined ? (
        <div className="flex flex-wrap items-center gap-2">
          {state === "running" ? (
            <>
              <Label>
                <T>Port (3000–9999)</T>
                <span className="w-20">
                  <Input
                    size="sm"
                    type="number"
                    min={3000}
                    max={9999}
                    aria-invalid={!validPort}
                    value={port}
                    onChange={(event) => setPort(event.target.value)}
                  />
                </span>
              </Label>
              <Button
                size="sm"
                variant="outline"
                disabled={!validPort}
                onClick={() => void cloudMachines.preview(id, portNumber)}
              >
                <T>Preview</T>
              </Button>
              {localPort === undefined ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!validPort}
                  onClick={() => void cloudMachines.forward(id, portNumber)}
                >
                  <T>Forward via SSH</T>
                </Button>
              ) : null}
            </>
          ) : null}
          {localPort !== undefined ? (
            <>
              <span className="text-xs text-muted-foreground">{gt`Local port: ${{ port: localPort }}`}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void cloudMachines.closeForward(id)}
              >
                <T>Close tunnel</T>
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}
