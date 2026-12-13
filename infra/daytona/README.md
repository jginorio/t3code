# Daytona snapshot for T3 Code Cloud Agents

Build the Linux/amd64 image locally from the repository root to check the pinned tools and CLI flags:

```sh
docker build --platform linux/amd64 -t t3code-v1 infra/daytona
```

For deployment, an operator creates the `t3code-v1` **container snapshot** in the Daytona organization
used by the desktop app. With the [Daytona v0 CLI](https://www.daytona.io/docs/en/snapshots/):

```sh
daytona-v0 snapshot create t3code-v1 --dockerfile infra/daytona/Dockerfile
```

The image runs as `daytona` without sudo, with `T3CODE_CLOUD_MANAGED=1`. The server (`/opt/t3/t3`)
and Claude Code, Codex and GitHub CLI (`/opt/t3-tools/bin`) are linked into `/usr/local/bin`.
Keep credentials, checkouts and user state out of the image. When updating the pins, also refresh
the release checksums for T3 and GitHub CLI.

The desktop runtime starts T3 on port 3773 through Daytona execution and starts
[Computer Use](https://www.daytona.io/docs/en/vnc-access/) on demand. Keep the sandbox private.
`t3 serve` prints pairing details: discard its output, wait for `/.well-known/t3/environment`,
then capture `t3 auth pairing create --json` as the same user and read `credential` in memory.
Never log either command's output.
