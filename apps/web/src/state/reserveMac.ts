import { Atom } from "effect/reactivity";
import type { MacQuote } from "@t3tools/client-runtime/cloud";

import { cloudMachines } from "../connection/cloudMachines";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";

export type ReserveMacState =
  | { readonly status: "closed" }
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "failed" }
  | {
      readonly status: "ready";
      readonly quote: MacQuote;
      // Kept across a failed confirm, so a purchase that did go through is never charged twice.
      readonly idempotencyKey: string;
      readonly reserving: boolean;
      readonly failed: boolean;
    };

export const reserveMacAtom = Atom.make<ReserveMacState>({ status: "closed" }).pipe(Atom.keepAlive);

/** Shows what a Mac costs. Reading the price buys nothing; only `confirmReserveMac` does. */
export async function openReserveMacDialog() {
  appAtomRegistry.set(reserveMacAtom, { status: "loading" });
  const quote = await cloudMachines.quoteMac();
  if (appAtomRegistry.get(reserveMacAtom).status !== "loading") return;
  appAtomRegistry.set(
    reserveMacAtom,
    quote
      ? { status: "ready", quote, idempotencyKey: randomUUID(), reserving: false, failed: false }
      : { status: quote === null ? "unavailable" : "failed" },
  );
}

export function closeReserveMacDialog() {
  const current = appAtomRegistry.get(reserveMacAtom);
  if (current.status === "ready" && current.reserving) return;
  appAtomRegistry.set(reserveMacAtom, { status: "closed" });
}

/** The one place a Mac is bought, run only from the dialog's confirm button. */
export async function confirmReserveMac() {
  const current = appAtomRegistry.get(reserveMacAtom);
  if (current.status !== "ready" || current.reserving) return;
  appAtomRegistry.set(reserveMacAtom, { ...current, reserving: true, failed: false });
  const reserved = await cloudMachines.reserveMac({
    model: current.quote.model,
    region: current.quote.region,
    idempotencyKey: current.idempotencyKey,
  });
  if (reserved === undefined) {
    appAtomRegistry.set(reserveMacAtom, { ...current, reserving: false, failed: true });
    return;
  }
  appAtomRegistry.set(reserveMacAtom, { status: "closed" });
  void cloudMachines.refreshReservations();
}
