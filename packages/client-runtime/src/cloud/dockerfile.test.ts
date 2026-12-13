// oxlint-disable effecttsgo/node-builtin-import -- compares the embedded copy with the repository's Dockerfile on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { DAYTONA_DOCKERFILE } from "./dockerfile.ts";

const source = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../../../infra/daytona/Dockerfile"),
  "utf8",
);

describe("embedded Daytona Dockerfile", () => {
  it("matches infra/daytona/Dockerfile verbatim", () => {
    expect(DAYTONA_DOCKERFILE).toBe(source);
  });

  it("rewrites GitHub ssh URLs to https at system level, as Daytona blocks outbound SSH", () => {
    expect(source).toMatch(/^USER daytona$/m);
    const beforeUser = source.slice(0, source.search(/^USER daytona$/m));
    expect(beforeUser).toContain('--system url."https://github.com/".insteadOf "git@github.com:"');
    expect(beforeUser).toContain(
      '--system --add url."https://github.com/".insteadOf "ssh://git@github.com/"',
    );
    expect(source).toContain(
      '--get-all url.https://github.com/.insteadof | grep -q "git@github.com:"',
    );
  });

  it("needs no build context, so it works as inline dockerfileContent", () => {
    expect(source).not.toMatch(/^\s*(?:COPY|ADD)\b/im);
  });
});
