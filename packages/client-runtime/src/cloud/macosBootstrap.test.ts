// oxlint-disable effecttsgo/node-builtin-import -- runs the embedded shell script against stubbed commands in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { MACOS_BOOTSTRAP } from "./macosBootstrap.ts";

const DESCRIPTOR = '{"environmentId":"env"}';

// Every command the script could use to change the machine is a stub that records itself, so the
// test sees exactly what a run would have done.
function sandboxedRun(prepare: (root: string) => void) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bootstrap-"));
  try {
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    const log = NodePath.join(root, "calls.log");
    const stub = (name: string, body: string) => {
      NodeFS.writeFileSync(
        NodePath.join(bin, name),
        `#!/bin/bash\necho "${name} $*" >> "${log}"\n${body}\n`,
      );
      NodeFS.chmodSync(NodePath.join(bin, name), 0o755);
    };
    stub("sudo", 'case "$1" in chown) exit 0;; esac\nexec "$@"');
    stub(
      "curl",
      `case "$*" in
  *127.0.0.1:3773*) echo '${DESCRIPTOR}';;
  *-o*) while [ $# -gt 0 ]; do [ "$1" = -o ] && echo junk > "$2"; shift; done;;
esac`,
    );
    stub("npm", "exit 0");
    stub("sleep", "exit 0");
    stub(
      "git",
      `case "$*" in *--get-all*) printf 'git@github.com:\\nssh://git@github.com/\\n';; esac`,
    );
    prepare(root);
    const result = NodeChildProcess.spawnSync("bash", ["-c", MACOS_BOOTSTRAP], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: root,
        T3_PREFIX: NodePath.join(root, "t3"),
        T3_TOOLS_PREFIX: NodePath.join(root, "tools"),
      },
    });
    let calls = "";
    try {
      calls = NodeFS.readFileSync(log, "utf8");
    } catch {}
    return { ...result, calls };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

function pinned(root: string) {
  for (const [dir, version] of [
    ["t3", /T3_VERSION=(\S+)/u],
    ["tools", /TOOLS_VERSION="([^"]+)"/u],
  ] as const) {
    NodeFS.mkdirSync(NodePath.join(root, dir));
    NodeFS.writeFileSync(
      NodePath.join(root, dir, ".t3code-version"),
      version.exec(MACOS_BOOTSTRAP)?.[1] ?? "",
    );
  }
}

describe("macOS bootstrap", () => {
  it("installs nothing when the pinned versions are already in place", () => {
    const run = sandboxedRun(pinned);
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe(DESCRIPTOR);
    expect(run.calls).not.toMatch(/^(sudo|npm) /mu);
    expect(run.calls).not.toContain("github.com/pingdotgg");
    expect(run.calls).not.toContain("-o ");
  });

  it("rejects a download that does not match the pinned checksum, and installs nothing", () => {
    const run = sandboxedRun(() => {});
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("checksum");
    expect(run.calls).not.toMatch(/^(sudo|npm) /mu);
  });

  it("pins the release, serves on loopback and uses sudo only for install paths and git config", () => {
    expect(MACOS_BOOTSTRAP).toContain(
      "a9cb55a39c98e7d135e966edccc222a08c7ddba23c950e6730a3e045efd714b1",
    );
    expect(MACOS_BOOTSTRAP).toContain("darwin-arm64.tar.gz");
    expect(MACOS_BOOTSTRAP).toContain("--host 127.0.0.1 --port 3773");
    expect(MACOS_BOOTSTRAP).toContain('--prefix "$TOOLS_DIR"');
    expect(MACOS_BOOTSTRAP).toContain(
      "git config --system url.https://github.com/.insteadof 'git@github.com:'",
    );
    expect(MACOS_BOOTSTRAP).toContain("ssh://git@github.com/");
    const sudoCommands = [...MACOS_BOOTSTRAP.matchAll(/sudo (\w+)/gu)].map((match) => match[1]);
    expect(new Set(sudoCommands)).toEqual(new Set(["mkdir", "chown", "chmod", "find", "git"]));
  });
});
