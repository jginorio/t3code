import {
  createDesktopSession,
  withViewOnly,
  type DesktopSessionState,
} from "@t3tools/client-runtime/cloud";
import type { DesktopPreviewWebviewConfig, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, MonitorIcon, RefreshCwIcon, SquareIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { usePreviewWebviewConfig } from "~/browser/previewWebviewConfigState";
import { cloudMachines, desktopLeases, wakeCloudEnvironment } from "~/connection/cloudMachines";
import { useCloudMachine, useCloudMachineOs, useCloudMachinesSnapshot } from "~/state/cloudThreads";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { cloudPhaseLabels } from "./cloudLabels";
import { NovncView } from "./NovncView";
import {
  desktopPanelState,
  desktopShouldStart,
  type DesktopPanelState,
} from "./desktopPanel.logic";

// A macOS desktop token is minted for 15 minutes (see the macOS driver), so refresh before it lapses.
const MAC_DESKTOP_TTL_MS = 900_000;
const MAC_DESKTOP_MARGIN_MS = 120_000;

export function DesktopPanelView(props: {
  readonly state: DesktopPanelState;
  /** Why the machine is coming up, while it is. */
  readonly progress: string | null;
  readonly webview: DesktopPreviewWebviewConfig | null;
  readonly src: string | null;
  readonly loadKey: string;
  readonly viewOnly: boolean;
  readonly onToggleViewOnly: () => void;
  readonly onReconnect: () => void;
  readonly onOpenInBrowser: () => void;
  readonly onStopDesktop: () => void;
  readonly onWake: () => void;
  readonly onStart: () => void;
  readonly onRetry: () => void;
  readonly onLoadFailed: () => void;
}) {
  const gt = useGT();
  const { state } = props;
  // A Mac's screen is a VNC socket drawn by the app itself; a Linux machine serves a web page.
  const vnc = props.src?.startsWith("wss:") === true;
  if (state === "ready" && props.src !== null && (vnc || props.webview !== null)) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-desktop-state="ready">
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1.5">
          <Button
            size="xs"
            variant="outline"
            aria-pressed={!props.viewOnly}
            onClick={props.onToggleViewOnly}
          >
            {props.viewOnly ? <T>Take control</T> : <T>View only</T>}
          </Button>
          <Button size="xs" variant="outline" onClick={props.onReconnect}>
            <RefreshCwIcon aria-hidden="true" />
            <T>Reconnect</T>
          </Button>
          {vnc ? null : (
            <Button size="xs" variant="outline" onClick={props.onOpenInBrowser}>
              <ExternalLinkIcon aria-hidden="true" />
              <T>Open in browser</T>
            </Button>
          )}
          <Button
            size="xs"
            variant="ghost-destructive"
            className="ml-auto"
            onClick={props.onStopDesktop}
          >
            <SquareIcon aria-hidden="true" />
            <T>Stop desktop</T>
          </Button>
        </div>
        <div className="relative min-h-0 flex-1 bg-black">
          {vnc ? (
            <NovncView
              key={props.loadKey}
              url={props.src}
              viewOnly={props.viewOnly}
              label={gt`Cloud machine desktop`}
              onDisconnected={(clean) => {
                if (!clean) props.onLoadFailed();
              }}
            />
          ) : props.webview === null ? null : (
            <webview
              key={props.loadKey}
              src={props.src}
              partition={props.webview.partition}
              webpreferences={props.webview.webPreferences}
              aria-label={gt`Cloud machine desktop`}
              style={{ display: "flex", width: "100%", height: "100%" }}
              ref={(node) => {
                if (!node) return;
                const failed = (event: Event) => {
                  const { errorCode, isMainFrame } = event as Event & {
                    errorCode?: number;
                    isMainFrame?: boolean;
                  };
                  // -3 is a load another navigation replaced, not a failure.
                  if (isMainFrame !== false && errorCode !== -3) props.onLoadFailed();
                };
                node.addEventListener("did-fail-load", failed);
                return () => node.removeEventListener("did-fail-load", failed);
              }}
            />
          )}
        </div>
      </div>
    );
  }
  return (
    <div
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center"
      data-desktop-state={state}
    >
      <MonitorIcon className="size-6 text-muted-foreground" aria-hidden="true" />
      {state === "loading" || state === "waking" || state === "starting" || state === "ready" ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner size="sm" />
          {state === "starting" || state === "ready" ? (
            <T>Starting desktop…</T>
          ) : (
            (props.progress ?? <T>Loading…</T>)
          )}
        </div>
      ) : null}
      {state === "machine-stopped" ? (
        <>
          <p className="text-sm text-muted-foreground">
            <T>This machine is stopped.</T>
          </p>
          <Button size="sm" onClick={props.onWake}>
            <T>Wake machine</T>
          </Button>
        </>
      ) : null}
      {state === "desktop-stopped" ? (
        <>
          <p className="text-sm text-muted-foreground">
            <T>The desktop is stopped.</T>
          </p>
          <Button size="sm" onClick={props.onStart}>
            <T>Start desktop</T>
          </Button>
        </>
      ) : null}
      {state === "error" ? (
        <>
          <p role="alert" className="text-sm text-destructive">
            <T>Could not open the desktop.</T>
          </p>
          <Button size="sm" variant="outline" onClick={props.onRetry}>
            <T>Retry</T>
          </Button>
        </>
      ) : null}
    </div>
  );
}

/** One machine's desktop in the right panel; keyed by machine so each gets its own session. */
function MachineDesktop({
  environmentId,
  machineId,
  mac,
}: {
  readonly environmentId: EnvironmentId;
  readonly machineId: string;
  readonly mac: boolean;
}) {
  const messages = useMessages();
  const config = usePreviewWebviewConfig(environmentId);
  const snapshot = useCloudMachinesSnapshot();
  const release = useRef<(() => void) | null>(null);
  // A Mac's token lives 15 minutes, not an hour, so its link is replaced sooner.
  const [session] = useState(() =>
    createDesktopSession({
      mint: async () => {
        // Held from the first request, so closing the view can stop what it started.
        if (release.current === null) release.current = desktopLeases.acquire(machineId);
        return cloudMachines.desktopUrl(machineId);
      },
      ...(mac ? { ttlMs: MAC_DESKTOP_TTL_MS, marginMs: MAC_DESKTOP_MARGIN_MS } : {}),
    }),
  );
  const link: DesktopSessionState = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [viewOnly, setViewOnly] = useState(true);
  const [stoppedByUser, setStoppedByUser] = useState(false);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [latch, setLatch] = useState<{ key: string; src: string } | null>(null);

  // A VNC link applies the control mode to the live connection, so only a page link reloads on it.
  const vncLink = link.url?.startsWith("wss:") === true;
  const loadKey = vncLink ? `${link.revision}` : `${link.revision}:${viewOnly}`;
  // A silent refresh must not reload a connected view, so the page loads only on a new key.
  if (link.status === "ready" && link.url !== null && latch?.key !== loadKey) {
    setLatch({ key: loadKey, src: vncLink ? link.url : withViewOnly(link.url, viewOnly) });
  }

  const machine = snapshot.machines.find((candidate) => candidate.id === machineId);
  const phase = snapshot.phase;
  const waking = phase === "starting" || phase === "connecting" || phase === "pairing";
  const state = desktopPanelState({
    machineState: machine?.state,
    waking,
    session: link.status,
    stoppedByUser,
    loadFailed: failedKey === loadKey,
  });
  const running = machine?.state === "running";
  const start = desktopShouldStart(state, link.status);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts Computer Use on the machine, an external system, once the user's open Desktop surface finds it running
  useEffect(() => {
    if (start) void session.start();
  }, [session, start]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the old link when the machine stops, since a woken machine needs a new one
  useEffect(() => {
    if (machine !== undefined && !running) session.stop();
  }, [machine, running, session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks Daytona which state the machine is in when the surface opens
  useEffect(() => {
    if (machine === undefined && cloudMachines.getSnapshot().phase === "idle") {
      void cloudMachines.refresh();
    }
  }, [machine]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the session and lets the machine stop Computer Use after the grace period
  useEffect(
    () => () => {
      session.stop();
      release.current?.();
      release.current = null;
    },
    [session],
  );

  const reconnect = () => {
    setStoppedByUser(false);
    setFailedKey(null);
    void session.reconnect();
  };
  return (
    <DesktopPanelView
      state={state}
      progress={waking ? messages(cloudPhaseLabels[phase]) : null}
      webview={config}
      src={latch?.src ?? null}
      loadKey={latch?.key ?? loadKey}
      viewOnly={viewOnly}
      onToggleViewOnly={() => setViewOnly((current) => !current)}
      onReconnect={reconnect}
      onOpenInBrowser={() => void cloudMachines.desktop(machineId)}
      onStopDesktop={() => {
        setStoppedByUser(true);
        session.stop();
        release.current?.();
        release.current = null;
        void cloudMachines.stopDesktop(machineId);
      }}
      onWake={() => wakeCloudEnvironment(environmentId, true)}
      onStart={reconnect}
      onRetry={reconnect}
      onLoadFailed={() => setFailedKey(loadKey)}
    />
  );
}

export function DesktopPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const machine = useCloudMachine(environmentId);
  const os = useCloudMachineOs(environmentId);
  if (machine === null) return null;
  // Nothing is started until the machine list names the machine, so a late-known OS only
  // remounts an idle view, and the session is built with the right link lifetime.
  return (
    <MachineDesktop
      key={`${environmentId}:${machine.machineId}:${os ?? "unknown"}`}
      environmentId={environmentId}
      machineId={machine.machineId}
      mac={os === "macos"}
    />
  );
}
