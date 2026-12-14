import type RFB from "@novnc/novnc";
import { useEffect, useRef } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { loadNovnc } from "./loadNovnc";

// The image's documented sign-in, which the Mac's screen sharing asks for when Daytona's proxy
// does not answer it. It is the account the machine was made with, not a secret of the user's.
const MAC_IMAGE_LOGIN = { username: "lume", password: "lume" };

/**
 * One Mac's screen, drawn by noVNC over the secure socket Daytona's proxy opens for a scoped,
 * short-lived token. The URL carries that token, so it is never logged or shown.
 */
export function NovncView(props: {
  /** A `wss:` URL; a new one means a new connection, so the caller latches it. */
  readonly url: string;
  readonly viewOnly: boolean;
  readonly label: string;
  readonly onDisconnected: (clean: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const client = useRef<RFB | null>(null);
  const readViewOnly = useStableCallback(() => props.viewOnly);
  const disconnected = useStableCallback(props.onDisconnected);
  const { url } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and closes the VNC socket to the Mac, an external system
  useEffect(() => {
    const target = container.current;
    if (!target) return;
    let cancelled = false;
    let rfb: RFB | undefined;
    void loadNovnc().then(({ default: Client }) => {
      if (cancelled) return;
      const next = new Client(target, url, { shared: true });
      rfb = next;
      next.scaleViewport = true;
      next.resizeSession = false;
      next.background = "black";
      next.viewOnly = readViewOnly();
      next.addEventListener("credentialsrequired", () => next.sendCredentials(MAC_IMAGE_LOGIN));
      next.addEventListener("disconnect", (event) => {
        if (cancelled) return;
        const detail = (event as CustomEvent<{ clean?: boolean }>).detail;
        disconnected(detail?.clean === true);
      });
      client.current = next;
    });
    return () => {
      cancelled = true;
      client.current = null;
      rfb?.disconnect();
    };
  }, [url, readViewOnly, disconnected]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the control mode to the live VNC client without reconnecting it
  useEffect(() => {
    if (client.current) client.current.viewOnly = props.viewOnly;
  }, [props.viewOnly]);

  return (
    <div
      ref={container}
      role="img"
      aria-label={props.label}
      data-novnc
      className="size-full [&_canvas]:outline-none"
    />
  );
}
