import { useNowMinute } from "~/hooks/useNowMinute";
import type { CloudMachine, CloudOs } from "@t3tools/client-runtime/cloud";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CloudIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cloudMachines } from "../../connection/cloudMachines";
import { macReservationEnding, parseCloudPort } from "../../connection/cloudThreads.logic";
import {
  useCloudMachineId,
  useCloudMachinesAvailable,
  useCloudMachinesSnapshot,
  useMacReservations,
} from "../../state/cloudThreads";
import { cloudMachineStates, cloudPhaseLabels, type CloudBusyPhase } from "../cloud/cloudLabels";
import { formatMacEnd } from "../cloud/macFormat";
import { confirmDestroyCloudMachine } from "../cloud/confirmDestroyCloudMachine";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";

const STATE_VARIANTS = {
  running: "success",
  starting: "warning",
  stopping: "warning",
  stopped: "secondary",
  paused: "secondary",
  error: "error",
} as const;

export function CloudThreadControlsView(props: {
  readonly name: string;
  readonly state: CloudMachine["state"];
  /** What the sandbox is being asked to do now, if anything. */
  readonly busyPhase: CloudBusyPhase | null;
  readonly failed: boolean;
  readonly localPort: number | undefined;
  readonly os?: CloudOs | null;
  /** The Mac reservation this thread runs on, which wipes the machine when it ends. */
  readonly reservation?: {
    readonly periodEnd: string;
    readonly ending: "ended" | "soon" | "later";
  } | null;
  readonly onDesktop: () => void;
  readonly onPreview: (port: number) => void;
  readonly onForward: (port: number) => void;
  readonly onCloseTunnel: () => void;
  readonly onStop: () => void;
  readonly onDestroy: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [port, setPort] = useState("3000");
  const portNumber = parseCloudPort(port);
  const busy = props.busyPhase !== null;
  const running = props.state === "running";
  const mac = props.os === "macos";
  const endingSoon = props.reservation?.ending === "soon" || props.reservation?.ending === "ended";
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Badge
            variant={endingSoon ? "warning" : STATE_VARIANTS[props.state]}
            size="sm"
            render={<button type="button" />}
            aria-label={gt`Cloud sandbox: ${{ state: messages(cloudMachineStates[props.state]) }}`}
            data-cloud-state={props.state}
          />
        }
      >
        {endingSoon ? <TriangleAlertIcon aria-hidden="true" /> : <CloudIcon aria-hidden="true" />}
        {messages(cloudMachineStates[props.state])}
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="md">
        <div className="space-y-3 text-xs">
          <div className="min-w-0">
            <div className="wrap-anywhere font-medium text-sm">{props.name}</div>
            <div className="text-muted-foreground">
              {messages(cloudMachineStates[props.state])}
              {props.os ? ` · ${mac ? gt`macOS` : gt`Linux`}` : null}
            </div>
            {props.reservation ? (
              <div className="mt-1 text-muted-foreground" data-mac-reservation-end>
                {gt`Mac reserved until ${{ end: formatMacEnd(props.reservation.periodEnd) }}`}
              </div>
            ) : null}
          </div>
          {endingSoon ? (
            <div role="alert" className="flex items-start gap-1.5 text-warning-foreground">
              <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {props.reservation?.ending === "ended" ? (
                  <T>
                    This Mac's reservation has ended. Its files are gone unless they were on a
                    persistent disk.
                  </T>
                ) : (
                  <T>
                    This Mac's reservation ends in under 2 hours. When it ends the Mac is wiped with
                    no warning, so push your work first.
                  </T>
                )}
              </span>
            </div>
          ) : null}
          {props.busyPhase !== null ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Spinner size="sm" />
              <span role="status">{messages(cloudPhaseLabels[props.busyPhase])}</span>
              <Button size="xs" variant="ghost" onClick={props.onCancel}>
                <T>Cancel</T>
              </Button>
            </div>
          ) : null}
          {props.failed ? (
            <div role="alert" className="text-destructive">
              <T>Daytona request failed. Check your API key and try again.</T>
            </div>
          ) : null}
          <fieldset disabled={busy} className="flex flex-wrap items-center gap-2">
            {mac ? null : (
              <Button size="sm" variant="outline" onClick={props.onDesktop}>
                <T>VNC desktop</T>
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={!running} onClick={props.onStop}>
              <T>Stop</T>
            </Button>
            <Button
              size="sm"
              variant="ghost-destructive"
              disabled={props.state === "starting" || props.state === "stopping"}
              onClick={props.onDestroy}
            >
              <T>Destroy…</T>
            </Button>
          </fieldset>
          <fieldset disabled={busy} className="flex flex-wrap items-center gap-2">
            <Label>
              <T>Port (3000–9999)</T>
              <span className="w-20">
                <Input
                  size="sm"
                  type="number"
                  min={3000}
                  max={9999}
                  aria-invalid={portNumber === null}
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                />
              </span>
            </Label>
            {mac ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={portNumber === null}
                onClick={() => portNumber !== null && props.onPreview(portNumber)}
              >
                <T>Preview port</T>
              </Button>
            )}
            {props.localPort === undefined ? (
              <Button
                size="sm"
                variant="outline"
                disabled={portNumber === null}
                onClick={() => portNumber !== null && props.onForward(portNumber)}
              >
                <T>Forward via SSH</T>
              </Button>
            ) : null}
          </fieldset>
          {props.localPort !== undefined ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <span>{gt`Local port: ${{ port: props.localPort }}`}</span>
              <Button size="xs" variant="outline" onClick={props.onCloseTunnel}>
                <T>Close tunnel</T>
              </Button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** The sandbox this thread runs in, with the actions that apply to it. Nothing for other threads. */
export function CloudThreadControls({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const available = useCloudMachinesAvailable();
  const machineId = useCloudMachineId(environmentId);
  const snapshot = useCloudMachinesSnapshot();
  const machine = snapshot.machines.find((candidate) => candidate.id === machineId);
  const os = machine?.os ?? null;
  const macState = useMacReservations(available && os === "macos");
  const nowMinute = useNowMinute();
  const held = macState.reservations?.find((item) => item.id === machine?.reservationId);
  const ending = held ? macReservationEnding(held.periodEnd, Date.parse(`${nowMinute}Z`)) : null;
  const listIsStale = available && machineId !== null && machine === undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks Daytona for the sandbox's state when the thread opens, an external system
  useEffect(() => {
    if (listIsStale && cloudMachines.getSnapshot().phase === "idle") void cloudMachines.refresh();
    // The flag only changes when the list gains or loses this sandbox, so one deleted elsewhere
    // is asked about once, not in a loop.
  }, [listIsStale]);
  if (!available || machineId === null) return null;

  const busyPhase =
    snapshot.phase === "idle" || snapshot.phase === "failed" ? null : snapshot.phase;
  const waking = busyPhase === "starting" || busyPhase === "connecting" || busyPhase === "pairing";
  // A sandbox not listed yet is still starting up or the list has not loaded; say neither is false.
  const state = waking ? "starting" : (machine?.state ?? "starting");
  return (
    <CloudThreadControlsView
      name={machine?.name ?? gt`Cloud sandbox`}
      state={state}
      busyPhase={busyPhase}
      failed={snapshot.phase === "failed"}
      localPort={snapshot.forwards[machineId]}
      os={os}
      reservation={held?.periodEnd && ending ? { periodEnd: held.periodEnd, ending } : null}
      onDesktop={() => void cloudMachines.desktop(machineId)}
      onPreview={(port) => void cloudMachines.preview(machineId, port)}
      onForward={(port) => void cloudMachines.forward(machineId, port)}
      onCloseTunnel={() => void cloudMachines.closeForward(machineId)}
      onStop={() => void cloudMachines.stop(machineId)}
      onDestroy={() => {
        const name = machine?.name ?? gt`Cloud sandbox`;
        void confirmDestroyCloudMachine(
          { id: machineId },
          gt`Destroy ${{ name }}? This permanently deletes the machine and all its files.`,
        );
      }}
      onCancel={() => cloudMachines.cancel()}
    />
  );
}
