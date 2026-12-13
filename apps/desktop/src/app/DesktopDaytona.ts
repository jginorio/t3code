import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NetService from "@t3tools/shared/Net";
import { resolveSshCommand } from "@t3tools/ssh/command";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { DesktopDaytonaRequest, type DesktopDaytonaResponse } from "@t3tools/contracts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const minimum = 3000;
const maximum = 9999;
const loopback = "127.0.0.1";
const ForwardInput = Schema.Struct({
  machineId: Schema.NonEmptyString.check(Schema.isTrimmed()),
  token: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,4095}$/u)),
  port: Schema.Int.check(Schema.isBetween({ minimum, maximum })),
});
const isForwardInput = Schema.is(ForwardInput);
const isDaytonaRequest = Schema.is(DesktopDaytonaRequest);
const maximumBody = ByteSize.bytes(2_000_000);

export class DesktopDaytonaError extends Schema.TaggedError<DesktopDaytonaError>()(
  "DesktopDaytonaError",
  {
    operation: Schema.Literals(["key storage", "port forwarding", "request"]),
  },
) {
  override get message() {
    return `Daytona ${this.operation} failed.`;
  }
}

export class DesktopDaytona extends Context.Service<
  DesktopDaytona,
  {
    readonly readApiKey: Effect.Effect<string | null, DesktopDaytonaError>;
    readonly hasApiKey: Effect.Effect<boolean, DesktopDaytonaError>;
    readonly request: (
      input: unknown,
    ) => Effect.Effect<DesktopDaytonaResponse, DesktopDaytonaError>;
    readonly writeApiKey: (key: unknown) => Effect.Effect<void, DesktopDaytonaError>;
    readonly forward: (input: unknown) => Effect.Effect<number, DesktopDaytonaError>;
    readonly close: (machineId: string) => Effect.Effect<void>;
    readonly closeAll: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopDaytona") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const filePath = path.join(environment.stateDir, "daytona-api-key.enc");
  const storageContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const lock = yield* Semaphore.make(1);
  const storageError = () => new DesktopDaytonaError({ operation: "key storage" });
  const requireEncryption = Effect.gen(function* () {
    if (!(yield* safeStorage.isEncryptionAvailable)) return yield* storageError();
    // Electron's Linux basic_text backend uses a hard-coded password.
    if (environment.platform === "linux") {
      const backend = Option.getOrNull(yield* safeStorage.selectedStorageBackend);
      if (!backend || backend === "basic_text" || backend === "unknown") {
        return yield* storageError();
      }
    }
  });
  const readApiKey = Effect.gen(function* () {
    const encoded = yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (encoded === null) return null;
    yield* requireEncryption;
    return yield* safeStorage.decryptString(yield* Effect.fromResult(Base64.decode(encoded)));
  }).pipe(Effect.mapError(storageError), lock.withPermits(1));

  const hasApiKey = readApiKey.pipe(Effect.map((key) => key !== null));
  const requestError = () => new DesktopDaytonaError({ operation: "request" });
  // The key goes only to these routes, so a compromised renderer cannot aim it elsewhere.
  const allowedUrl = (method: string, value: string) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (url.origin === "https://proxy.app.daytona.io") {
      return url.pathname.startsWith("/toolbox/") ? url : null;
    }
    if (url.origin !== "https://app.daytona.io") return null;
    const { pathname } = url;
    if (pathname === "/api/sandbox" || pathname.startsWith("/api/sandbox/")) return url;
    if (pathname === "/api/snapshots") return method === "GET" || method === "POST" ? url : null;
    return method === "GET" && /^\/api\/snapshots\/[^/]+$/.test(pathname) ? url : null;
  };
  const request = Effect.fn("DesktopDaytona.request")(function* (input: unknown) {
    if (!isDaytonaRequest(input)) return yield* requestError();
    const url = allowedUrl(input.method, input.url);
    if (!url || (input.body !== undefined && input.body.length > 262_144))
      return yield* requestError();
    const key = yield* readApiKey;
    if (!key) return yield* requestError();
    const httpRequest = HttpClientRequest.make(input.method)(url).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${key}`),
      input.body === undefined
        ? (request) => request
        : HttpClientRequest.bodyText(input.body, "application/json"),
    );
    const response = yield* http.execute(httpRequest).pipe(
      Effect.timeout("130 seconds"),
      Effect.mapError(() => requestError()),
    );
    const body = response.text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, maximumBody),
      Effect.mapError(() => requestError()),
    );
    // Electron flattens a failed invoke into text, so the status travels as data.
    // A refusal's body can echo the request, so only a success returns one.
    if (response.status < 200 || response.status >= 300) {
      yield* Effect.ignore(body);
      return { status: response.status, body: "" };
    }
    return { status: response.status, body: yield* body };
  });

  const writeApiKey = Effect.fn("DesktopDaytona.writeApiKey")(
    function* (key: unknown) {
      if (key === null) return yield* fs.remove(filePath, { force: true });
      if (typeof key !== "string" || !key.trim()) return yield* storageError();
      yield* requireEncryption;
      const contents = Base64.encode(yield* safeStorage.encryptString(key));
      yield* writeFileStringAtomically({ filePath, contents }).pipe(Effect.provide(storageContext));
    },
    Effect.mapError(storageError),
    lock.withPermits(1),
  );

  const windows = yield* ElectronWindow.ElectronWindow;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ssh = yield* resolveSshCommand;
  const random = yield* SecureRandom.SecureRandom;
  const net = yield* NetService.NetService;
  const forwards = yield* FiberMap.make<string>();
  const forwardError = () => new DesktopDaytonaError({ operation: "port forwarding" });
  const choosePort = Effect.gen(function* () {
    for (let attempt = 0; attempt < 16; attempt++) {
      const port = yield* random.intBetween(minimum, maximum);
      if (yield* net.canListenOnHost(port, loopback)) return port;
    }
    return yield* forwardError();
  });

  const start = Effect.fn("DesktopDaytona.start")(
    function* (input: typeof ForwardInput.Type, localPort: number, lifetime: Scope.Scope) {
      // Keep the SSH username out of argv and diagnostics. The private config also
      // excludes any forwards or commands from the user's ssh_config.
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-daytona-" });
      const config = path.join(directory, "config");
      yield* fs.writeFileString(config, `User ${input.token}\n`, { flag: "wx", mode: 0o600 });
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            ssh,
            [
              "-F",
              config,
              "-N",
              "-T",
              "-o",
              "BatchMode=yes",
              "-o",
              "IdentityAgent=none",
              "-o",
              "PubkeyAuthentication=no",
              "-o",
              "StrictHostKeyChecking=accept-new",
              "-o",
              "ExitOnForwardFailure=yes",
              "-o",
              "ServerAliveInterval=15",
              "-o",
              "ServerAliveCountMax=3",
              // Only OpenSSH knows the bind succeeded; a TCP probe could hit a different listener.
              "-o",
              "PermitLocalCommand=yes",
              "-o",
              "LocalCommand=echo ready",
              "-L",
              `${loopback}:${localPort}:${loopback}:${input.port}`,
              "--",
              "ssh.app.daytona.io",
            ],
            { stdin: "ignore", stderr: "ignore", detached: false, forceKillAfter: "2 seconds" },
          ),
        )
        .pipe(Scope.provide(lifetime));
      const ready = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runHead,
      );
      if (!Option.contains(ready, "ready") || !(yield* child.isRunning)) {
        return yield* forwardError();
      }
      return child;
    },
    Effect.scoped,
    Effect.timeout("15 seconds"),
  );

  const forward = Effect.fn("DesktopDaytona.forward")(function* (input: unknown) {
    // Schema decoding errors can contain the rejected value, including credentials.
    if (!isForwardInput(input)) return yield* forwardError();
    const window = yield* windows.main;
    if (Option.isNone(window) || window.value.isDestroyed()) return yield* forwardError();
    const renderer = window.value.webContents;
    const ready = yield* Deferred.make<number>();
    const closed = Effect.callback<void>((resume) => {
      const cleanup = Effect.sync(() => {
        renderer.removeListener("destroyed", close);
        renderer.removeListener("render-process-gone", close);
        renderer.removeListener("did-navigate", close);
      });
      const close = () => resume(cleanup);
      if (renderer.isDestroyed()) return close();
      renderer.on("destroyed", close);
      renderer.on("render-process-gone", close);
      renderer.on("did-navigate", close);
      return cleanup;
    });
    const run = Effect.scoped(
      Effect.gen(function* () {
        const port = yield* choosePort;
        const child = yield* start(input, port, yield* Effect.scope);
        yield* Deferred.succeed(ready, port);
        yield* child.exitStatus;
      }),
    );
    const fiber = yield* FiberMap.run(forwards, input.machineId, Effect.raceFirst(closed, run));
    return yield* Effect.raceFirst(
      Deferred.await(ready),
      Fiber.await(fiber).pipe(Effect.andThen(Effect.fail(forwardError()))),
    );
  });

  return DesktopDaytona.of({
    readApiKey,
    hasApiKey,
    request,
    writeApiKey,
    forward,
    close: Effect.fn("DesktopDaytona.close")((machineId) => FiberMap.remove(forwards, machineId)),
    closeAll: FiberMap.clear(forwards),
  });
});

export const layer = Layer.effect(DesktopDaytona, make);
