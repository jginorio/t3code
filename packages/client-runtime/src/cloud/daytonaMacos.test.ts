import { describe, expect, it, vi } from "vite-plus/test";
import { createDaytonaMacosProvider, NoMacReservationError } from "./daytonaMacos.ts";

type Reply = readonly [status: number, body?: unknown];

const toolboxUrl = "https://proxy.daytona.io/toolbox";
const sandbox = {
  id: "mac-1",
  name: "app-1234abcd",
  status: "running",
  class: "macos",
  labels: { t3code: "true" },
  toolbox_proxy_url: toolboxUrl,
  reservation_id: "res-1",
  region_id: "us",
  ssh_gateway_host: "ssh.us.daytona.io",
  ssh_gateway_port: 2222,
};
const gib = 1024;
const reservation = {
  id: "res-1",
  status: "active",
  region_id: "us",
  model: "m4-10c-16g",
  period_end: "2999-01-01T00:00:00Z",
  capacity: { cores: 10, memory_mib: 16 * gib, disk_mib: 400 * gib },
  resources_used: { cores: 0, memory_mib: 0, disk_mib: 0 },
};

// Routes by method and path. A route repeats its last reply once its queue is spent.
function fakeDaytona(routes: Record<string, ReadonlyArray<Reply>>, previewConnection = false) {
  const queues = new Map(Object.entries(routes).map(([key, replies]) => [key, [...replies]]));
  const calls: Array<{ route: string; body: unknown; headers: Headers }> = [];
  const request = vi.fn<typeof fetch>(async (url, init) => {
    const parsed = new URL(String(url));
    const route = `${init?.method} ${parsed.pathname}`;
    calls.push({
      route,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: new Headers(init?.headers),
    });
    const queue = queues.get(route);
    const next = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (!next) throw new Error(`unexpected ${route}`);
    const [status, body] = next;
    return body === undefined ? new Response(null, { status }) : Response.json(body, { status });
  });
  const provider = createDaytonaMacosProvider(request, { pollMs: 0, previewConnection });
  const signal = new AbortController().signal;
  return {
    provider,
    request,
    calls,
    signal,
    routes: () => calls.map(({ route }) => route),
    call: (route: string) => calls.find((entry) => entry.route === route),
  };
}

describe("macOS sandbox creation", () => {
  it("runs on the reservation it is given, and never asks Daytona to buy or renew one", async () => {
    const daytona = fakeDaytona({
      "POST /sandboxes/macos": [[202, { ...sandbox, status: "pending" }]],
    });
    const created = await daytona.provider.create(
      {
        name: sandbox.name,
        autoStopInterval: 30,
        os: "macos",
        threadId: "thread-1",
        reservation: { id: "res-1", region: "us" },
      },
      daytona.signal,
    );
    expect(created).toMatchObject({ id: "mac-1", state: "starting", os: "macos" });
    const body = daytona.call("POST /sandboxes/macos")?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      image: "base-macos",
      reservation: "res-1",
      region_id: "us",
      persistent: true,
    });
    expect(body.reservation).not.toBe("new");
    expect(body).not.toHaveProperty("auto_renew");
    expect(body).not.toHaveProperty("ports");
    expect(body.labels).toEqual({ t3code: "true", t3code_thread_id: "thread-1" });
    expect(typeof body.idempotency_key).toBe("string");
  });

  it("refuses to create without a reservation, before sending anything", async () => {
    const daytona = fakeDaytona({});
    await expect(
      daytona.provider.create({ name: "x", autoStopInterval: 30, os: "macos" }, daytona.signal),
    ).rejects.toBeInstanceOf(NoMacReservationError);
    expect(daytona.request).not.toHaveBeenCalled();
  });

  it("renames a sandbox whose name Daytona reserves for its own IDs", async () => {
    const daytona = fakeDaytona({ "POST /sandboxes/macos": [[202, sandbox]] });
    await daytona.provider.create(
      { name: "refs-1234", autoStopInterval: 30, reservation: { id: "res-1", region: "us" } },
      daytona.signal,
    );
    expect(daytona.call("POST /sandboxes/macos")?.body).toMatchObject({ name: "t3-refs-1234" });
  });

  it("exposes the server port at create only when the preview connection is on", async () => {
    const daytona = fakeDaytona({ "POST /sandboxes/macos": [[202, sandbox]] }, true);
    await daytona.provider.create(
      { name: "app", autoStopInterval: 30, reservation: { id: "res-1", region: "us" } },
      daytona.signal,
    );
    expect(daytona.call("POST /sandboxes/macos")?.body).toMatchObject({
      ports: [{ port: 3773, proto: "tcp" }],
    });
  });
});

describe("macOS access tokens", () => {
  it("mints a 15 minute desktop-only token and puts it on the VNC proxy URL", async () => {
    const daytona = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, sandbox]],
      "POST /sandboxes/mac-1/access-token": [[201, { access_token: "scoped-token" }]],
    });
    const url = await daytona.provider.desktop?.("mac-1", daytona.signal);
    expect(daytona.call("POST /sandboxes/mac-1/access-token")?.body).toEqual({
      operations: ["desktop"],
      ports: [],
      ttl_seconds: 900,
    });
    expect(url).toBe("wss://proxy.daytona.io/vnc/mac-1?daytona_token=scoped-token");
  });

  it("mints a one hour ssh-only token for the sandbox's own gateway", async () => {
    const daytona = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, sandbox]],
      "POST /sandboxes/mac-1/access-token": [[201, { access_token: "ssh-token" }]],
    });
    expect(await daytona.provider.sshGateway?.("mac-1", daytona.signal)).toEqual({
      token: "ssh-token",
      host: "ssh.us.daytona.io",
      port: 2222,
    });
    expect(daytona.call("POST /sandboxes/mac-1/access-token")?.body).toEqual({
      operations: ["ssh"],
      ports: [],
      ttl_seconds: 3600,
    });
  });

  it("will not send a token to a gateway or proxy outside Daytona", async () => {
    const gateway = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, { ...sandbox, ssh_gateway_host: "evil.example.com" }]],
    });
    await expect(gateway.provider.sshGateway?.("mac-1", gateway.signal)).rejects.toThrow();
    const proxy = fakeDaytona({
      "GET /sandboxes/mac-1": [
        [200, { ...sandbox, toolbox_proxy_url: "https://proxy.daytona.io.evil.test/toolbox" }],
      ],
    });
    await expect(proxy.provider.desktop?.("mac-1", proxy.signal)).rejects.toThrow();
    const insecure = fakeDaytona({
      "GET /sandboxes/mac-1": [
        [200, { ...sandbox, toolbox_proxy_url: "http://proxy.daytona.io/toolbox" }],
      ],
    });
    await expect(insecure.provider.desktop?.("mac-1", insecure.signal)).rejects.toThrow();
    expect(proxy.routes()).not.toContain("POST /sandboxes/mac-1/access-token");
  });
});

describe("Mac reservations", () => {
  it("quotes the catalog price without buying anything", async () => {
    const daytona = fakeDaytona({
      "GET /mac-catalog": [
        [
          200,
          {
            regions: [
              {
                id: "us",
                default_model: "m4-10c-16g",
                models: [
                  {
                    available: 0,
                    price: null,
                    model: { id: "m4pro-12c-24g", name: "M4 Pro", cores: 12, memory_mib: 24576 },
                  },
                  {
                    available: 2,
                    price: { currency: "usd", period_cents: 4800, period_seconds: 86400 },
                    model: { id: "m4-10c-16g", name: "Mac mini M4", cores: 10, memory_mib: 16384 },
                  },
                ],
              },
            ],
          },
        ],
      ],
    });
    expect(await daytona.provider.macos.quote(daytona.signal)).toEqual({
      model: "m4-10c-16g",
      modelName: "Mac mini M4",
      region: "us",
      cores: 10,
      memoryMib: 16384,
      currency: "usd",
      periodCents: 4800,
      periodSeconds: 86400,
      available: 2,
    });
    expect(daytona.routes()).toEqual(["GET /mac-catalog"]);
  });

  it("reserves one period with an idempotency key and no auto-renew", async () => {
    const daytona = fakeDaytona({ "POST /reservations": [[201, reservation]] });
    const reserved = await daytona.provider.macos.reserve(
      { model: "m4-10c-16g", region: "us", idempotencyKey: "key-1" },
      daytona.signal,
    );
    const call = daytona.call("POST /reservations");
    expect(call?.headers.get("Idempotency-Key")).toBe("key-1");
    expect(call?.body).toEqual({
      region_id: "us",
      model: "m4-10c-16g",
      periods: 1,
      auto_renew: false,
    });
    expect(reserved).toMatchObject({ id: "res-1", status: "active", region: "us" });
    await expect(
      daytona.provider.macos.reserve(
        { model: "m4-10c-16g", region: "us", idempotencyKey: " " },
        daytona.signal,
      ),
    ).rejects.toThrow();
    expect(daytona.routes()).toEqual(["POST /reservations"]);
  });
});

describe("waking a macOS sandbox", () => {
  it("starts only when an active reservation can hold it", async () => {
    const daytona = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, { ...sandbox, status: "stopped" }]],
      "GET /reservations": [[200, { reservations: [reservation] }]],
      "POST /sandboxes/mac-1/start": [[202, { id: "op", status: "pending" }]],
    });
    await daytona.provider.start("mac-1", daytona.signal);
    expect(daytona.routes()).toContain("POST /sandboxes/mac-1/start");
  });

  it("refuses to start when no reservation is left, so Daytona cannot auto-reserve one", async () => {
    const ended = { ...reservation, status: "released" };
    const daytona = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, { ...sandbox, status: "stopped" }]],
      "GET /reservations": [[200, { reservations: [ended] }]],
      "POST /sandboxes/mac-1/start": [[202]],
    });
    await expect(daytona.provider.start("mac-1", daytona.signal)).rejects.toBeInstanceOf(
      NoMacReservationError,
    );
    expect(daytona.routes()).not.toContain("POST /sandboxes/mac-1/start");
  });
});

describe("macOS sandbox commands and listing", () => {
  it("runs a command through the toolbox and returns its stdout only", async () => {
    const daytona = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, sandbox]],
      "POST /toolbox/mac-1/processes": [
        [
          201,
          {
            id: "p1",
            exitCode: 0,
            logs: {
              eof: true,
              frames: [
                { channel: "stdout", data: '{"environmentId":' },
                { channel: "stderr", data: "noise" },
                { channel: "stdout", data: '"env"}' },
              ],
            },
          },
        ],
      ],
    });
    expect(await daytona.provider.exec("mac-1", "echo hi", daytona.signal)).toBe(
      '{"environmentId":"env"}',
    );
    expect(daytona.call("POST /toolbox/mac-1/processes")?.body).toMatchObject({
      shellCommand: "echo hi",
    });
  });

  it("waits for a long command to finish, then reads its output", async () => {
    const daytona = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, sandbox]],
      "POST /toolbox/mac-1/processes": [[201, { id: "p1" }]],
      "GET /toolbox/mac-1/processes/p1/wait": [
        [200, { reason: "timed_out" }],
        [200, { exitCode: 0, reason: "exited" }],
      ],
      "GET /toolbox/mac-1/processes/p1/logs": [
        [200, { eof: true, frames: [{ channel: "stdout", data: "done" }] }],
      ],
    });
    expect(await daytona.provider.exec("mac-1", "long", daytona.signal)).toBe("done");
  });

  it("fails on a non-zero exit", async () => {
    const daytona = fakeDaytona({
      "GET /sandboxes/mac-1": [[200, sandbox]],
      "POST /toolbox/mac-1/processes": [[201, { id: "p1", exitCode: 1 }]],
    });
    await expect(daytona.provider.exec("mac-1", "false", daytona.signal)).rejects.toThrow(
      "Daytona command failed.",
    );
  });

  it("lists only this app's macOS sandboxes", async () => {
    const daytona = fakeDaytona({
      "GET /sandboxes": [
        [
          200,
          {
            sandboxes: [
              sandbox,
              { ...sandbox, id: "linux-1", class: "linux" },
              { ...sandbox, id: "other", labels: {} },
            ],
          },
        ],
      ],
    });
    expect((await daytona.provider.list(daytona.signal)).map(({ id }) => id)).toEqual(["mac-1"]);
  });
});
