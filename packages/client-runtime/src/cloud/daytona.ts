import * as Schema from "effect/Schema";
import type { CloudMachine, CloudMachineProvider } from "./provider.ts";

const sandboxes = "https://app.daytona.io/api/sandbox";
// Keep the API key on Daytona Cloud's two fixed origins, never on a preview host.
const toolbox = "https://proxy.app.daytona.io/toolbox";
const labels = { t3code: "true" };

const Sandbox = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  state: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.Struct({ t3code: Schema.optionalKey(Schema.String) })),
});
const Page = Schema.Struct({
  items: Schema.Array(Sandbox),
  nextCursor: Schema.NullOr(Schema.String),
});
const Execution = Schema.Struct({
  exitCode: Schema.optionalKey(Schema.Int),
  code: Schema.optionalKey(Schema.Int),
  result: Schema.String,
});
const Preview = Schema.Struct({ url: Schema.NonEmptyString });
const SshAccess = Schema.Struct({ token: Schema.NonEmptyString });

function machineState(state: string | undefined): CloudMachine["state"] {
  switch (state) {
    case "started":
      return "running";
    case "paused":
      return "paused";
    case "archived":
    case "stopped":
      return "stopped";
    case "stopping":
    case "pausing":
    case "archiving":
    case "destroying":
      return "stopping";
    case "creating":
    case "restoring":
    case "resuming":
    case "starting":
    case "pending_build":
    case "building_snapshot":
    case "pulling_snapshot":
    case "resizing":
    case "forking":
    case "snapshotting":
      return "starting";
    default:
      return "error";
  }
}

function machine({ id, name, state }: typeof Sandbox.Type): CloudMachine {
  return { id, name, state: machineState(state) };
}

function sandboxId(id: string) {
  if (!id || id === "." || id === "..") throw new Error("Invalid Daytona sandbox ID.");
  return encodeURIComponent(id);
}

async function read<A>(response: Response, schema: Schema.Schema<A>) {
  const data: unknown = await response.json().catch(() => null);
  if (!Schema.is(schema)(data)) throw new Error("Invalid Daytona response.");
  return data;
}

export function createDaytonaProvider(request: typeof fetch): CloudMachineProvider {
  async function send(
    method: "GET" | "POST" | "DELETE",
    url: string,
    signal: AbortSignal,
    body?: object,
  ) {
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await request(url, {
        method,
        signal,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        ...(body
          ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
    } catch (error) {
      if (signal.aborted) throw new DOMException("Daytona request cancelled.", "AbortError");
      if (
        error instanceof Error &&
        /^Daytona request failed(?: \(HTTP [1-5]\d{2}\))?\.?$/.test(error.message)
      ) {
        throw error;
      }
      // The transport error can include the response body or request target.
      // oxlint-disable-next-line eslint/preserve-caught-error -- replaced with a fixed message
      throw new Error("Daytona request failed.");
    }
    if (!response.ok) throw new Error(`Daytona request failed (HTTP ${response.status}).`);
    return response;
  }

  async function start(id: string, signal: AbortSignal) {
    await send("POST", `${sandboxes}/${sandboxId(id)}/start`, signal);
  }

  async function getConnection(id: string, port: number, signal: AbortSignal) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid Daytona preview port.");
    }
    const path = `${sandboxes}/${sandboxId(id)}/ports/${port}/signed-preview-url?expiresInSeconds=3600`;
    const { url } = await read(await send("GET", path, signal), Preview);
    let preview: URL;
    try {
      preview = new URL(url);
    } catch {
      throw new Error("Invalid Daytona preview.");
    }
    if (preview.protocol !== "https:" || preview.username || preview.password) {
      throw new Error("Invalid Daytona preview.");
    }
    return url;
  }

  return {
    id: "daytona",
    async list(signal) {
      const machines: CloudMachine[] = [];
      const query = new URLSearchParams({ labels: JSON.stringify(labels) });
      const cursors = new Set<string>();
      for (;;) {
        const page = await read(await send("GET", `${sandboxes}?${query}`, signal), Page);
        for (const item of page.items) {
          if (item.labels?.t3code === labels.t3code) machines.push(machine(item));
        }
        if (!page.nextCursor) return machines;
        if (cursors.has(page.nextCursor)) throw new Error("Invalid Daytona page cursor.");
        cursors.add(page.nextCursor);
        query.set("cursor", page.nextCursor);
      }
    },
    async create({ name, autoStopInterval }, signal) {
      const response = await send("POST", sandboxes, signal, {
        name,
        snapshot: "t3code-v1",
        user: "daytona",
        public: false,
        labels,
        autoStopInterval,
      });
      return machine(await read(response, Sandbox));
    },
    async status(id, signal) {
      return machine(
        await read(await send("GET", `${sandboxes}/${sandboxId(id)}`, signal), Sandbox),
      );
    },
    start,
    // Only VM snapshots can pause, but /start wakes both stopped and paused machines.
    resume: start,
    async stop(id, signal) {
      await send("POST", `${sandboxes}/${sandboxId(id)}/stop`, signal);
    },
    async destroy(id, signal) {
      await send("DELETE", `${sandboxes}/${sandboxId(id)}`, signal);
    },
    async exec(id, command, signal) {
      const path = `${toolbox}/${sandboxId(id)}/process/execute`;
      // The toolbox default (10s) can cut off the T3 server readiness check.
      const response = await send("POST", path, signal, { command, timeout: 120 });
      const execution = await read(response, Execution);
      if ((execution.exitCode ?? execution.code) !== 0) throw new Error("Daytona command failed.");
      return execution.result;
    },
    getConnection,
    async desktop(id, signal) {
      await send("POST", `${toolbox}/${sandboxId(id)}/computeruse/start`, signal);
      const url = new URL(await getConnection(id, 6080, signal));
      url.pathname = "/vnc.html";
      url.searchParams.set("autoconnect", "true");
      url.searchParams.set("resize", "scale");
      return url.toString();
    },
    async sshAccess(id, signal) {
      const response = await send("POST", `${sandboxes}/${sandboxId(id)}/ssh-access`, signal);
      return (await read(response, SshAccess)).token;
    },
  };
}
