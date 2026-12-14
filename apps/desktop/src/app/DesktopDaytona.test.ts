import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as NodeEvents from "node:events";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopDaytona from "./DesktopDaytona.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const input = { machineId: "sandbox-1", token: "fake-token", port: 3000 };
const encoder = new TextEncoder();
const setup = Effect.fn("setup")(function* (
  mode: "ready" | "pending" | "failed" = "ready",
  httpClient = HttpClient.make(() => Effect.die("unexpected Daytona request")),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const environment = DesktopEnvironment.layer({
    dirname: baseDir,
    homeDirectory: baseDir,
    platform: "linux",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: baseDir,
    isPackaged: true,
    resourcesPath: baseDir,
    runningUnderArm64Translation: false,
  }).pipe(Layer.provide(DesktopConfig.layerTest({ T3CODE_HOME: baseDir })));
  const renderer = Object.assign(new NodeEvents.EventEmitter(), { isDestroyed: () => false });
  const window = {
    webContents: renderer,
    isDestroyed: () => false,
  } as unknown as Electron.BrowserWindow;
  const windows = yield* ElectronWindow.make;
  yield* windows.setMain(window);
  const launched = yield* Deferred.make<void>();
  const stopped = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<void>();
  const commands: Array<{ args: ReadonlyArray<string>; config: string }> = [];
  let releases = 0;
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected pipeline");
      const args = command.args.map(String);
      const config = args[args.indexOf("-F") + 1]!;
      assert.match(
        yield* fs.readFileString(config),
        new RegExp(`^User ${input.token}\\n(Port \\d+\\n)?$`, "u"),
      );
      commands.push({ args, config });
      yield* Effect.addFinalizer(() => {
        releases++;
        return Deferred.succeed(stopped, undefined);
      });
      yield* Deferred.succeed(launched, undefined);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        exitCode: Effect.never,
        exitStatus: Deferred.await(exited).pipe(
          Effect.as({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) } as const),
        ),
        isRunning: Effect.succeed(mode !== "failed"),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout:
          mode === "pending"
            ? Stream.never
            : mode === "failed"
              ? Stream.empty
              : Stream.make(encoder.encode("ready\n")),
        stderr: Stream.make(encoder.encode(input.token)),
        all: Stream.empty,
        unref: Effect.succeed(Effect.void),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const storage = { backend: "gnome_libsecret", available: true };
  const dependencies = Layer.mergeAll(
    environment,
    Layer.succeed(ElectronWindow.ElectronWindow, windows),
    Layer.succeed(NetService.NetService, {
      ...NetService.make(),
      canListenOnHost: (_port, host) => Effect.succeed(host === "127.0.0.1"),
    }),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HttpClient.HttpClient, httpClient),
    Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
      isEncryptionAvailable: Effect.sync(() => storage.available),
      selectedStorageBackend: Effect.suspend(() => Effect.succeedSome(storage.backend)),
      encryptString: (value) => Effect.succeed(encoder.encode(value).reverse()),
      decryptString: (value) => Effect.succeed(new TextDecoder().decode(value.reverse())),
    }),
    NodeCrypto.layer,
  );
  const context = yield* Layer.build(DesktopDaytona.layer.pipe(Layer.provide(dependencies)));
  return {
    service: Context.get(context, DesktopDaytona.DesktopDaytona),
    keyPath: path.join(baseDir, "userdata", "daytona-api-key.enc"),
    fs,
    storage,
    renderer,
    commands,
    launched,
    stopped,
    exited,
    releases: () => releases,
  };
});

it.layer(Layer.mergeAll(NodeFileSystem.layer, Path.layer))("DesktopDaytona", (it) => {
  it.effect(
    "stores only ciphertext, refuses insecure backends and allows clearing while locked",
    () =>
      Effect.gen(function* () {
        const { service, storage, fs, keyPath } = yield* setup();
        assert.isNull(yield* service.readApiKey);
        yield* service.writeApiKey("test-key");
        assert.equal(
          yield* fs.readFileString(keyPath),
          Base64.encode(encoder.encode("test-key").reverse()),
        );
        assert.equal(yield* service.readApiKey, "test-key");
        storage.backend = "basic_text";
        yield* Effect.flip(service.writeApiKey("replacement"));
        storage.available = false;
        yield* Effect.flip(service.readApiKey);
        yield* service.writeApiKey(null);
        assert.isFalse(yield* fs.exists(keyPath));
      }),
  );

  it.effect("rejects invalid ports and injected config without disclosing credentials", () =>
    Effect.gen(function* () {
      const { service, commands } = yield* setup();
      for (const invalid of [
        { port: 2999 },
        { port: 10000 },
        { port: 3000.5 },
        { token: `${input.token}\nHostName other` },
        { token: "-option" },
      ]) {
        const failure = yield* Effect.flip(service.forward({ ...input, ...invalid }));
        assert.notInclude(JSON.stringify(failure), input.token);
      }
      assert.equal(commands.length, 0);
    }),
  );

  it.effect(
    "binds only loopback, removes the private config and tears down replaced and closed forwards",
    () =>
      Effect.gen(function* () {
        const { service, commands, fs, releases, renderer, stopped } = yield* setup();
        const port = yield* service.forward(input);
        const { args, config } = commands[0]!;
        assert.isAtLeast(port, 3000);
        assert.isAtMost(port, 9999);
        assert.equal(args.at(-1), "ssh.app.daytona.io");
        assert.notInclude(args.join(" "), input.token);
        assert.include(args, "ExitOnForwardFailure=yes");
        assert.equal(args[args.indexOf("-L") + 1], `127.0.0.1:${port}:127.0.0.1:3000`);
        assert.isFalse(yield* fs.exists(config));
        assert.equal(releases(), 0);
        yield* service.forward({ ...input, port: 9999 });
        yield* Deferred.await(stopped);
        assert.equal(releases(), 1);
        yield* service.forward({ ...input, machineId: "sandbox-2" });
        yield* service.close(input.machineId);
        assert.equal(releases(), 2);
        yield* service.closeAll;
        assert.equal(releases(), 3);
        assert.equal(renderer.listenerCount("destroyed"), 0);
      }),
  );

  it.effect("cancels an in-flight forward on renderer loss and cleans up its config", () =>
    Effect.gen(function* () {
      const { service, renderer, launched, commands, fs, releases } = yield* setup("pending");
      const pending = yield* Effect.forkChild(Effect.flip(service.forward(input)));
      yield* Deferred.await(launched);
      renderer.emit("destroyed");
      yield* Fiber.join(pending);
      assert.equal(releases(), 1);
      assert.isFalse(yield* fs.exists(commands[0]!.config));
      assert.equal(renderer.listenerCount("did-navigate"), 0);
    }),
  );

  it.effect("does not return a port or SSH diagnostics on startup failure", () =>
    Effect.gen(function* () {
      const { service, releases } = yield* setup("failed");
      const error = yield* Effect.flip(service.forward(input));
      assert.notInclude(JSON.stringify(error), input.token);
      assert.equal(releases(), 1);
    }),
  );

  it.effect("sends the stored key to Daytona and reports refusals as a bare status", () =>
    Effect.gen(function* () {
      const key = "test-key";
      const calls: Array<{ url: string; authorization: string | undefined }> = [];
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          calls.push({
            url: request.url,
            authorization: Option.getOrUndefined(Headers.get("authorization")(request.headers)),
          });
          const refused = request.url.endsWith("/missing");
          return HttpClientResponse.fromWeb(
            request,
            new Response(refused ? "private-body" : JSON.stringify({ ok: true }), {
              status: refused ? 403 : 200,
            }),
          );
        }),
      );
      const { service } = yield* setup("ready", httpClient);
      yield* service.writeApiKey(key);
      assert.isTrue(yield* service.hasApiKey);
      assert.deepEqual(
        yield* service.request({ method: "GET", url: "https://app.daytona.io/api/sandbox" }),
        { status: 200, body: JSON.stringify({ ok: true }) },
      );
      assert.equal(calls[0]?.authorization, `Bearer ${key}`);
      const refused = yield* service.request({
        method: "GET",
        url: "https://app.daytona.io/api/sandbox/missing",
      });
      assert.deepEqual(refused, { status: 403, body: "" });
      assert.equal(calls.length, 2);
    }),
  );

  it.effect("allows only the snapshot routes that image provisioning needs", () =>
    Effect.gen(function* () {
      const key = "test-key";
      const calls: Array<string> = [];
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          calls.push(`${request.method} ${new URL(request.url).pathname}`);
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
        }),
      );
      const { service } = yield* setup("ready", httpClient);
      yield* service.writeApiKey(key);
      const base = "https://app.daytona.io/api/snapshots";
      const allowed = [
        { method: "GET", url: base },
        { method: "GET", url: `${base}?limit=10` },
        { method: "GET", url: `${base}/t3code-v1` },
        { method: "POST", url: base, body: "{}" },
      ] as const;
      for (const request of allowed) yield* service.request(request);
      assert.deepEqual(calls, [
        "GET /api/snapshots",
        "GET /api/snapshots",
        "GET /api/snapshots/t3code-v1",
        "POST /api/snapshots",
      ]);

      const refused = [
        { method: "DELETE", url: base },
        { method: "POST", url: `${base}/t3code-v1`, body: "{}" },
        { method: "DELETE", url: `${base}/t3code-v1` },
        { method: "GET", url: `${base}/` },
        { method: "GET", url: `${base}/t3code-v1/activate` },
        { method: "GET", url: `${base}/../other` },
        { method: "GET", url: "https://app.daytona.io/api/snapshot" },
        { method: "GET", url: "http://app.daytona.io/api/snapshots" },
        { method: "GET", url: "https://evil.example/api/snapshots" },
        { method: "GET", url: "https://user:pass@app.daytona.io/api/snapshots" },
        { method: "GET", url: "https://app.daytona.io/api/other" },
      ] as const;
      for (const request of refused) {
        const error = yield* Effect.flip(service.request(request));
        assert.notInclude(JSON.stringify(error), key);
      }
      assert.equal(calls.length, allowed.length);
    }),
  );

  it.effect("drops the active forward when SSH exits on its own", () =>
    Effect.gen(function* () {
      const { service, stopped, exited, releases } = yield* setup();
      yield* service.forward(input);
      yield* Deferred.succeed(exited, undefined);
      yield* Deferred.await(stopped);
      yield* service.close(input.machineId);
      assert.equal(releases(), 1);
    }),
  );

  it.effect("learns a macOS toolbox host only from Daytona's own sandbox record", () =>
    Effect.gen(function* () {
      const calls: Array<{ line: string; idempotencyKey: string | undefined }> = [];
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          const { pathname } = new URL(request.url);
          calls.push({
            line: `${request.method} ${new URL(request.url).host}${pathname}`,
            idempotencyKey: Option.getOrUndefined(Headers.get("idempotency-key")(request.headers)),
          });
          const body =
            pathname === "/sandboxes/mac-1"
              ? { toolbox_proxy_url: "https://proxy.us.daytona.io/toolbox" }
              : pathname === "/sandboxes/rogue"
                ? { toolbox_proxy_url: "https://proxy.daytona.io.evil.test/toolbox" }
                : {};
          return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body)));
        }),
      );
      const { service } = yield* setup("ready", httpClient);
      yield* service.writeApiKey("test-key");
      const toolbox = {
        method: "POST",
        url: "https://proxy.us.daytona.io/toolbox/mac-1/processes",
        body: "{}",
      } as const;
      yield* Effect.flip(service.request(toolbox));
      yield* service.request({ method: "GET", url: "https://api.daytona.com/sandboxes/rogue" });
      yield* Effect.flip(
        service.request({ ...toolbox, url: "https://proxy.daytona.io.evil.test/toolbox/x" }),
      );
      yield* service.request({ method: "GET", url: "https://api.daytona.com/sandboxes/mac-1" });
      yield* service.request(toolbox);
      yield* Effect.flip(
        service.request({ ...toolbox, url: "https://proxy.us.daytona.io:8443/toolbox/x" }),
      );
      assert.deepEqual(
        calls.map(({ line }) => line),
        [
          "GET api.daytona.com/sandboxes/rogue",
          "GET api.daytona.com/sandboxes/mac-1",
          "POST proxy.us.daytona.io/toolbox/mac-1/processes",
        ],
      );
    }),
  );

  it.effect("allows the macOS routes and none that could renew or restart a Mac", () =>
    Effect.gen(function* () {
      const calls: Array<{ line: string; idempotencyKey: string | undefined }> = [];
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          calls.push({
            line: `${request.method} ${new URL(request.url).pathname}`,
            idempotencyKey: Option.getOrUndefined(Headers.get("idempotency-key")(request.headers)),
          });
          return HttpClientResponse.fromWeb(request, new Response("{}"));
        }),
      );
      const { service } = yield* setup("ready", httpClient);
      yield* service.writeApiKey("test-key");
      const api = "https://api.daytona.com";
      for (const request of [
        { method: "GET", url: `${api}/sandboxes?limit=200` },
        { method: "POST", url: `${api}/sandboxes/macos`, body: "{}" },
        { method: "POST", url: `${api}/sandboxes/mac-1/access-token`, body: "{}" },
        { method: "POST", url: `${api}/sandboxes/mac-1/start` },
        { method: "DELETE", url: `${api}/sandboxes/mac-1` },
        { method: "GET", url: `${api}/reservations?limit=100` },
        { method: "GET", url: `${api}/mac-catalog` },
        { method: "POST", url: `${api}/reservations`, body: "{}", idempotencyKey: "key-1" },
      ] as const) {
        yield* service.request(request);
      }
      assert.equal(calls.length, 8);
      assert.equal(calls.at(-1)?.idempotencyKey, "key-1");
      assert.isUndefined(calls[0]?.idempotencyKey);
      const refused = [
        { method: "POST", url: `${api}/sandboxes/mac-1/restart` },
        { method: "POST", url: `${api}/reservations/res-1/renew`, body: "{}" },
        { method: "POST", url: `${api}/reservations/bulk`, body: "{}" },
        { method: "DELETE", url: `${api}/reservations/res-1` },
        { method: "GET", url: "https://api.daytona.com.evil.test/reservations" },
        { method: "POST", url: `${api}/sandboxes/mac-1/start`, idempotencyKey: "key-1" },
        { method: "POST", url: `${api}/reservations`, idempotencyKey: "bad key" },
      ] as const;
      for (const request of refused) yield* Effect.flip(service.request(request));
      assert.equal(calls.length, 8);
    }),
  );

  it.effect("tunnels through a Mac's own gateway and keeps the server tunnel apart", () =>
    Effect.gen(function* () {
      const { service, commands, releases } = yield* setup();
      const gateway = { host: "ssh.us.daytona.io", port: 2222 };
      yield* service.forward({ ...input, port: 3773, gateway, slot: "server" });
      assert.equal(commands[0]?.args.at(-1), "ssh.us.daytona.io");
      yield* service.forward({ ...input, port: 5173, gateway });
      assert.equal(releases(), 0);
      yield* Effect.flip(
        service.forward({ ...input, gateway: { host: "ssh.evil.example", port: 22 } }),
      );
      yield* Effect.flip(service.forward({ ...input, gateway: { host: "-oProxy", port: 22 } }));
      assert.equal(commands.length, 2);
      yield* service.close(input.machineId);
      assert.equal(releases(), 2);
    }),
  );
});
