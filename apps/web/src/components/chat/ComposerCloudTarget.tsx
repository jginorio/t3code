import { useAtom } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, CloudIcon, LaptopIcon } from "lucide-react";

import { useCloudThread } from "~/connection/cloudThreadProvision";
import {
  draftRunTargetAtom,
  useCloudMachineId,
  useCloudMachinesAvailable,
} from "~/state/cloudThreads";
import type { DraftRunTarget } from "~/state/cloudThreads";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

/** Where an unsent draft will run: on this machine, or in a new Vercel sandbox. */
function ComposerCloudTargetView(props: {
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

/** Shown once a thread runs in a sandbox: the choice is made, so it can only be read. */
function ComposerCloudBoundIndicator({ size }: { readonly size: "sm" | "xs" }) {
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
  const queued = useCloudThread(props.draftId);
  const locked = props.disabled || queued.messages.length > 0;
  if (!available) return null;
  if (boundMachineId !== null) {
    return <ComposerCloudBoundIndicator size={props.size} />;
  }
  if (props.routeKind !== "draft" || props.draftId === null) return null;
  return (
    <ComposerCloudTargetView
      target={target}
      disabled={locked}
      hidden={props.hidden}
      size={props.size}
      onTargetChange={setTarget}
    />
  );
}
