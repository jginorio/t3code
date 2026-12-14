import {
  CloudCredentialKindSchema,
  CloudCredentialStatusSchema,
  DesktopDaytonaRequest,
  DesktopDaytonaResponse,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopCloudCredentials from "../../app/DesktopCloudCredentials.ts";
import * as DesktopDaytona from "../../app/DesktopDaytona.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const hasDaytonaApiKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HAS_DAYTONA_API_KEY_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: () => Effect.flatMap(DesktopDaytona.DesktopDaytona, (daytona) => daytona.hasApiKey),
});

export const requestDaytona = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REQUEST_DAYTONA_CHANNEL,
  payload: DesktopDaytonaRequest,
  result: DesktopDaytonaResponse,
  handler: (request) =>
    Effect.flatMap(DesktopDaytona.DesktopDaytona, (daytona) => daytona.request(request)),
});

export const writeDaytonaApiKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.WRITE_DAYTONA_API_KEY_CHANNEL,
  payload: Schema.Unknown,
  result: Schema.Void,
  handler: (key) =>
    Effect.flatMap(DesktopDaytona.DesktopDaytona, (daytona) => daytona.writeApiKey(key)),
});

export const cloudProviderCredentialStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_PROVIDER_CREDENTIAL_STATUS_CHANNEL,
  payload: Schema.Void,
  result: CloudCredentialStatusSchema,
  handler: () =>
    Effect.flatMap(DesktopCloudCredentials.DesktopCloudCredentials, (store) => store.status),
});

// Only the cloud machine controller reads this, to inject into a sandbox. Settings never calls it.
export const cloudProviderCredentialInjection = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_PROVIDER_CREDENTIAL_INJECTION_CHANNEL,
  payload: Schema.Void,
  result: Schema.Struct({
    env: Schema.Record(Schema.String, Schema.String),
    codexAuthJson: Schema.NullOr(Schema.String),
  }),
  handler: () =>
    Effect.flatMap(DesktopCloudCredentials.DesktopCloudCredentials, (store) => store.injection),
});

export const writeCloudProviderCredential = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.WRITE_CLOUD_PROVIDER_CREDENTIAL_CHANNEL,
  payload: Schema.Struct({
    kind: CloudCredentialKindSchema,
    value: Schema.NullOr(Schema.String),
  }),
  result: Schema.Void,
  handler: ({ kind, value }) =>
    Effect.flatMap(DesktopCloudCredentials.DesktopCloudCredentials, (store) =>
      store.write(kind, value),
    ),
});

export const forwardDaytonaPort = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.FORWARD_DAYTONA_PORT_CHANNEL,
  payload: Schema.Unknown,
  result: Schema.Int,
  handler: (input) =>
    Effect.flatMap(DesktopDaytona.DesktopDaytona, (daytona) => daytona.forward(input)),
});

export const closeDaytonaForward = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOSE_DAYTONA_FORWARD_CHANNEL,
  payload: Schema.NonEmptyString.check(Schema.isTrimmed()),
  result: Schema.Void,
  handler: (machineId) =>
    Effect.flatMap(DesktopDaytona.DesktopDaytona, (daytona) => daytona.close(machineId)),
});
