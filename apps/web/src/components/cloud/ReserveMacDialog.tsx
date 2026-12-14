import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";

import {
  closeReserveMacDialog,
  confirmReserveMac,
  reserveMacAtom,
  type ReserveMacState,
} from "~/state/reserveMac";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { formatMacMemory, formatMacPeriod, formatMacPrice } from "./macFormat";

/** The one place a Mac is bought. Nothing is charged until the confirm button is pressed. */
export function ReserveMacDialogView(props: {
  readonly state: ReserveMacState;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { state } = props;
  const reserving = state.status === "ready" && state.reserving;
  return (
    <Dialog
      open={state.status !== "closed"}
      onOpenChange={(open) => {
        if (!open && !reserving) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!reserving}>
        <DialogHeader>
          <DialogTitle>{gt`Reserve a Mac`}</DialogTitle>
          <DialogDescription>
            <T>
              Macs are rented from Daytona for a fixed period and charged to your Daytona account
              when you confirm. The reservation does not renew itself. When it ends, the Mac is
              wiped with no warning; only persistent sandbox disks are kept.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {state.status === "loading" ? (
            <div className="flex items-center gap-2 text-muted-foreground text-sm" role="status">
              <Spinner size="sm" />
              <T>Checking Mac prices…</T>
            </div>
          ) : null}
          {state.status === "unavailable" ? (
            <p className="text-muted-foreground text-sm" role="status">
              <T>No Mac is available to reserve right now.</T>
            </p>
          ) : null}
          {state.status === "failed" ? (
            <p className="text-destructive text-sm" role="alert">
              <T>Could not load Mac prices. Check your API key and try again.</T>
            </p>
          ) : null}
          {state.status === "ready" ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
              <dt className="text-muted-foreground">
                <T>Model</T>
              </dt>
              <dd>
                {gt`${{ name: state.quote.modelName }} · ${{ cores: state.quote.cores }} cores · ${{ memory: formatMacMemory(state.quote.memoryMib) }} GB`}
              </dd>
              <dt className="text-muted-foreground">
                <T>Region</T>
              </dt>
              <dd>{state.quote.region}</dd>
              <dt className="text-muted-foreground">
                <T>Period</T>
              </dt>
              <dd>{formatMacPeriod(state.quote.periodSeconds)}</dd>
              <dt className="text-muted-foreground">
                <T>Price</T>
              </dt>
              <dd className="font-medium">
                {formatMacPrice(state.quote.periodCents, state.quote.currency)}
              </dd>
            </dl>
          ) : null}
          {state.status === "ready" && state.failed ? (
            <p className="mt-3 text-destructive text-sm" role="alert">
              <T>
                Could not reserve the Mac. Check your Daytona account for a new reservation before
                trying again.
              </T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={reserving} onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          {state.status === "ready" ? (
            <DialogAction disabled={reserving} onClick={props.onConfirm}>
              {reserving ? <Spinner size="sm" /> : null}
              <T>
                Reserve for{" "}
                <Var>{formatMacPrice(state.quote.periodCents, state.quote.currency)}</Var>
              </T>
            </DialogAction>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ReserveMacDialog() {
  const state = useAtomValue(reserveMacAtom);
  return (
    <ReserveMacDialogView
      state={state}
      onConfirm={() => void confirmReserveMac()}
      onClose={closeReserveMacDialog}
    />
  );
}
