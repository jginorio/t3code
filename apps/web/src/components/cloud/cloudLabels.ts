import { msg } from "gt-react";

export const cloudMachineStates = {
  running: msg("Running"),
  stopped: msg("Stopped"),
  paused: msg("Paused"),
  starting: msg("Starting"),
  stopping: msg("Stopping"),
  error: msg("Error"),
  expired: msg("Expired"),
};

export const cloudPhaseLabels = {
  loading: msg("Loading…"),
  creating: msg("Creating sandbox…"),
  preparing: msg("Preparing environment…"),
  starting: msg("Starting sandbox…"),
  connecting: msg("Connecting…"),
  pairing: msg("Pairing…"),
  stopping: msg("Stopping…"),
  destroying: msg("Destroying machine…"),
  preview: msg("Opening preview…"),
  idle: msg("Idle"),
  failed: msg("Failed"),
};

export const cloudProvisionPhaseLabels = {
  checking: msg("Checking for this thread's sandbox…"),
  preparing: msg("Preparing environment…"),
  creating: msg("Creating sandbox…"),
  starting: msg("Starting sandbox…"),
  connecting: msg("Starting T3…"),
  pairing: msg("Pairing…"),
};
