import { createDaytonaProvider } from "./daytona.ts";
import { createDaytonaMacosProvider, type DaytonaMacosOptions } from "./daytonaMacos.ts";
import type { CloudMachine, CloudMachineProvider, CloudOs } from "./provider.ts";

/**
 * One Daytona account, two machine families. A machine's operating system is not part of its ID,
 * so the first call about an unknown ID looks it up, and every later call goes to the same driver.
 */
export function createDaytonaCloudProvider(
  request: typeof fetch,
  options: { readonly pollMs?: number; readonly macos?: DaytonaMacosOptions } = {},
): CloudMachineProvider {
  const linux = createDaytonaProvider(request, options);
  const mac = createDaytonaMacosProvider(request, options.macos);
  const osById = new Map<string, CloudOs>();

  const linuxMachine = (machine: CloudMachine): CloudMachine => ({ ...machine, os: "linux" });
  const remember = (machines: readonly CloudMachine[]) => {
    for (const machine of machines) osById.set(machine.id, machine.os ?? "linux");
    return machines;
  };
  const driver = (os: CloudOs | undefined) => (os === "macos" ? mac : linux);

  async function listBoth(signal: AbortSignal) {
    // A key without macOS access, or an account without the feature, still has its Linux machines.
    const [linuxMachines, macMachines] = await Promise.all([
      linux.list(signal),
      mac.list(signal).catch((): readonly CloudMachine[] => {
        signal.throwIfAborted();
        return [];
      }),
    ]);
    return remember([...linuxMachines.map(linuxMachine), ...macMachines]);
  }

  async function route(id: string, signal: AbortSignal) {
    if (!osById.has(id)) await listBoth(signal);
    return driver(osById.get(id));
  }

  return {
    id: "daytona",
    macos: mac.macos,
    serverPreview: options.macos?.previewConnection === true,
    list: listBoth,
    async create(input, signal) {
      if (input.os === "macos") {
        const created = await mac.create(input, signal);
        osById.set(created.id, "macos");
        return created;
      }
      const created = linuxMachine(await linux.create(input, signal));
      osById.set(created.id, "linux");
      return created;
    },
    async status(id, signal) {
      const machine = await (await route(id, signal)).status(id, signal);
      return osById.get(id) === "macos" ? machine : linuxMachine(machine);
    },
    async start(id, signal) {
      await (await route(id, signal)).start(id, signal);
    },
    async resume(id, signal) {
      const provider = await route(id, signal);
      await (provider.resume ?? provider.start).call(provider, id, signal);
    },
    async stop(id, signal) {
      await (await route(id, signal)).stop(id, signal);
    },
    async destroy(id, signal) {
      await (await route(id, signal)).destroy(id, signal);
      osById.delete(id);
    },
    async exec(id, command, signal) {
      return (await route(id, signal)).exec(id, command, signal);
    },
    async getConnection(id, port, signal) {
      return (await route(id, signal)).getConnection(id, port, signal);
    },
    async desktop(id, signal) {
      const provider = await route(id, signal);
      if (!provider.desktop) throw new Error("Desktop unavailable");
      return provider.desktop(id, signal);
    },
    async stopDesktop(id, signal) {
      await (await route(id, signal)).stopDesktop?.(id, signal);
    },
    async sshAccess(id, signal) {
      const provider = await route(id, signal);
      if (!provider.sshAccess) throw new Error("SSH unavailable");
      return provider.sshAccess(id, signal);
    },
    async sshGateway(id, signal) {
      const provider = await route(id, signal);
      if (!provider.sshGateway) throw new Error("SSH gateway unavailable");
      return provider.sshGateway(id, signal);
    },
    async updateEnv(id, update, signal) {
      const provider = await route(id, signal);
      if (!provider.updateEnv) throw new Error("Environment update unavailable");
      await provider.updateEnv(id, update, signal);
    },
    async uploadFile(id, path, contents, signal) {
      const provider = await route(id, signal);
      if (!provider.uploadFile) throw new Error("File upload unavailable");
      await provider.uploadFile(id, path, contents, signal);
    },
    async setFilePermissions(id, path, permissions, signal) {
      const provider = await route(id, signal);
      if (!provider.setFilePermissions) throw new Error("File permissions unavailable");
      await provider.setFilePermissions(id, path, permissions, signal);
    },
    async deleteFile(id, path, signal) {
      const provider = await route(id, signal);
      if (!provider.deleteFile) throw new Error("File delete unavailable");
      await provider.deleteFile(id, path, signal);
    },
  };
}
