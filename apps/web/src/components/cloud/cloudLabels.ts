import { msg } from "gt-react";

export const cloudMachineStates = {
  running: msg("Running"),
  stopped: msg("Stopped"),
  paused: msg("Paused"),
  starting: msg("Starting"),
  stopping: msg("Stopping"),
  error: msg("Error"),
};

export const macReservationStatuses = {
  pending_charge: msg("Charging"),
  pending_mac: msg("Waiting for a Mac"),
  active: msg("Active"),
  ending: msg("Ending"),
  failed: msg("Failed"),
  unknown: msg("Unknown"),
};

// Every step a cloud operation reports, for the Settings header and the composer banner alike.
export const cloudPhaseLabels = {
  loading: msg("Loading…"),
  creating: msg("Creating sandbox…"),
  preparing: msg("Preparing environment image…"),
  starting: msg("Starting sandbox…"),
  connecting: msg("Connecting…"),
  pairing: msg("Pairing…"),
  stopping: msg("Stopping…"),
  destroying: msg("Destroying machine…"),
  reserving: msg("Reserving a Mac…"),
  preview: msg("Opening preview…"),
  desktop: msg("Opening desktop…"),
  forward: msg("Forwarding port…"),
};

// The steps of starting a thread's sandbox, in the order its status row shows them.
export const cloudProvisionPhaseLabels = {
  checking: msg("Checking for this thread's sandbox…"),
  preparing: msg("Preparing environment image…"),
  creating: msg("Creating sandbox…"),
  starting: msg("Starting sandbox…"),
  connecting: msg("Starting T3…"),
  pairing: msg("Pairing…"),
};

export type CloudBusyPhase = keyof typeof cloudPhaseLabels;
