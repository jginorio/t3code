import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  createDaytonaSend,
  daytonaProxyHost,
  httpStatus,
  isDaytonaHost,
  readDaytonaJson,
  sandboxPathId,
} from "./daytonaHttp.ts";
import type {
  CloudMachine,
  CloudMachineProvider,
  CloudSshGateway,
  MacControls,
  MacQuote,
  MacReservation,
} from "./provider.ts";

const api = "https://api.daytona.com";
const SERVER_PORT = 3773;
const MAC_IMAGE = "base-macos";
const THREAD_LABEL = "t3code_thread_id";
const PROJECT_LABEL = "t3code_project";
// Daytona refuses sandbox names that start like one of its own resource IDs.
const RESERVED_NAME_PREFIXES = [
  "sbx_",
  "vol_",
  "fn_",
  "img_",
  "snap_",
  "snap-",
  "build-",
  "refs",
  "by-digest",
  "prj-",
  "glb-",
];
// A desktop token only has to outlive the connect; a reconnect mints a fresh one.
const DESKTOP_TOKEN_TTL_SECONDS = 900;
const SSH_TOKEN_TTL_SECONDS = 3600;
// Smallest sandbox Daytona accepts, so a reservation without this much free cannot take one.
const MIN_SANDBOX = { cores: 4, memoryMib: 4096, diskMib: 81920 };
const EXEC_WAIT_MS = 60_000;
const EXEC_TIMEOUT_MS = 1_200_000;
const WAIT_CHUNK_MS = 30_000;
const MAX_PAGES = 50;

const Sandbox = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  class: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  toolbox_proxy_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reservation_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  region_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ssh_gateway_host: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ssh_gateway_port: Schema.optionalKey(Schema.NullOr(Schema.Int)),
});
type SandboxRecord = typeof Sandbox.Type;
const SandboxPage = Schema.Struct({
  sandboxes: Schema.Array(Sandbox),
  next_cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const AccessToken = Schema.Struct({ access_token: Schema.NonEmptyString });
const SignedPreview = Schema.Struct({ url: Schema.NonEmptyString });
const Resources = Schema.Struct({
  cores: Schema.Number,
  memory_mib: Schema.Number,
  disk_mib: Schema.Number,
});
const Reservation = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.String,
  region_id: Schema.String,
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  period_end: Schema.optionalKey(Schema.NullOr(Schema.String)),
  capacity: Schema.optionalKey(Schema.NullOr(Resources)),
  resources_used: Schema.optionalKey(Schema.NullOr(Resources)),
});
const ReservationPage = Schema.Struct({
  reservations: Schema.Array(Reservation),
  next_cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const Catalog = Schema.Struct({
  regions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      default_model: Schema.String,
      models: Schema.Array(
        Schema.Struct({
          available: Schema.Number,
          price: Schema.NullOr(
            Schema.Struct({
              currency: Schema.String,
              period_cents: Schema.Number,
              period_seconds: Schema.Number,
            }),
          ),
          model: Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            cores: Schema.Number,
            memory_mib: Schema.Number,
          }),
        }),
      ),
    }),
  ),
});
const Process = Schema.Struct({
  id: Schema.NonEmptyString,
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  logs: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        frames: Schema.Array(Schema.Struct({ channel: Schema.String, data: Schema.String })),
        eof: Schema.Boolean,
        nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
const LogPage = Schema.Struct({
  frames: Schema.Array(Schema.Struct({ channel: Schema.String, data: Schema.String })),
  eof: Schema.Boolean,
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const ExitResult = Schema.Struct({
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export class NoMacReservationError extends Schema.TaggedError<NoMacReservationError>()(
  "NoMacReservationError",
  {},
) {}

function machineState(status: string | null | undefined): CloudMachine["state"] {
  switch (status) {
    case "running":
      return "running";
    case "paused":
      return "paused";
    case "stopped":
      return "stopped";
    case "pausing":
    case "stopping":
    case "deleting":
      return "stopping";
    case "queued":
    case "pending":
    case "assigned":
    case "booting":
      return "starting";
    default:
      return "error";
  }
}

function machine(sandbox: SandboxRecord): CloudMachine {
  const threadId = sandbox.labels?.[THREAD_LABEL];
  const project = sandbox.labels?.[PROJECT_LABEL];
  return {
    id: sandbox.id,
    name: sandbox.name || sandbox.id,
    state: machineState(sandbox.status),
    os: "macos",
    ...(sandbox.reservation_id ? { reservationId: sandbox.reservation_id } : {}),
    ...(threadId ? { threadId } : {}),
    ...(project ? { project } : {}),
  };
}

function macName(name: string) {
  return RESERVED_NAME_PREFIXES.some((prefix) => name.startsWith(prefix)) ? `t3-${name}` : name;
}

function toolboxBase(value: string | null | undefined) {
  if (!value) throw new Error("Invalid Daytona toolbox.");
  const url = new URL(value);
  const host = daytonaProxyHost(url.origin);
  if (url.pathname.replace(/\/+$/u, "") !== "/toolbox" || url.search || url.hash) {
    throw new Error("Invalid Daytona toolbox.");
  }
  return { base: `https://${host}/toolbox`, host };
}

function reservation(record: typeof Reservation.Type): MacReservation {
  const { capacity, resources_used: used } = record;
  return {
    id: record.id,
    status: record.status,
    model: record.model ?? null,
    region: record.region_id,
    periodEnd: record.period_end ?? null,
    free: capacity
      ? {
          cores: capacity.cores - (used?.cores ?? 0),
          memoryMib: capacity.memory_mib - (used?.memory_mib ?? 0),
          diskMib: capacity.disk_mib - (used?.disk_mib ?? 0),
        }
      : null,
  };
}

/** A reservation a new or waking sandbox can run on without buying anything. */
export function reservationHasRoom(item: MacReservation, now: number) {
  if (item.status !== "active") return false;
  if (item.periodEnd !== null && Date.parse(item.periodEnd) <= now) return false;
  return (
    item.free !== null &&
    item.free.cores >= MIN_SANDBOX.cores &&
    item.free.memoryMib >= MIN_SANDBOX.memoryMib &&
    item.free.diskMib >= MIN_SANDBOX.diskMib
  );
}

export interface DaytonaMacosOptions {
  readonly pollMs?: number;
  /**
   * Reach the server through a signed preview URL instead of an SSH tunnel. Off until it is
   * confirmed to work on a real Mac; a machine made with it also exposes port 3773 at create.
   */
  readonly previewConnection?: boolean;
}

export function createDaytonaMacosProvider(
  request: typeof fetch,
  { pollMs = 1_000, previewConnection = false }: DaytonaMacosOptions = {},
): CloudMachineProvider & { readonly macos: MacControls } {
  const send = createDaytonaSend(request);
  const toolboxes = new Map<string, { base: string; host: string }>();

  async function pause(signal: AbortSignal) {
    try {
      await Effect.runPromise(Effect.sleep(pollMs), { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }

  async function sandbox(id: string, signal: AbortSignal) {
    const response = await send("GET", `${api}/sandboxes/${sandboxPathId(id)}`, signal);
    const record = await readDaytonaJson(response, Sandbox);
    if (record.toolbox_proxy_url) toolboxes.set(id, toolboxBase(record.toolbox_proxy_url));
    return record;
  }

  async function toolbox(id: string, signal: AbortSignal) {
    const known = toolboxes.get(id);
    if (known) return known;
    await sandbox(id, signal);
    const learned = toolboxes.get(id);
    if (!learned) throw new Error("Invalid Daytona toolbox.");
    return learned;
  }

  // Scoped to one sandbox and a few operations, so the API key never reaches a URL or a tunnel.
  async function mintToken(
    id: string,
    operations: readonly string[],
    ttlSeconds: number,
    signal: AbortSignal,
  ) {
    const response = await send(
      "POST",
      `${api}/sandboxes/${sandboxPathId(id)}/access-token`,
      signal,
      {
        operations,
        ports: [],
        ttl_seconds: ttlSeconds,
      },
    );
    return (await readDaytonaJson(response, AccessToken)).access_token;
  }

  async function reservations(signal: AbortSignal) {
    const found: MacReservation[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ limit: "100" });
      if (cursor) query.set("cursor", cursor);
      const response = await send("GET", `${api}/reservations?${query}`, signal);
      const body = await readDaytonaJson(response, ReservationPage);
      found.push(...body.reservations.map(reservation));
      cursor = body.next_cursor;
      if (!cursor) return found;
    }
    throw new Error("Invalid Daytona page cursor.");
  }

  async function logs(
    id: string,
    process: string,
    signal: AbortSignal,
    first: typeof LogPage.Type,
  ) {
    const { base } = await toolbox(id, signal);
    let page = first;
    let output = "";
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      for (const frame of page.frames) if (frame.channel === "stdout") output += frame.data;
      if (page.eof || !page.nextCursor) return output;
      const query = new URLSearchParams({ encoding: "text", cursor: page.nextCursor });
      const response = await send(
        "GET",
        `${base}/${sandboxPathId(id)}/processes/${encodeURIComponent(process)}/logs?${query}`,
        signal,
      );
      page = await readDaytonaJson(response, LogPage);
    }
    throw new Error("Daytona command output too long.");
  }

  async function start(id: string, signal: AbortSignal) {
    // Daytona buys a Mac for a start that finds none when auto-reserve is on, so check first.
    const record = await sandbox(id, signal);
    const now = await Effect.runPromise(Clock.currentTimeMillis);
    const held = await reservations(signal);
    const own = held.find((item) => item.id === record.reservation_id);
    const usable =
      (own !== undefined && own.status === "active") ||
      held.some((item) => item.region === record.region_id && reservationHasRoom(item, now));
    if (!usable) throw new NoMacReservationError();
    await send("POST", `${api}/sandboxes/${sandboxPathId(id)}/start`, signal);
  }

  async function catalog(signal: AbortSignal): Promise<MacQuote | null> {
    const response = await send("GET", `${api}/mac-catalog`, signal);
    for (const region of (await readDaytonaJson(response, Catalog)).regions) {
      const preferred = region.models.filter(
        (entry) => entry.available > 0 && entry.price !== null,
      );
      const entry =
        preferred.find((item) => item.model.id === region.default_model) ?? preferred[0];
      if (!entry?.price) continue;
      return {
        model: entry.model.id,
        modelName: entry.model.name,
        region: region.id,
        cores: entry.model.cores,
        memoryMib: entry.model.memory_mib,
        currency: entry.price.currency,
        periodCents: entry.price.period_cents,
        periodSeconds: entry.price.period_seconds,
        available: entry.available,
      };
    }
    return null;
  }

  const macos: MacControls = {
    reservations,
    quote: catalog,
    async reserve({ model, region, idempotencyKey }, signal) {
      if (!idempotencyKey.trim()) throw new Error("Reserving requires an idempotency key.");
      const response = await send(
        "POST",
        `${api}/reservations`,
        signal,
        // One period, never renewed on its own: the user buys more time by choice.
        { region_id: region, model, periods: 1, auto_renew: false },
        { "Idempotency-Key": idempotencyKey },
      );
      return reservation(await readDaytonaJson(response, Reservation));
    },
  };

  return {
    id: "daytona",
    macos,
    async list(signal) {
      const machines: CloudMachine[] = [];
      let cursor: string | null | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ limit: "200" });
        if (cursor) query.set("cursor", cursor);
        let body: typeof SandboxPage.Type;
        try {
          body = await readDaytonaJson(
            await send("GET", `${api}/sandboxes?${query}`, signal),
            SandboxPage,
          );
        } catch (error) {
          // 410 means this deployment lists through search, which this client does not use.
          if (httpStatus(error) === 410) return machines;
          throw error;
        }
        for (const item of body.sandboxes) {
          if (item.class === "macos" && item.labels?.t3code === "true")
            machines.push(machine(item));
        }
        cursor = body.next_cursor;
        if (!cursor) return machines;
      }
      throw new Error("Invalid Daytona page cursor.");
    },
    async create({ name, threadId, project, reservation: held, env }, signal) {
      // Without an explicit reservation Daytona would pick one, or buy a new one.
      if (!held?.id) throw new NoMacReservationError();
      const response = await send("POST", `${api}/sandboxes/macos`, signal, {
        image: MAC_IMAGE,
        name: macName(name),
        region_id: held.region,
        reservation: held.id,
        persistent: true,
        wait_seconds: 3,
        idempotency_key: SecureRandom.uuidV4Unsafe(),
        labels: {
          t3code: "true",
          ...(threadId ? { [THREAD_LABEL]: threadId } : {}),
          ...(project ? { [PROJECT_LABEL]: project } : {}),
        },
        ...(env && Object.keys(env).length > 0 ? { env } : {}),
        ...(previewConnection ? { ports: [{ port: SERVER_PORT, proto: "tcp" }] } : {}),
      });
      const created = await readDaytonaJson(response, Sandbox);
      if (created.toolbox_proxy_url)
        toolboxes.set(created.id, toolboxBase(created.toolbox_proxy_url));
      return machine({ ...created, labels: created.labels ?? null });
    },
    async status(id, signal) {
      return machine(await sandbox(id, signal));
    },
    start,
    async resume(id, signal) {
      await send("POST", `${api}/sandboxes/${sandboxPathId(id)}/resume`, signal);
    },
    async stop(id, signal) {
      await send("POST", `${api}/sandboxes/${sandboxPathId(id)}/stop`, signal);
    },
    async destroy(id, signal) {
      await send("DELETE", `${api}/sandboxes/${sandboxPathId(id)}`, signal);
      toolboxes.delete(id);
    },
    async exec(id, command, signal) {
      const { base } = await toolbox(id, signal);
      const root = `${base}/${sandboxPathId(id)}/processes`;
      const query = new URLSearchParams({ waitMs: String(EXEC_WAIT_MS), logs: "text" });
      const started = await readDaytonaJson(
        await send("POST", `${root}?${query}`, signal, {
          shellCommand: command,
          shell: "/bin/bash",
          login: true,
          timeoutMs: EXEC_TIMEOUT_MS,
        }),
        Process,
      );
      const finished = started.exitCode !== undefined && started.exitCode !== null;
      let exitCode = started.exitCode;
      while (exitCode === undefined || exitCode === null) {
        const wait = new URLSearchParams({ timeoutMs: String(WAIT_CHUNK_MS) });
        const result = await readDaytonaJson(
          await send("GET", `${root}/${encodeURIComponent(started.id)}/wait?${wait}`, signal),
          ExitResult,
        );
        if (result.reason === "lost" || result.reason === "failed") {
          throw new Error("Daytona command failed.");
        }
        exitCode = result.exitCode;
        if (exitCode === undefined || exitCode === null) await pause(signal);
      }
      if (exitCode !== 0) throw new Error("Daytona command failed.");
      // The inline page is complete only when the command had already finished when it was made.
      const first =
        finished && started.logs
          ? started.logs
          : await readDaytonaJson(
              await send(
                "GET",
                `${root}/${encodeURIComponent(started.id)}/logs?${new URLSearchParams({ encoding: "text" })}`,
                signal,
              ),
              LogPage,
            );
      return logs(id, started.id, signal, first);
    },
    // The server listens on the Mac's loopback and is reached through an SSH tunnel; a signed
    // preview URL is only used when `previewConnection` is on, and any failure there throws.
    async getConnection(id, port, signal) {
      if (!previewConnection) throw new Error("Preview is unavailable on macOS.");
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Invalid Daytona preview port.");
      }
      const response = await send(
        "POST",
        `${api}/sandboxes/${sandboxPathId(id)}/ports/${port}/signed-preview-urls`,
        signal,
      );
      const { url } = await readDaytonaJson(response, SignedPreview);
      const preview = new URL(url);
      if (preview.protocol !== "https:" || preview.username || preview.password) {
        throw new Error("Invalid Daytona preview.");
      }
      return url;
    },
    async desktop(id, signal) {
      const { host } = await toolbox(id, signal);
      const token = await mintToken(id, ["desktop"], DESKTOP_TOKEN_TTL_SECONDS, signal);
      return `wss://${host}/vnc/${sandboxPathId(id)}?daytona_token=${encodeURIComponent(token)}`;
    },
    async sshGateway(id, signal): Promise<CloudSshGateway> {
      const record = await sandbox(id, signal);
      const host = record.ssh_gateway_host;
      const port = record.ssh_gateway_port;
      if (
        !host ||
        !isDaytonaHost(host) ||
        !/^[a-z0-9.-]+$/u.test(host.toLowerCase()) ||
        !port ||
        port < 1 ||
        port > 65535
      ) {
        throw new Error("Invalid Daytona SSH gateway.");
      }
      const token = await mintToken(id, ["ssh"], SSH_TOKEN_TTL_SECONDS, signal);
      return { token, host: host.toLowerCase(), port };
    },
    async updateEnv(id, update, signal) {
      const { base } = await toolbox(id, signal);
      await send("POST", `${base}/${sandboxPathId(id)}/env`, signal, {
        set: update.set,
        unset: update.unset,
      });
    },
    async uploadFile(id, path, contents, signal) {
      const { base } = await toolbox(id, signal);
      const url = `${base}/${sandboxPathId(id)}/files/upload-v2?path=${encodeURIComponent(path)}`;
      await send("POST", url, signal, contents, {
        "Content-Type": "application/octet-stream",
      });
    },
    async setFilePermissions(id, path, permissions, signal) {
      const { base } = await toolbox(id, signal);
      const query = new URLSearchParams({ path, mode: permissions.mode });
      if (permissions.owner) query.set("owner", permissions.owner);
      await send("POST", `${base}/${sandboxPathId(id)}/files/permissions?${query}`, signal);
    },
    async deleteFile(id, path, signal) {
      const { base } = await toolbox(id, signal);
      await send(
        "DELETE",
        `${base}/${sandboxPathId(id)}/files?path=${encodeURIComponent(path)}`,
        signal,
      );
    },
  };
}
