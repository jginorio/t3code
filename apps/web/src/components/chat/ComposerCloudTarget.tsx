import { useCloudThread } from "~/connection/cloudThreadProvision";
import { useAtom } from "@effect/atom-react";
import type { CloudOs } from "@t3tools/client-runtime/cloud";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, CloudIcon, LaptopIcon } from "lucide-react";

import {
  draftCloudOsAtom,
  draftRunTargetAtom,
  useCloudMachineId,
  useCloudMachineOs,
  useCloudMachinesAvailable,
} from "~/state/cloudThreads";
import { AppleIcon, UbuntuIcon } from "../Icons";
import { ReserveMacDialog } from "../cloud/ReserveMacDialog";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";
import type { DraftRunTarget } from "~/state/cloudThreads";

/** Where an unsent draft will run: on this machine's environment, or in a new cloud sandbox. */
export function ComposerCloudTargetView(props: {
  readonly target: DraftRunTarget;
  readonly disabled: boolean;
  readonly hidden: boolean;
  readonly size: "sm" | "xs";
  readonly onTargetChange: (target: DraftRunTarget) => void;
}) {
  const gt = useGT();
  const floatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const Icon = props.target === "cloud" ? CloudIcon : LaptopIcon;
  const label = props.target === "cloud" ? gt`Cloud` : gt`Local`;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <ComposerControl
            size={props.size}
            disabled={props.disabled}
            aria-label={gt`Run location: ${{ target: label }}`}
            data-chat-run-target={props.target}
          />
        }
      >
        <ComposerControlIcon icon={Icon} size={props.size} />
        <span data-composer-control-label>{label}</span>
        <ChevronDownIcon aria-hidden="true" data-composer-control-chevron className="size-3" />
      </MenuTrigger>
      <MenuPopup align="start" {...floatingLayerProps}>
        <MenuGroup>
          <MenuGroupLabel>{gt`Run location`}</MenuGroupLabel>
          <MenuRadioGroup
            value={props.target}
            onValueChange={(value) => props.onTargetChange(value as DraftRunTarget)}
          >
            <MenuRadioItem value="local" closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <LaptopIcon className="text-muted-foreground" aria-hidden="true" />
                <span className="flex-1">{gt`Local`}</span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
            <MenuRadioItem value="cloud" closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <CloudIcon className="text-muted-foreground" aria-hidden="true" />
                <span className="flex-1">{gt`Cloud`}</span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

const MACHINE_ICONS = { linux: UbuntuIcon, macos: AppleIcon } as const;

/** Which machine a cloud draft will start: Linux, or a Mac from the user's Daytona reservations. */
export function ComposerMachinePickerView(props: {
  readonly os: CloudOs;
  readonly disabled: boolean;
  readonly hidden: boolean;
  readonly size: "sm" | "xs";
  readonly onOsChange: (os: CloudOs) => void;
}) {
  const gt = useGT();
  const floatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const labels = { linux: gt`Linux`, macos: gt`macOS` } as const;
  const label = labels[props.os];
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <ComposerControl
            size={props.size}
            disabled={props.disabled}
            aria-label={gt`Machine: ${{ os: label }}`}
            data-chat-machine={props.os}
          />
        }
      >
        <ComposerControlIcon icon={MACHINE_ICONS[props.os]} size={props.size} />
        <span data-composer-control-label>{label}</span>
        <ChevronDownIcon aria-hidden="true" data-composer-control-chevron className="size-3" />
      </MenuTrigger>
      <MenuPopup align="start" {...floatingLayerProps}>
        <MenuGroup>
          <MenuGroupLabel>{gt`Machine`}</MenuGroupLabel>
          <MenuRadioGroup
            value={props.os}
            onValueChange={(value) => props.onOsChange(value as CloudOs)}
          >
            {(["linux", "macos"] as const).map((os) => {
              const OsIcon = MACHINE_ICONS[os];
              return (
                <MenuRadioItem key={os} value={os} closeOnClick>
                  <span className="flex min-w-0 items-center gap-2">
                    <OsIcon className="text-muted-foreground" aria-hidden="true" />
                    <span className="flex-1">{labels[os]}</span>
                    <MenuRadioItemIndicator />
                  </span>
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <p className="px-2 py-1.5 text-muted-foreground text-xs">
          {gt`Machine availability is configured in Settings → Environments`}
        </p>
      </MenuPopup>
    </Menu>
  );
}

/** Shown once a thread runs in a sandbox: the choice is made, so it can only be read. */
export function ComposerCloudBoundIndicator({
  size,
  os,
}: {
  readonly size: "sm" | "xs";
  readonly os?: CloudOs | null;
}) {
  const gt = useGT();
  return (
    <span
      data-chat-run-target="cloud-bound"
      aria-label={gt`This thread runs in a cloud sandbox.`}
      className="inline-flex h-7 shrink-0 items-center gap-1 px-1.75 text-muted-foreground text-xs"
    >
      <CloudIcon aria-hidden="true" className={size === "xs" ? "size-3" : "size-3.5"} />
      {gt`Cloud`}
      {os ? (
        <span data-chat-machine-bound={os}>{os === "macos" ? gt`· macOS` : gt`· Linux`}</span>
      ) : null}
    </span>
  );
}

export function ComposerCloudTarget(props: {
  readonly draftId: string | null;
  readonly environmentId: EnvironmentId;
  readonly routeKind: "draft" | "server";
  readonly disabled: boolean;
  readonly hidden: boolean;
  readonly size: "sm" | "xs";
}) {
  const available = useCloudMachinesAvailable();
  const boundMachineId = useCloudMachineId(props.environmentId);
  const boundOs = useCloudMachineOs(props.environmentId);
  const [target, setTarget] = useAtom(draftRunTargetAtom(props.draftId ?? ""));
  const [os, setOs] = useAtom(draftCloudOsAtom(props.draftId ?? ""));
  // The sandbox a thread's messages wait for is already being made, so it can't be changed.
  const queued = useCloudThread(props.draftId);
  const locked = props.disabled || queued.messages.length > 0;
  if (!available || props.routeKind !== "draft" || props.draftId === null) return null;
  if (boundMachineId !== null) {
    return <ComposerCloudBoundIndicator size={props.size} os={boundOs} />;
  }
  return (
    <>
      <ComposerCloudTargetView
        target={target}
        disabled={locked}
        hidden={props.hidden}
        size={props.size}
        onTargetChange={setTarget}
      />
      {target === "cloud" ? (
        <ComposerMachinePickerView
          os={os}
          disabled={locked}
          hidden={props.hidden}
          size={props.size}
          onOsChange={setOs}
        />
      ) : null}
      {target === "cloud" && os === "macos" ? <ReserveMacDialog /> : null}
    </>
  );
}
