# Daytona environment image for T3 Code Cloud Agents

Nobody has to build or register this image. When the first message is sent on a new thread set to
**Cloud**, T3 Code prepares it in the user's Daytona account from the Dockerfile in this folder. The
first sandbox waits for the build, which takes several minutes; the composer shows "Preparing
environment image…" and can cancel. Each Cloud thread gets its own sandbox, labelled
`t3code_thread_id` (and `t3code_project`), and Settings → Environments lists them for cleanup.

The app embeds the Dockerfile as `packages/client-runtime/src/cloud/dockerfile.ts`, so packaged
clients need no checkout. `dockerfile.test.ts` fails when the copy drifts, so after editing the
Dockerfile, update that constant to match. The Dockerfile must not use `COPY` or `ADD`: Daytona
receives only its text, with no build context.

## How the image is provisioned

For the default snapshot name `t3code-v2`, `create()` takes the first path that works:

1. **The snapshot exists and is active.** The sandbox is created from it, with no build.
   If it is still building, T3 Code waits for it.
2. **The snapshot is missing and the API key has `write:snapshots`.** T3 Code creates `t3code-v2`
   from the embedded Dockerfile, waits for it, then creates the sandbox from it. Every later
   machine takes path 1.
3. **The key lacks `write:snapshots`** (Daytona answers `401` or `403`), or the snapshot cannot be
   used (it failed to build or was deactivated). T3 Code builds the image inside the new sandbox
   instead. This needs only `write:sandboxes`, but every machine repeats the build.

Adding `write:snapshots` to the API key is optional. It only makes machines after the first start
faster. An operator who prefers to manage the snapshot can still create it ahead of time; path 1
then applies.

```sh
daytona-v0 snapshot create t3code-v2 --dockerfile infra/daytona/Dockerfile
```

Build the image locally from the repository root to check the pinned tools and CLI flags:

```sh
docker build --platform linux/amd64 -t t3code-v2 infra/daytona
```

## What the image contains

The image runs as `daytona` without sudo, with `T3CODE_CLOUD_MANAGED=1`. The server (`/opt/t3/t3`)
and Claude Code, Codex and GitHub CLI (`/opt/t3-tools/bin`) are linked into `/usr/local/bin`.
Keep credentials, checkouts and user state out of the image. When updating the pins, also refresh
the release checksums for T3 and GitHub CLI.

Daytona blocks outbound SSH (TCP 22), so a `git@github.com:` fetch, such as the Cursor SDK plugin
sync that Grok Build runs first, would hang until it times out. The image rewrites those URLs to
HTTPS in `/etc/gitconfig`, outside the home volume, and the desktop starts `t3 serve` with
`GIT_SSH_COMMAND` set to a short-timeout, non-interactive `ssh` so any other ssh URL fails fast.
The snapshot name is bumped (`t3code-v2`) whenever the image changes, so an older one is not reused.

The desktop runtime starts T3 on port 3773 through Daytona execution and starts
[Computer Use](https://www.daytona.io/docs/en/vnc-access/) on demand. Keep the sandbox private.
`t3 serve` prints pairing details: discard its output, wait for `/.well-known/t3/environment`,
then capture `t3 auth pairing create --json` as the same user and read `credential` in memory.
Never log either command's output.
