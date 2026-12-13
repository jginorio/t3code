import { describe, expect, it, vi } from "vite-plus/test";
import { createDaytonaProvider } from "./daytona.ts";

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

  it("creates private, discoverable machines from the pinned snapshot with the chosen idle policy", async () => {
    const { provider, request, signal } = setup(Response.json({ ...sandbox, state: "creating" }));
    const created = await provider.create({ name: sandbox.name, autoStopInterval: 45 }, signal);
    expect(created.state).toBe("starting");
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(api);
    expect(init).toMatchObject({
      method: "POST",
      signal,
      redirect: "error",
      headers: { "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      name: sandbox.name,
      labels: sandbox.labels,
      public: false,
      user: "daytona",
      snapshot: "t3code-v1",
      autoStopInterval: 45,
    });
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
