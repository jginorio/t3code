import { msg } from "gt-react";

export const cloudMachineStates = {
  running: msg("Running"),
  stopped: msg("Stopped"),
  paused: msg("Paused"),
  starting: msg("Starting"),
  stopping: msg("Stopping"),
  error: msg("Error"),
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
  preview: msg("Opening preview…"),
  desktop: msg("Opening desktop…"),
  forward: msg("Forwarding port…"),
};

export type CloudBusyPhase = keyof typeof cloudPhaseLabels;
