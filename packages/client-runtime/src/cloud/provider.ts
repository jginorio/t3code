import type { CloudMachineState } from "@t3tools/contracts";

export interface CloudMachine {
  readonly id: string;
  readonly name: string;
  readonly state: CloudMachineState;
  readonly threadId?: string;
  readonly project?: string;
}

export interface CloudCreateInput {
  readonly name: string;
  /** Minutes the session should stay up while the thread is open. The provider caps this. */
  readonly autoStopInterval: number;
  readonly snapshot?: string;
  readonly threadId?: string;
  readonly project?: string;
  readonly onPreparingImage?: () => void;
  readonly onInlineBuild?: () => void;
}

type MachineAction = (id: string, signal: AbortSignal) => Promise<void>;

/**
 * One cloud vendor. Optional methods exist only when that vendor can do the thing:
 * Vercel has no pause, resume-of-a-running-VM, or desktop.
 */
export interface CloudMachineProvider {
  readonly id: string;
  list(signal: AbortSignal): Promise<readonly CloudMachine[]>;
  create(input: CloudCreateInput, signal: AbortSignal): Promise<CloudMachine>;
  status(id: string, signal: AbortSignal): Promise<CloudMachine>;
  start: MachineAction;
  stop: MachineAction;
  destroy: MachineAction;
  pause?: MachineAction;
  resume?: MachineAction;
  exec(id: string, command: string, signal: AbortSignal): Promise<string>;
  getConnection(id: string, port: number, signal: AbortSignal): Promise<string>;
  desktop?(id: string, signal: AbortSignal): Promise<string>;
  stopDesktop?: MachineAction;
  /** Declare an extra port and return its public URL, when the vendor can. */
  expose?(id: string, port: number, signal: AbortSignal): Promise<string>;
  /** Push the live session deadline out while a thread is open. */
  extend?(id: string, signal: AbortSignal): Promise<void>;
  /**
   * Writes the current provider credentials into the machine.
   * The next server start sources them. Credentials saved later need this again.
   */
  syncCredentials?(id: string, signal: AbortSignal): Promise<void>;
  /**
   * Starts unmodified `claude auth login` and returns Anthropic's URL.
   * The session token stays in the sandbox.
   */
  signInClaude?(id: string, signal: AbortSignal): Promise<string>;
  /** Writes the one-time code to the login started above. The code is not stored. */
  completeClaudeSignIn?(id: string, code: string, signal: AbortSignal): Promise<void>;
}
