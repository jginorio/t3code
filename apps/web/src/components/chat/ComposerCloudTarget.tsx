import { useAtom } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, CloudIcon, LaptopIcon } from "lucide-react";

import {
  draftRunTargetAtom,
  useCloudMachineId,
  useCloudMachinesAvailable,
} from "~/state/cloudThreads";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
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
        <MenuRadioGroup
          value={props.target}
          onValueChange={(value) => props.onTargetChange(value as DraftRunTarget)}
        >
          <MenuRadioItem value="local" closeOnClick>
            <span className="flex min-w-0 items-center gap-1.5">
              <LaptopIcon className="size-3" aria-hidden="true" />
              {gt`Local`}
            </span>
          </MenuRadioItem>
          <MenuRadioItem value="cloud" closeOnClick>
            <span className="flex min-w-0 items-center gap-1.5">
              <CloudIcon className="size-3" aria-hidden="true" />
              {gt`Cloud`}
            </span>
          </MenuRadioItem>
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

/** Shown once a thread runs in a sandbox: the choice is made, so it can only be read. */
export function ComposerCloudBoundIndicator({ size }: { readonly size: "sm" | "xs" }) {
  const gt = useGT();
  return (
    <span
      data-chat-run-target="cloud-bound"
      aria-label={gt`This thread runs in a cloud sandbox.`}
      className="inline-flex h-7 shrink-0 items-center gap-1 px-1.75 text-muted-foreground text-xs"
    >
      <CloudIcon aria-hidden="true" className={size === "xs" ? "size-3" : "size-3.5"} />
      {gt`Cloud`}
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
  const [target, setTarget] = useAtom(draftRunTargetAtom(props.draftId ?? ""));
  if (!available || props.routeKind !== "draft" || props.draftId === null) return null;
  if (boundMachineId !== null) return <ComposerCloudBoundIndicator size={props.size} />;
  return (
    <ComposerCloudTargetView
      target={target}
      disabled={props.disabled}
      hidden={props.hidden}
      size={props.size}
      onTargetChange={setTarget}
    />
  );
}
