import { DesktopDaytonaRequest, DesktopDaytonaResponse } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
