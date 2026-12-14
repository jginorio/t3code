import type { CloudMachine, MacReservation } from "@t3tools/client-runtime/cloud";
import { AuthEnvironmentMaintainScope, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { cloudMachines } from "~/connection/cloudMachines";
import { parseCloudIdleMinutes, parseCloudPort } from "~/connection/cloudThreads.logic";
import { useCloudIdleMinutes, useMacReservations } from "~/state/cloudThreads";
import { openReserveMacDialog } from "~/state/reserveMac";
import { readEnvironmentScope } from "~/state/session";
import { cloudMachineStates, cloudPhaseLabels, macReservationStatuses } from "../cloud/cloudLabels";
import { formatMacEnd } from "../cloud/macFormat";
import { ReserveMacDialog } from "../cloud/ReserveMacDialog";
import { confirmDestroyCloudMachine } from "../cloud/confirmDestroyCloudMachine";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { CloudProviderCredentials } from "./CloudProviderCredentials";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export type CloudSettingsActions = Pick<
  typeof cloudMachines,
  | "cancel"
  | "refresh"
  | "refreshReservations"
  | "saveKey"
  | "open"
  | "desktop"
  | "stop"
  | "preview"
  | "forward"
  | "closeForward"
>;

export function CloudMachinesSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const snapshot = useMacReservations(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Check the desktop key and refresh Daytona when opening settings.
  useEffect(() => {
    if (cloudMachines.getSnapshot().phase === "idle") void cloudMachines.refresh();
  }, []);

  const confirmDestroy = (machine: CloudMachine) => {
    if (!readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope)) return;
    const { name } = machine;
    void confirmDestroyCloudMachine(
      machine,
      gt`Destroy ${{ name }}? This permanently deletes the machine and all its files.`,
    );
  };

  return (
    <>
      <ReserveMacDialog />
      <CloudMachinesSettingsView
        snapshot={snapshot}
        actions={cloudMachines}
        onDestroy={confirmDestroy}
        onReserve={() => void openReserveMacDialog()}
      />
    </>
  );
}

export function CloudMachinesSettingsView({
  snapshot: { configured, machines, phase, forwards, reservations, macAvailable },
  actions,
  onDestroy,
  onReserve,
}: {
  readonly snapshot: ReturnType<typeof cloudMachines.getSnapshot>;
  readonly actions: CloudSettingsActions;
  readonly onDestroy: (machine: CloudMachine) => void;
  readonly onReserve: () => void;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const busy = phase !== "idle" && phase !== "failed";

  return (
    <SettingsSection
      {...searchableSetting("cloud-machines")}
      description={gt`Cloud sandboxes run in your Daytona account. Your API key is saved on this device.`}
      headerAction={
        busy ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner size="sm" />
            <span role="status">{m(cloudPhaseLabels[phase])}</span>
            <Button size="sm" variant="outline" onClick={() => actions.cancel()}>
              <T>Cancel</T>
            </Button>
          </div>
        ) : configured || phase === "failed" ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void actions.refresh().then(() => actions.refreshReservations())}
          >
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
          <p className={`${ITEM_ROW_CLASSNAME} text-xs text-muted-foreground`}>
            <T>
              Start a cloud sandbox from a new thread by choosing Cloud in the composer. Each cloud
              thread gets its own sandbox.
            </T>
          </p>
          <IdleTimeoutField />
          <p className={`${ITEM_ROW_CLASSNAME} text-xs text-muted-foreground`}>
            <T>
              The first machine builds its environment image, which takes several minutes. Add the{" "}
              <code>write:snapshots</code> permission to your API key to cache the image for faster
              launches after that.
            </T>
          </p>
          {macAvailable ? (
            <MacReservationsSection reservations={reservations} busy={busy} onReserve={onReserve} />
          ) : null}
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
              actions={actions}
              onDestroy={() => onDestroy(machine)}
            />
          ))}
          <CloudProviderCredentials busy={busy} />
          <div
            className={`${ITEM_ROW_CLASSNAME} flex items-center justify-between gap-2 text-xs text-muted-foreground`}
          >
            <T>Removing the key won't stop running machines.</T>
            <Button
              size="sm"
              variant="ghost-destructive"
              disabled={busy}
              onClick={() => void actions.saveKey(null)}
            >
              <T>Remove key</T>
            </Button>
          </div>
        </>
      ) : (
        <>
          <DaytonaKeyForm busy={busy} actions={actions} />
          <CloudProviderCredentials busy={busy} />
        </>
      )}
    </SettingsSection>
  );
}

/** The Macs reserved on the Daytona account, read-only; buying another goes through its dialog. */
function MacReservationsSection({
  reservations,
  busy,
  onReserve,
}: {
  readonly reservations: readonly MacReservation[] | null;
  readonly busy: boolean;
  readonly onReserve: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const shown = reservations?.filter((reservation) => reservation.status !== "released") ?? [];
  return (
    <div className={`${ITEM_ROW_CLASSNAME} space-y-2`} data-mac-reservations>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-32">
          <h3 className="text-sm font-medium">
            <T>Mac reservations</T>
          </h3>
          <p className="text-xs text-muted-foreground">
            <T>
              Cloud threads on macOS run on a Mac reserved from Daytona for a fixed, paid period.
              When it ends, the Mac is wiped.
            </T>
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={onReserve}>
          <T>Reserve a Mac…</T>
        </Button>
      </div>
      {reservations === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Loading reservations…</T>
        </p>
      ) : shown.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No Mac reserved.</T>
        </p>
      ) : (
        <ul className="space-y-1">
          {shown.map((reservation) => (
            <li
              key={reservation.id}
              className="flex flex-wrap items-baseline gap-x-2 text-xs"
              data-mac-reservation={reservation.status}
            >
              <span className="font-medium">{reservation.model ?? gt`Unknown model`}</span>
              <span className="text-muted-foreground">
                {reservation.region}
                {" · "}
                {m(
                  macReservationStatuses[
                    reservation.status as keyof typeof macReservationStatuses
                  ] ?? macReservationStatuses.unknown,
                )}
                {reservation.periodEnd === null
                  ? null
                  : ` · ${gt`Ends ${{ end: formatMacEnd(reservation.periodEnd) }}`}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DaytonaKeyForm({
  busy,
  actions,
}: {
  readonly busy: boolean;
  readonly actions: CloudSettingsActions;
}) {
  const gt = useGT();
  const [key, setKey] = useState("");
  return (
    <form
      className={`${ITEM_ROW_CLASSNAME} flex items-center gap-2`}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !key.trim()) return;
        void actions.saveKey(key.trim());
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

function IdleTimeoutField() {
  const [minutes, setMinutes] = useCloudIdleMinutes();
  const [text, setText] = useState(String(minutes));
  const valid = parseCloudIdleMinutes(text) !== null;
  return (
    <div className={`${ITEM_ROW_CLASSNAME} flex flex-wrap items-center gap-2`}>
      <Label>
        <T>Idle timeout (min)</T>
        <span className="w-20">
          <Input
            size="sm"
            type="number"
            min={1}
            max={1440}
            aria-invalid={!valid}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              const parsed = parseCloudIdleMinutes(event.target.value);
              if (parsed !== null && parsed !== minutes) setMinutes(parsed);
            }}
          />
        </span>
      </Label>
      <span className="text-xs text-muted-foreground">
        <T>Applies to cloud threads you start from now on.</T>
      </span>
    </div>
  );
}

function MachineRow({
  machine: { id, name, state, threadId, project, os },
  localPort,
  busy,
  actions,
  onDestroy,
}: {
  readonly machine: CloudMachine;
  readonly localPort: number | undefined;
  readonly busy: boolean;
  readonly actions: CloudSettingsActions;
  readonly onDestroy: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [port, setPort] = useState("3000");
  const parsedPort = parseCloudPort(port);
  const portNumber = parsedPort ?? 0;
  const validPort = parsedPort !== null;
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
          <p className="text-xs text-muted-foreground">
            {m(cloudMachineStates[state])}
            {os === "macos" ? ` · ${gt`macOS`}` : null}
            {" · "}
            {threadId === undefined
              ? gt`Not linked to a thread`
              : gt`Thread ${{ thread: threadId.slice(0, 8) }}`}
            {project === undefined ? null : ` · ${project}`}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={transitioning}
          onClick={() => void actions.open(id)}
        >
          <T context="verb, open a cloud machine">Open</T>
        </Button>
        {state === "running" ? (
          <>
            {os === "macos" ? null : (
              <Button size="sm" variant="outline" onClick={() => void actions.desktop(id)}>
                <T>VNC desktop</T>
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => void actions.stop(id)}>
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
              {os === "macos" ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!validPort}
                  onClick={() => void actions.preview(id, portNumber)}
                >
                  <T>Preview</T>
                </Button>
              )}
              {localPort === undefined ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!validPort}
                  onClick={() => void actions.forward(id, portNumber)}
                >
                  <T>Forward via SSH</T>
                </Button>
              ) : null}
            </>
          ) : null}
          {localPort !== undefined ? (
            <>
              <span className="text-xs text-muted-foreground">{gt`Local port: ${{ port: localPort }}`}</span>
              <Button size="sm" variant="outline" onClick={() => void actions.closeForward(id)}>
                <T>Close tunnel</T>
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}
