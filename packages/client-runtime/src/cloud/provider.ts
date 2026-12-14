export interface CloudMachine {
  readonly id: string;
  readonly name: string;
  readonly state: "running" | "stopped" | "paused" | "starting" | "stopping" | "error";
  // The thread and project the machine was started for, when the provider recorded them.
  readonly threadId?: string;
  readonly project?: string;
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
      // Recorded on the machine so it can be traced back to its thread.
      threadId?: string;
      project?: string;
      // Called when the machine has to wait for its image to be built.
      onPreparingImage?: () => void;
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
