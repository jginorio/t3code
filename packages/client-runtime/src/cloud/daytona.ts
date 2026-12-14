import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DAYTONA_DOCKERFILE } from "./dockerfile.ts";
import type { CloudMachine, CloudMachineProvider } from "./provider.ts";

const sandboxes = "https://app.daytona.io/api/sandbox";
const snapshots = "https://app.daytona.io/api/snapshots";
const DEFAULT_SNAPSHOT = "t3code-v2";
// The most a default Daytona organization allows one sandbox, and enough for the desktop stack.
const RESOURCES = { cpu: 2, memory: 4, disk: 8 };
// Image builds take minutes, so poll for up to 20 minutes before giving up.
const BUILD_POLL_MS = 2_000;
const BUILD_POLLS = 600;
// Keep the API key on Daytona Cloud's two fixed origins, never on a preview host.
const toolbox = "https://proxy.app.daytona.io/toolbox";
const labels = { t3code: "true" };
// The thread a sandbox was started for, and the project it was started from.
const THREAD_LABEL = "t3code_thread_id";
const PROJECT_LABEL = "t3code_project";

const Sandbox = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  state: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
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
const Snapshot = Schema.Struct({ state: Schema.String });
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

function machine({ id, name, state, labels: tags }: typeof Sandbox.Type): CloudMachine {
  const threadId = tags?.[THREAD_LABEL];
  const project = tags?.[PROJECT_LABEL];
  return {
    id,
    name,
    state: machineState(state),
    ...(threadId ? { threadId } : {}),
    ...(project ? { project } : {}),
  };
}

const httpStatuses = new WeakMap<Error, number>();

const httpError = (status: number) => {
  const error = new Error(`Daytona request failed (HTTP ${status}).`);
  httpStatuses.set(error, status);
  return error;
};

const httpStatus = (error: unknown) =>
  error instanceof Error ? (httpStatuses.get(error) ?? null) : null;
const lacksScope = (error: unknown) => httpStatus(error) === 401 || httpStatus(error) === 403;

// A snapshot in one of these states will not become usable by waiting.
const unusableSnapshot = new Set(["inactive", "error", "build_failed", "removing"]);

function sandboxId(id: string) {
  if (!id || id === "." || id === "..") throw new Error("Invalid Daytona sandbox ID.");
  return encodeURIComponent(id);
}

async function read<A>(response: Response, schema: Schema.Schema<A>) {
  const data: unknown = await response.json().catch(() => null);
  if (!Schema.is(schema)(data)) throw new Error("Invalid Daytona response.");
  return data;
}

export function createDaytonaProvider(
  request: typeof fetch,
  { pollMs = BUILD_POLL_MS }: { readonly pollMs?: number } = {},
): CloudMachineProvider {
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
    } catch {
      if (signal.aborted) throw new DOMException("Daytona request cancelled.", "AbortError");
      // The transport error can include the response body or request target.
      throw new Error("Daytona request failed.");
    }
    if (!response.ok) throw httpError(response.status);
    return response;
  }

  async function pause(signal: AbortSignal) {
    try {
      await Effect.runPromise(Effect.sleep(pollMs), { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }

  // The state of the named snapshot: null when it does not exist, undefined when the key may not read it.
  async function snapshotState(signal: AbortSignal) {
    try {
      const response = await send("GET", `${snapshots}/${DEFAULT_SNAPSHOT}`, signal);
      return (await read(response, Snapshot)).state;
    } catch (error) {
      if (httpStatus(error) === 404) return null;
      if (lacksScope(error)) return undefined;
      throw error;
    }
  }

  async function waitForSnapshot(signal: AbortSignal) {
    for (let poll = 0; poll < BUILD_POLLS; poll++) {
      const state = await snapshotState(signal);
      if (state === "active") return;
      if (state === null || state === undefined || unusableSnapshot.has(state)) break;
      await pause(signal);
    }
    throw new Error("Daytona environment image failed.");
  }

  async function waitForBuild(id: string, signal: AbortSignal) {
    for (let poll = 0; poll < BUILD_POLLS; poll++) {
      const built = machine(
        await read(await send("GET", `${sandboxes}/${sandboxId(id)}`, signal), Sandbox),
      );
      if (built.state === "running") return built;
      if (built.state !== "starting") break;
      await pause(signal);
    }
    throw new Error("Daytona environment build failed.");
  }

  // Cheapest first: an existing snapshot, then one this key may cache, then a build for this sandbox alone.
  async function prepareImage(signal: AbortSignal, announce: () => void) {
    const state = await snapshotState(signal);
    if (state === "active") return "snapshot";
    if (state === undefined || (state !== null && unusableSnapshot.has(state))) return "inline";
    announce();
    if (state === null) {
      try {
        await send("POST", snapshots, signal, {
          name: DEFAULT_SNAPSHOT,
          buildInfo: { dockerfileContent: DAYTONA_DOCKERFILE },
          ...RESOURCES,
        });
      } catch (error) {
        if (lacksScope(error)) return "inline";
        // Another client began the same snapshot first.
        if (httpStatus(error) !== 409) throw error;
      }
    }
    await waitForSnapshot(signal);
    return "snapshot";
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
    async create(
      { name, autoStopInterval, snapshot, onPreparingImage, threadId, project },
      signal,
    ) {
      const base = {
        name,
        user: "daytona",
        public: false,
        labels: {
          ...labels,
          ...(threadId ? { [THREAD_LABEL]: threadId } : {}),
          ...(project ? { [PROJECT_LABEL]: project } : {}),
        },
        autoStopInterval,
      };
      if (snapshot !== undefined && snapshot !== DEFAULT_SNAPSHOT) {
        return machine(
          await read(await send("POST", sandboxes, signal, { ...base, snapshot }), Sandbox),
        );
      }
      let announced = false;
      const announce = () => {
        if (announced) return;
        announced = true;
        onPreparingImage?.();
      };
      if ((await prepareImage(signal, announce)) === "snapshot") {
        const body = { ...base, snapshot: DEFAULT_SNAPSHOT };
        return machine(await read(await send("POST", sandboxes, signal, body), Sandbox));
      }
      announce();
      const body = { ...base, buildInfo: { dockerfileContent: DAYTONA_DOCKERFILE }, ...RESOURCES };
      const created = machine(await read(await send("POST", sandboxes, signal, body), Sandbox));
      try {
        return await waitForBuild(created.id, signal);
      } catch (error) {
        // The caller never learns this ID, so nothing else can stop the build's compute.
        await send(
          "DELETE",
          `${sandboxes}/${sandboxId(created.id)}`,
          AbortSignal.timeout(30_000),
        ).catch(() => undefined);
        throw error;
      }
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
    async stopDesktop(id, signal) {
      await send("POST", `${toolbox}/${sandboxId(id)}/computeruse/stop`, signal);
    },
    async sshAccess(id, signal) {
      const response = await send("POST", `${sandboxes}/${sandboxId(id)}/ssh-access`, signal);
      return (await read(response, SshAccess)).token;
    },
  };
}
