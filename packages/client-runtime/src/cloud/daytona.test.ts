import { describe, expect, it, vi } from "vite-plus/test";
import { createDaytonaProvider } from "./daytona.ts";
import { DAYTONA_DOCKERFILE } from "./dockerfile.ts";

const api = "https://app.daytona.io/api/sandbox";
const toolbox = "https://proxy.app.daytona.io/toolbox";
const sandbox = { id: "abc", name: "workspace", labels: { t3code: "true" }, state: "started" };

function setup(...responses: Response[]) {
  const request = vi.fn<typeof fetch>();
  for (const response of responses) request.mockResolvedValueOnce(response);
  const provider = createDaytonaProvider(request);
  const { signal } = new AbortController();
  return { provider, request, signal };
}

type Reply = readonly [status: number, body?: unknown];

// Routes by method and path. A route repeats its last reply once its queue is spent.
function fakeDaytona(routes: Record<string, ReadonlyArray<Reply | (() => Reply)>>) {
  const queues = new Map(Object.entries(routes).map(([key, replies]) => [key, [...replies]]));
  const calls: Array<{ route: string; body: unknown }> = [];
  const request = vi.fn<typeof fetch>(async (url, init) => {
    const route = `${init?.method} ${new URL(String(url)).pathname}`;
    calls.push({ route, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const queue = queues.get(route);
    const next = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (!next) throw new Error(`unexpected ${route}`);
    const [status, body] = typeof next === "function" ? next() : next;
    return body === undefined ? new Response(null, { status }) : Response.json(body, { status });
  });
  const provider = createDaytonaProvider(request, { pollMs: 0 });
  return {
    provider,
    request,
    calls,
    routes: () => calls.map(({ route }) => route),
    bodyOf: (route: string) => calls.find((call) => call.route === route)?.body,
  };
}

const snapshotRoute = "GET /api/snapshots/t3code-v2";
const input = { name: sandbox.name, autoStopInterval: 45 };

describe("Daytona environment image", () => {
  it("creates from the existing snapshot without building anything", async () => {
    const preparing = vi.fn();
    const daytona = fakeDaytona({
      [snapshotRoute]: [[200, { state: "active" }]],
      "POST /api/sandbox": [[200, { ...sandbox, state: "creating" }]],
    });
    const created = await daytona.provider.create(
      { ...input, onPreparingImage: preparing },
      new AbortController().signal,
    );
    expect(created.state).toBe("starting");
    expect(daytona.routes()).toEqual([snapshotRoute, "POST /api/sandbox"]);
    expect(daytona.bodyOf("POST /api/sandbox")).toEqual({
      name: sandbox.name,
      labels: sandbox.labels,
      public: false,
      user: "daytona",
      snapshot: "t3code-v2",
      autoStopInterval: 45,
    });
    expect(daytona.request.mock.calls[1]![1]).toMatchObject({
      redirect: "error",
      headers: { "Content-Type": "application/json" },
    });
    expect(preparing).not.toHaveBeenCalled();
  });

  it("tags a machine with its thread and project, and reads them back when listing", async () => {
    const tags = { t3code_thread_id: "thread-1234abcd", t3code_project: "app" };
    const daytona = fakeDaytona({
      [snapshotRoute]: [[200, { state: "active" }]],
      "POST /api/sandbox": [[200, { ...sandbox, labels: { ...sandbox.labels, ...tags } }]],
      "GET /api/sandbox": [
        [
          200,
          { items: [{ ...sandbox, labels: { ...sandbox.labels, ...tags } }], nextCursor: null },
        ],
      ],
    });
    await daytona.provider.create(
      { ...input, threadId: "thread-1234abcd", project: "app" },
      new AbortController().signal,
    );
    expect(daytona.bodyOf("POST /api/sandbox")).toMatchObject({
      labels: { t3code: "true", ...tags },
    });
    const [listed] = await daytona.provider.list(new AbortController().signal);
    expect(listed).toMatchObject({ threadId: "thread-1234abcd", project: "app" });
  });

  it("waits for a snapshot that is still building", async () => {
    const preparing = vi.fn();
    const daytona = fakeDaytona({
      [snapshotRoute]: [
        [200, { state: "pending" }],
        [200, { state: "building" }],
        [200, { state: "active" }],
      ],
      "POST /api/sandbox": [[200, sandbox]],
    });
    await daytona.provider.create(
      { ...input, onPreparingImage: preparing },
      new AbortController().signal,
    );
    expect(daytona.routes()).toEqual([
      snapshotRoute,
      snapshotRoute,
      snapshotRoute,
      "POST /api/sandbox",
    ]);
    expect(preparing).toHaveBeenCalledOnce();
  });

  it("caches a missing snapshot from the embedded Dockerfile, then creates from it", async () => {
    const preparing = vi.fn();
    const daytona = fakeDaytona({
      [snapshotRoute]: [[404], [200, { state: "building" }], [200, { state: "active" }]],
      "POST /api/snapshots": [[200, { state: "pending" }]],
      "POST /api/sandbox": [[200, sandbox]],
    });
    await daytona.provider.create(
      { ...input, onPreparingImage: preparing },
      new AbortController().signal,
    );
    expect(daytona.routes()).toEqual([
      snapshotRoute,
      "POST /api/snapshots",
      snapshotRoute,
      snapshotRoute,
      "POST /api/sandbox",
    ]);
    expect(daytona.bodyOf("POST /api/snapshots")).toEqual({
      name: "t3code-v2",
      buildInfo: { dockerfileContent: DAYTONA_DOCKERFILE },
      cpu: 2,
      memory: 4,
      disk: 8,
    });
    expect(daytona.bodyOf("POST /api/sandbox")).toMatchObject({ snapshot: "t3code-v2" });
    expect(preparing).toHaveBeenCalledOnce();
    // The image Daytona builds sends GitHub ssh URLs over https, as Daytona blocks outbound SSH.
    const { buildInfo } = daytona.bodyOf("POST /api/snapshots") as {
      buildInfo: { dockerfileContent: string };
    };
    expect(buildInfo.dockerfileContent).toContain(
      'git config --system url."https://github.com/".insteadOf "git@github.com:"',
    );
    expect(buildInfo.dockerfileContent).toContain(
      'git config --system --add url."https://github.com/".insteadOf "ssh://git@github.com/"',
    );
  });

  it("puts provider env on the create body and never in labels", async () => {
    const daytona = fakeDaytona({
      [snapshotRoute]: [[200, { state: "active" }]],
      "POST /api/sandbox": [[200, sandbox]],
    });
    await daytona.provider.create(
      {
        ...input,
        env: { CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth", OPENAI_API_KEY: "secret-openai" },
      },
      new AbortController().signal,
    );
    const body = daytona.bodyOf("POST /api/sandbox") as {
      env?: Record<string, string>;
      labels?: Record<string, string>;
    };
    expect(body.env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth",
      OPENAI_API_KEY: "secret-openai",
    });
    expect(JSON.stringify(body.labels ?? {})).not.toMatch(/secret-/);
  });

  it.each([401, 403])(
    "builds inside the sandbox when the key cannot create snapshots (HTTP %i)",
    async (status) => {
      const preparing = vi.fn();
      const daytona = fakeDaytona({
        [snapshotRoute]: [[404]],
        "POST /api/snapshots": [[status]],
        "POST /api/sandbox": [[200, { ...sandbox, state: "pending_build" }]],
        "GET /api/sandbox/abc": [
          [200, { ...sandbox, state: "pending_build" }],
          [200, { ...sandbox, state: "building_snapshot" }],
          [200, sandbox],
        ],
      });
      const created = await daytona.provider.create(
        { ...input, onPreparingImage: preparing },
        new AbortController().signal,
      );
      expect(created).toEqual({ id: "abc", name: "workspace", state: "running" });
      expect(daytona.routes()).toEqual([
        snapshotRoute,
        "POST /api/snapshots",
        "POST /api/sandbox",
        "GET /api/sandbox/abc",
        "GET /api/sandbox/abc",
        "GET /api/sandbox/abc",
      ]);
      const body = daytona.bodyOf("POST /api/sandbox");
      expect(body).toEqual({
        name: sandbox.name,
        labels: sandbox.labels,
        public: false,
        user: "daytona",
        autoStopInterval: 45,
        buildInfo: { dockerfileContent: DAYTONA_DOCKERFILE },
        cpu: 2,
        memory: 4,
        disk: 8,
      });
      expect(body).not.toHaveProperty("snapshot");
      expect(preparing).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["a key that cannot read snapshots", [403]],
    ["a snapshot that failed to build", [200, { state: "build_failed" }]],
    ["a snapshot that was deactivated", [200, { state: "inactive" }]],
  ] as const)(
    "falls back to a sandbox build for %s without touching the snapshot",
    async (_, reply) => {
      const daytona = fakeDaytona({
        [snapshotRoute]: [reply],
        "POST /api/sandbox": [[200, sandbox]],
        "GET /api/sandbox/abc": [[200, sandbox]],
      });
      await daytona.provider.create(input, new AbortController().signal);
      expect(daytona.routes()).toEqual([
        snapshotRoute,
        "POST /api/sandbox",
        "GET /api/sandbox/abc",
      ]);
      expect(daytona.bodyOf("POST /api/sandbox")).toHaveProperty("buildInfo");
    },
  );

  it("joins a snapshot another client began creating", async () => {
    const daytona = fakeDaytona({
      [snapshotRoute]: [[404], [200, { state: "active" }]],
      "POST /api/snapshots": [[409]],
      "POST /api/sandbox": [[200, sandbox]],
    });
    await daytona.provider.create(input, new AbortController().signal);
    expect(daytona.routes()).toEqual([
      snapshotRoute,
      "POST /api/snapshots",
      snapshotRoute,
      "POST /api/sandbox",
    ]);
  });

  it("passes a custom snapshot straight through", async () => {
    const daytona = fakeDaytona({ "POST /api/sandbox": [[200, sandbox]] });
    await daytona.provider.create(
      { ...input, snapshot: "team-image" },
      new AbortController().signal,
    );
    expect(daytona.routes()).toEqual(["POST /api/sandbox"]);
    expect(daytona.bodyOf("POST /api/sandbox")).toMatchObject({ snapshot: "team-image" });
    expect(daytona.bodyOf("POST /api/sandbox")).not.toHaveProperty("buildInfo");
  });

  it("surfaces unexpected snapshot lookup failures instead of building blind", async () => {
    const daytona = fakeDaytona({ [snapshotRoute]: [[500]] });
    await expect(daytona.provider.create(input, new AbortController().signal)).rejects.toThrow(
      /^Daytona request failed \(HTTP 500\)\.$/,
    );
    expect(daytona.routes()).toEqual([snapshotRoute]);
  });

  it("stops waiting on a snapshot build when cancelled, creating nothing", async () => {
    const controller = new AbortController();
    const daytona = fakeDaytona({
      [snapshotRoute]: [
        [404],
        [200, { state: "building" }],
        () => {
          controller.abort();
          return [200, { state: "building" }];
        },
      ],
      "POST /api/snapshots": [[200, { state: "pending" }]],
    });
    await expect(daytona.provider.create(input, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(daytona.routes()).not.toContain("POST /api/sandbox");
  });

  it("destroys a sandbox whose build is cancelled, since no caller can learn its id", async () => {
    const controller = new AbortController();
    const daytona = fakeDaytona({
      [snapshotRoute]: [[403]],
      "POST /api/sandbox": [[200, { ...sandbox, state: "pending_build" }]],
      "GET /api/sandbox/abc": [
        () => {
          controller.abort();
          return [200, { ...sandbox, state: "building_snapshot" }];
        },
      ],
      "DELETE /api/sandbox/abc": [[200]],
    });
    await expect(daytona.provider.create(input, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(daytona.routes().at(-1)).toBe("DELETE /api/sandbox/abc");
  });

  it("destroys a sandbox whose build fails", async () => {
    const daytona = fakeDaytona({
      [snapshotRoute]: [[403]],
      "POST /api/sandbox": [[200, { ...sandbox, state: "pending_build" }]],
      "GET /api/sandbox/abc": [[200, { ...sandbox, state: "build_failed" }]],
      "DELETE /api/sandbox/abc": [[200]],
    });
    await expect(daytona.provider.create(input, new AbortController().signal)).rejects.toThrow(
      /^Daytona environment build failed\.$/,
    );
    expect(daytona.routes().at(-1)).toBe("DELETE /api/sandbox/abc");
  });
});

describe("Daytona cloud machines", () => {
  it("filters every cursor page on both sides and returns no raw sandbox metadata", async () => {
    const { provider, request, signal } = setup(
      Response.json({
        items: [
          { ...sandbox, labels: {} },
          { ...sandbox, labels: { t3code: "false" } },
        ],
        nextCursor: "page+/=",
      }),
      Response.json({
        items: [
          { ...sandbox, env: { PRIVATE: "sensitive" } },
          { ...sandbox, id: "def", state: "archived" },
        ],
        nextCursor: null,
      }),
    );
    expect(await provider.list(signal)).toEqual([
      { id: "abc", name: "workspace", state: "running" },
      { id: "def", name: "workspace", state: "stopped" },
    ]);
    const urls = request.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map((url) => url.searchParams.get("cursor"))).toEqual([null, "page+/="]);
    for (const url of urls) {
      expect(url.origin + url.pathname).toBe(api);
      expect(url.searchParams.get("labels")).toBe('{"t3code":"true"}');
    }
  });

  it("wakes a paused VM through start and maps the resume transition", async () => {
    const { provider, request, signal } = setup(
      Response.json({ ...sandbox, state: "paused" }),
      new Response(null, { status: 204 }),
      Response.json({ ...sandbox, state: "resuming" }),
    );
    expect((await provider.status("abc", signal)).state).toBe("paused");
    await provider.resume?.("abc", signal);
    expect(request).toHaveBeenLastCalledWith(
      `${api}/abc/start`,
      expect.objectContaining({ method: "POST", signal }),
    );
    expect((await provider.status("abc", signal)).state).toBe("starting");
  });

  it("uses the toolbox for execution and suppresses command output on failure", async () => {
    const { provider, request, signal } = setup(
      Response.json({ exitCode: 0, result: "stdout\n" }),
      Response.json({ code: 1, result: "private output" }),
    );
    expect(await provider.exec("abc", "pwd", signal)).toBe("stdout\n");
    expect(request).toHaveBeenCalledWith(
      `${toolbox}/abc/process/execute`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ command: "pwd", timeout: 120 }),
        signal,
      }),
    );
    await expect(provider.exec("abc", "private command", signal)).rejects.toThrow(
      /^Daytona command failed\.$/,
    );
  });

  it("starts Computer Use and signs only the requested ports, without sending the key to previews", async () => {
    const host = "https://3773-signed.proxy.daytona.work";
    const desktop = "https://6080-signed.proxy.daytona.work";
    const { provider, request, signal } = setup(
      Response.json({ url: host }),
      new Response(null, { status: 204 }),
      Response.json({ url: desktop }),
      Response.json({ sshCommand: "ignored", token: "ssh-ticket" }),
    );
    expect(await provider.getConnection("abc", 3773, signal)).toBe(host);
    expect(await provider.desktop?.("abc", signal)).toBe(
      `${desktop}/vnc.html?autoconnect=true&resize=scale`,
    );
    expect(await provider.sshAccess?.("abc", signal)).toBe("ssh-ticket");
    expect(request.mock.calls.map(([url, init]) => [init?.method, url])).toEqual([
      ["GET", `${api}/abc/ports/3773/signed-preview-url?expiresInSeconds=3600`],
      ["POST", `${toolbox}/abc/computeruse/start`],
      ["GET", `${api}/abc/ports/6080/signed-preview-url?expiresInSeconds=3600`],
      ["POST", `${api}/abc/ssh-access`],
    ]);
  });

  it("never propagates provider bodies, malformed JSON, signed links or transport messages", async () => {
    const { provider, request, signal } = setup(
      new Response("private body", { status: 403, statusText: "private status" }),
      new Response("private JSON"),
      Response.json({ url: "http://private.invalid/" }),
    );
    request.mockRejectedValueOnce(new Error("private network detail"));
    await expect(provider.destroy("abc", signal)).rejects.toThrow(
      /^Daytona request failed \(HTTP 403\)\.$/,
    );
    await expect(provider.status("abc", signal)).rejects.toThrow(/^Invalid Daytona response\.$/);
    await expect(provider.getConnection("abc", 3773, signal)).rejects.toThrow(
      /^Invalid Daytona preview\.$/,
    );
    await expect(provider.start("abc", signal)).rejects.toThrow(/^Daytona request failed\.$/);
  });
});
