import * as Schema from "effect/Schema";

/** The desktop has no Vercel account saved, so a sandbox cannot be started. */
export class CloudAccountRequired extends Schema.TaggedError<CloudAccountRequired>()(
  "CloudAccountRequired",
  {},
) {
  override get message(): string {
    return "Cloud account required";
  }
}

/**
 * The session ended and Vercel no longer has a filesystem snapshot to boot.
 * A stopped VM cannot be resumed; only a snapshot can, and this one is gone.
 */
export class CloudMachineExpired extends Schema.TaggedError<CloudMachineExpired>()(
  "CloudMachineExpired",
  {},
) {
  override get message(): string {
    return "Cloud machine expired";
  }
}

const cloudAccountRequiredSchema = Schema.is(CloudAccountRequired);
const cloudMachineExpiredSchema = Schema.is(CloudMachineExpired);

export function isCloudAccountRequired(error: unknown): error is CloudAccountRequired {
  return (
    cloudAccountRequiredSchema(error) ||
    (error instanceof Error && error.name === "CloudAccountRequired")
  );
}

export function isCloudMachineExpired(error: unknown): error is CloudMachineExpired {
  return (
    cloudMachineExpiredSchema(error) ||
    (error instanceof Error && error.name === "CloudMachineExpired")
  );
}
