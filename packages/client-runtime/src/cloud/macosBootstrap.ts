// Runs on the Mac over the toolbox exec API each time a machine connects, so every step first
// checks whether the pinned version is already in place. Only stdout is the environment
// descriptor; installer noise goes to stderr. `lume` has passwordless sudo, which is used to
// create the root-owned install directories and the system git config, nothing else.
const T3_VERSION = "0.1.16";
const T3_SHA256 = "a9cb55a39c98e7d135e966edccc222a08c7ddba23c950e6730a3e045efd714b1";
const CLAUDE_VERSION = "2.1.346";
const CODEX_VERSION = "0.177.4";

export const MACOS_BOOTSTRAP = `set -eu
T3_VERSION=${T3_VERSION}
T3_SHA256=${T3_SHA256}
TOOLS_VERSION="claude@${CLAUDE_VERSION} codex@${CODEX_VERSION}"
T3_DIR="\${T3_PREFIX:-/opt/t3}"
TOOLS_DIR="\${T3_TOOLS_PREFIX:-/opt/t3-tools}"
export PATH="$TOOLS_DIR/bin:$T3_DIR:$PATH:/opt/homebrew/bin:/usr/local/bin"
export T3CODE_CLOUD_MANAGED=1 T3CODE_ENVIRONMENT_MACHINE_KIND=cloud
ready() { curl -fsS --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment 2>/dev/null; }
at_version() { [ "$(cat "$1/.t3code-version" 2>/dev/null)" = "$2" ]; }
# The directory is writable by this user only while it is being filled, then handed back to root.
open_dir() { sudo mkdir -p "$1" && sudo chown "$(id -un)" "$1" && sudo chmod u+w "$1"; }
seal_dir() { printf '%s' "$2" > "$1/.t3code-version" && sudo chown -R root:wheel "$1" && sudo chmod -R go-w "$1"; }
digest() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi; }
if ! at_version "$T3_DIR" "$T3_VERSION"; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  curl -fsSL --retry 3 -o "$work/t3.tar.gz" "https://github.com/pingdotgg/t3code/releases/download/v$T3_VERSION/t3-$T3_VERSION-darwin-arm64.tar.gz" >&2
  [ "$(digest "$work/t3.tar.gz" | cut -d' ' -f1)" = "$T3_SHA256" ] || { echo "t3 download failed its checksum" >&2; exit 1; }
  open_dir "$T3_DIR"
  sudo find "$T3_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  tar -xzf "$work/t3.tar.gz" -C "$T3_DIR" --strip-components=1 >&2
  seal_dir "$T3_DIR" "$T3_VERSION"
fi
if ! at_version "$TOOLS_DIR" "$TOOLS_VERSION"; then
  open_dir "$TOOLS_DIR"
  sudo find "$TOOLS_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  npm install --global --prefix "$TOOLS_DIR" --include=optional --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_VERSION}" "@openai/codex@${CODEX_VERSION}" >&2
  seal_dir "$TOOLS_DIR" "$TOOLS_VERSION"
fi
# Daytona blocks outbound SSH, so send git's ssh GitHub URLs over HTTPS.
if ! git config --system --get-all url.https://github.com/.insteadof 2>/dev/null | grep -q 'ssh://git@github.com/'; then
  sudo git config --system --unset-all url.https://github.com/.insteadof 2>/dev/null || true
  sudo git config --system url.https://github.com/.insteadof 'git@github.com:'
  sudo git config --system --add url.https://github.com/.insteadof 'ssh://git@github.com/'
fi
if ! ready; then
  # Loopback only: the machine is reached through an SSH tunnel, never a public address.
  GIT_SSH_COMMAND="ssh -o ConnectTimeout=5 -o BatchMode=yes" nohup "$T3_DIR/t3" serve --host 127.0.0.1 --port 3773 </dev/null >/dev/null 2>&1 &
  for i in $(seq 1 30); do
    sleep 1
    if ready; then exit 0; fi
  done
  exit 1
fi`;
