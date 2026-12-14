/**
 * Pinned to the same releases as the previous cloud image. Checksums are the
 * published linux-x64 digests; a mismatch aborts the install.
 */
const T3_VERSION = "0.1.16";
const T3_SHA256 = "f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca";
const CLAUDE_VERSION = "2.1.346";
const CODEX_VERSION = "0.177.4";
const GH_VERSION = "2.107.0";
const GH_SHA256 = "3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270";

export const TOOLCHAIN_MARKER = "/opt/t3/.t3-toolchain-ready";

/**
 * Installs t3, Claude Code, Codex, and gh outside $HOME. Run as root.
 * Cursor does not get a CLI here. T3 0.1.16 talks to it through the SDK in the t3 binary.
 * The script has no credentials. GitHub SSH URLs are rewritten to HTTPS because
 * sandboxes often block port 22, which otherwise hangs plugin sync.
 */
export const TOOLCHAIN_SCRIPT = `#!/bin/bash
set -eu
T3_VERSION=${T3_VERSION}
T3_SHA256=${T3_SHA256}
CLAUDE_VERSION=${CLAUDE_VERSION}
CODEX_VERSION=${CODEX_VERSION}
GH_VERSION=${GH_VERSION}
GH_SHA256=${GH_SHA256}
MARKER=${TOOLCHAIN_MARKER}
if [ -f "$MARKER" ] && grep -qx "$T3_VERSION" "$MARKER"; then
  exit 0
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl git
install_t3() {
  curl -fsSL --retry 3 -o /tmp/t3.tar.gz \\
    "https://github.com/pingdotgg/t3code/releases/download/v\${T3_VERSION}/t3-\${T3_VERSION}-linux-x64.tar.gz"
  echo "\${T3_SHA256}  /tmp/t3.tar.gz" | sha256sum -c -
  mkdir -p /opt/t3
  tar --no-same-owner -xzf /tmp/t3.tar.gz -C /opt/t3 --strip-components=1
  rm -f /tmp/t3.tar.gz
  ln -sfn /opt/t3/t3 /usr/local/bin/t3
}
install_tools() {
  npm install --global --prefix /opt/t3-tools --include=optional --no-audit --no-fund \\
    "@anthropic-ai/claude-code@\${CLAUDE_VERSION}" "@openai/codex@\${CODEX_VERSION}"
  ln -sfn /opt/t3-tools/bin/claude /usr/local/bin/claude
  ln -sfn /opt/t3-tools/bin/codex /usr/local/bin/codex
}
install_gh() {
  curl -fsSL --retry 3 -o /tmp/gh.tar.gz \\
    "https://github.com/cli/cli/releases/download/v\${GH_VERSION}/gh_\${GH_VERSION}_linux_amd64.tar.gz"
  echo "\${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum -c -
  tar --no-same-owner -xzf /tmp/gh.tar.gz -C /opt/t3-tools --strip-components=1 \\
    "gh_\${GH_VERSION}_linux_amd64/bin/gh"
  rm -f /tmp/gh.tar.gz
  ln -sfn /opt/t3-tools/bin/gh /usr/local/bin/gh
}
if ! /opt/t3/t3 --version 2>/dev/null | grep -F "$T3_VERSION" >/dev/null; then
  install_t3
fi
if ! /opt/t3-tools/bin/claude --version 2>/dev/null | grep -F "$CLAUDE_VERSION" >/dev/null; then
  install_tools
fi
if ! /opt/t3-tools/bin/gh --version 2>/dev/null | grep -F "$GH_VERSION" >/dev/null; then
  install_gh
fi
git config --system url."https://github.com/".insteadOf "git@github.com:"
git config --system --add url."https://github.com/".insteadOf "ssh://git@github.com/" || true
# --add is not idempotent; a second run should still leave both rewrites present.
git config --system --get-regexp '^url\\.https://github\\.com/\\.insteadof$' | grep -F "git@github.com:" >/dev/null
git config --system --get-regexp '^url\\.https://github\\.com/\\.insteadof$' | grep -F "ssh://git@github.com/" >/dev/null
printf '%s\\n' "$T3_VERSION" > "$MARKER"
chmod a-w /opt/t3 /opt/t3-tools || true
`;

/**
 * Turns the Cursor provider on when `CURSOR_API_KEY` is set.
 * T3 leaves that provider disabled, so a key alone never publishes it.
 * The SDK ships inside the t3 binary. This script does not print the key.
 */
export const CURSOR_PROVIDER_SETTINGS_SCRIPT = `const fs = require("fs");
const path = require("path");
const home = process.env.HOME || "";
if (!home.startsWith("/")) process.exit(1);
const hasKey = String(process.env.CURSOR_API_KEY || "").trim().length > 0;
const desiredPath = path.join(home, ".config", "t3", "cursor.desired");
fs.mkdirSync(path.dirname(desiredPath), { recursive: true });
if (!hasKey) {
  fs.writeFileSync(desiredPath, "off\\n");
  fs.chmodSync(desiredPath, 0o600);
  process.exit(0);
}
const settingsFile = path.join(home, ".t3", "userdata", "settings.json");
let settings = {};
if (fs.existsSync(settingsFile)) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  } catch {
    process.exit(1);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) process.exit(1);
  settings = parsed;
}
const instances =
  settings.providerInstances &&
  typeof settings.providerInstances === "object" &&
  !Array.isArray(settings.providerInstances)
    ? settings.providerInstances
    : {};
const current =
  instances.cursor && typeof instances.cursor === "object" && !Array.isArray(instances.cursor)
    ? instances.cursor
    : {};
if (!(current.driver === "cursor" && current.enabled === true)) {
  instances.cursor = Object.assign({}, current, { driver: "cursor", enabled: true });
  settings.providerInstances = instances;
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + "\\n");
  fs.chmodSync(settingsFile, 0o600);
}
fs.writeFileSync(desiredPath, "on\\n");
fs.chmodSync(desiredPath, 0o600);
`;

/**
 * Starts the server, or restarts it when the provider env file or Cursor setting changed.
 * The file is sourced in this shell, so the background `t3` inherits the keys.
 * A command-level env does not: the sandbox drops it when the shell exits.
 * The script text has no credentials. Cursor stays off until the key is present.
 */
export const SERVE_SCRIPT = `set -eu
ENV_FILE="$HOME/.config/t3/provider.env"
STAMP="$HOME/.config/t3/provider.env.applied"
CURSOR_DESIRED="$HOME/.config/t3/cursor.desired"
CURSOR_APPLIED="$HOME/.config/t3/cursor.applied"
PID_FILE="$HOME/.config/t3/t3.pid"
ready() { curl -fsS --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment 2>/dev/null; }
stop_server() {
  if [ -f "$PID_FILE" ]; then
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    rm -f "$PID_FILE"
  fi
  for proc in /proc/[0-9]*; do
    cmd=$(tr '\\0' ' ' < "$proc/cmdline" 2>/dev/null || true)
    case "$cmd" in
      *"t3 serve --host 0.0.0.0 --port 3773"*)
        case "$cmd" in
          bash*|*/bash*) ;;
          *) kill "\${proc##*/}" 2>/dev/null || true ;;
        esac
        ;;
    esac
  done
}
apply_cursor() {
  set -a
  if [ -f "$ENV_FILE" ]; then
    . "$ENV_FILE"
  fi
  set +a
  node - <<'EOF' >/dev/null
${CURSOR_PROVIDER_SETTINGS_SCRIPT}
EOF
}
apply_cursor
restart=0
if [ -f "$ENV_FILE" ] && ! cmp -s "$ENV_FILE" "$STAMP"; then
  restart=1
fi
if [ -f "$CURSOR_DESIRED" ] && ! cmp -s "$CURSOR_DESIRED" "$CURSOR_APPLIED"; then
  restart=1
fi
if [ "$restart" = 1 ]; then
  stop_server
  for _ in $(seq 1 15); do
    if ! ready >/dev/null; then break; fi
    sleep 1
  done
fi
if ! ready; then
  set -a
  if [ -f "$ENV_FILE" ]; then
    . "$ENV_FILE"
  fi
  set +a
  mkdir -p "$HOME/.config/t3"
  GIT_SSH_COMMAND="ssh -o ConnectTimeout=5 -o BatchMode=yes" T3CODE_ENVIRONMENT_MACHINE_KIND=cloud nohup t3 serve --host 0.0.0.0 --port 3773 </dev/null >/dev/null 2>&1 &
  echo $! > "$PID_FILE"
  if [ -f "$ENV_FILE" ]; then cp "$ENV_FILE" "$STAMP"; fi
  if [ -f "$CURSOR_DESIRED" ]; then cp "$CURSOR_DESIRED" "$CURSOR_APPLIED"; fi
  for _ in $(seq 1 30); do
    sleep 1
    if ready; then exit 0; fi
  done
  exit 1
fi`;

export const SERVER_PORT = 3773;
export const MAX_EXPOSED_PORTS = 15;

/** Managed images in the SDK. node:24 is preferred; node:26 is the newest. */
export const SANDBOX_IMAGES = [
  "vercel/sandbox/node:24",
  "vercel/sandbox/node:26",
  "vercel/sandbox/universal",
] as const;
