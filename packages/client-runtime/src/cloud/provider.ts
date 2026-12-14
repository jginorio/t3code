/** The operating system a cloud machine runs; Linux is what every machine was before macOS. */
export type CloudOs = "linux" | "macos";

export interface CloudMachine {
  readonly id: string;
  readonly name: string;
  readonly state: "running" | "stopped" | "paused" | "starting" | "stopping" | "error";
  // The thread and project the machine was started for, when the provider recorded them.
  readonly threadId?: string;
  readonly project?: string;
  // Absent on a machine a provider only ever creates as Linux.
  readonly os?: CloudOs;
  // The paid reservation a macOS machine runs on, so its end date can be shown.
  readonly reservationId?: string;
}

/** A Mac the organization has reserved; sandboxes run on it until `periodEnd`. */
export interface MacReservation {
  readonly id: string;
  readonly status: string;
  readonly model: string | null;
  readonly region: string;
  readonly periodEnd: string | null;
  // Cores, memory and disk not yet used by sandboxes; null when the Daytona API did not say.
  readonly free: {
    readonly cores: number;
    readonly memoryMib: number;
    readonly diskMib: number;
  } | null;
}

/** What one reservation period of a Mac costs, from the catalog; nothing is bought by reading it. */
export interface MacQuote {
  readonly model: string;
  readonly modelName: string;
  readonly region: string;
  readonly cores: number;
  readonly memoryMib: number;
  readonly currency: string;
  readonly periodCents: number;
  readonly periodSeconds: number;
  readonly available: number;
}

/** Where to reach a machine's SSH gateway; the token is short-lived and goes in the SSH user name. */
export interface CloudSshGateway {
  readonly token: string;
  readonly host: string;
  readonly port: number;
}

/** Mac reservations, which cost money and so are only ever bought by `reserve`. */
export interface MacControls {
  reservations(signal: AbortSignal): Promise<readonly MacReservation[]>;
  quote(signal: AbortSignal): Promise<MacQuote | null>;
  reserve(
    input: { readonly model: string; readonly region: string; readonly idempotencyKey: string },
    signal: AbortSignal,
  ): Promise<MacReservation>;
}

type MachineAction = (id: string, signal: AbortSignal) => Promise<void>;

export interface CloudMachineProvider {
  readonly id: string;
  list(signal: AbortSignal): Promise<readonly CloudMachine[]>;
  create(
    input: {
      name: string;
      autoStopInterval: number;
      // A named image to use as is. Without one the provider prepares its own.
      snapshot?: string;
      // Linux unless stated.
      os?: CloudOs;
      // A macOS machine runs on this reservation and nothing else; the provider never buys one.
      reservation?: { readonly id: string; readonly region: string };
      // Recorded on the machine so it can be traced back to its thread.
      threadId?: string;
      project?: string;
      // Called when the machine has to wait for its image to be built.
      onPreparingImage?: () => void;
      // Called when the key may not cache an image, so this machine builds its own inline.
      onInlineBuild?: () => void;
      // Provider logins the sandbox starts with; never put these in labels.
      env?: Readonly<Record<string, string>>;
    },
    signal: AbortSignal,
  ): Promise<CloudMachine>;
  status(id: string, signal: AbortSignal): Promise<CloudMachine>;
  start: MachineAction;
  stop: MachineAction;
  destroy: MachineAction;
  pause?: MachineAction;
  resume?: MachineAction;
  exec(id: string, command: string, signal: AbortSignal): Promise<string>;
  getConnection(id: string, port: number, signal: AbortSignal): Promise<string>;
  desktop?(id: string, signal: AbortSignal): Promise<string>;
  // Computer Use is CPU-heavy, so whatever started a desktop must be able to stop it again.
  stopDesktop?: MachineAction;
  sshAccess?(id: string, signal: AbortSignal): Promise<string>;
  // How a macOS machine's server is reached: an SSH tunnel to its loopback, not a preview URL.
  sshGateway?(id: string, signal: AbortSignal): Promise<CloudSshGateway>;
  // True when a macOS machine's server may be reached through a signed preview URL.
  readonly serverPreview?: boolean;
  // Present when the account may use macOS machines at all.
  readonly macos?: MacControls;
  // Provider credentials for a running sandbox; omit when the driver cannot write them.
  updateEnv?(
    id: string,
    update: {
      readonly set: Readonly<Record<string, string>>;
      readonly unset: ReadonlyArray<string>;
    },
    signal: AbortSignal,
  ): Promise<void>;
  uploadFile?(id: string, path: string, contents: string, signal: AbortSignal): Promise<void>;
  setFilePermissions?(
    id: string,
    path: string,
    permissions: { readonly mode: string; readonly owner?: string },
    signal: AbortSignal,
  ): Promise<void>;
  deleteFile?(id: string, path: string, signal: AbortSignal): Promise<void>;
}

export interface CloudProviderCapabilities {
  readonly desktop: boolean;
}

// Known without building a provider, which needs the API key, so a menu can decide on its own.
const CLOUD_PROVIDER_CAPABILITIES: Readonly<Record<string, CloudProviderCapabilities>> = {
  daytona: { desktop: true },
};

export function cloudProviderSupportsDesktop(
  providerId: string,
  capabilities: Readonly<Record<string, CloudProviderCapabilities>> = CLOUD_PROVIDER_CAPABILITIES,
) {
  return capabilities[providerId]?.desktop === true;
}

export function cloudMachineRegistry(providers: readonly CloudMachineProvider[]) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  if (byId.size !== providers.length) throw new Error("Duplicate cloud provider");
  return {
    get(id: string) {
      const provider = byId.get(id);
      if (!provider) throw new Error("Unavailable cloud provider");
      return provider;
    },
  };
}
