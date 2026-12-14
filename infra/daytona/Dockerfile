FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

# Daytona starts the desktop on demand. Include the Computer Use and VNC stack
# for custom snapshots, plus a browser for interactive provider sign-in.
RUN test "$(dpkg --print-architecture)" = amd64 \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates curl git openssh-client procps ripgrep \
        dbus-x11 firefox-esr fonts-dejavu-core novnc websockify x11vnc xauth \
        x11-utils x11-xserver-utils xdg-utils xdotool xfce4 xfce4-terminal xvfb \
        libx11-6 libxrandr2 libxext6 libxrender1 libxfixes3 libxss1 libxtst6 libxi6 libxinerama1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupmod -n daytona node \
    && usermod -l daytona -d /home/daytona -m -s /bin/bash node

# The npm t3 launcher downloads the runtime into HOME on first use. Install
# the full release here so replacing the home volume never hides the server.
ARG T3_VERSION=0.1.16
RUN curl -fsSL --retry 3 -o /tmp/t3.tar.gz \
        "https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/t3-${T3_VERSION}-linux-x64.tar.gz" \
    && echo "f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca  /tmp/t3.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/t3 \
    && tar --no-same-owner -xzf /tmp/t3.tar.gz -C /opt/t3 --strip-components=1 \
    && rm /tmp/t3.tar.gz \
    && ln -s /opt/t3/t3 /usr/local/bin/t3

ARG CLAUDE_VERSION=2.1.346
ARG CODEX_VERSION=0.177.4
RUN npm install --global --prefix /opt/t3-tools --include=optional --no-audit --no-fund \
        "@anthropic-ai/claude-code@${CLAUDE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && ln -s /opt/t3-tools/bin/claude /usr/local/bin/claude \
    && ln -s /opt/t3-tools/bin/codex /usr/local/bin/codex

ARG GH_VERSION=2.107.0
RUN curl -fsSL --retry 3 -o /tmp/gh.tar.gz \
        "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
    && echo "3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270  /tmp/gh.tar.gz" | sha256sum -c - \
    && tar --no-same-owner -xzf /tmp/gh.tar.gz -C /opt/t3-tools --strip-components=1 \
        "gh_${GH_VERSION}_linux_amd64/bin/gh" \
    && rm /tmp/gh.tar.gz \
    && ln -s /opt/t3-tools/bin/gh /usr/local/bin/gh

# Daytona blocks outbound SSH (TCP 22), so a git@github.com fetch, such as the Cursor SDK plugin
# sync, hangs until it times out. Send those URLs over HTTPS instead. System config lives in
# /etc, so it survives a replaced home volume.
RUN git config --system url."https://github.com/".insteadOf "git@github.com:" \
    && git config --system --add url."https://github.com/".insteadOf "ssh://git@github.com/"

ENV HOME=/home/daytona T3CODE_CLOUD_MANAGED=1
USER daytona
WORKDIR /home/daytona

# Keep CLI caches and generated state out of the snapshot's home directory.
RUN test "$(id -u)" != 0 && ! command -v sudo \
    && test -w "$HOME" && test ! -w /opt/t3 && test ! -w /opt/t3-tools \
    && test -r /usr/share/novnc/vnc.html && command -v websockify \
    && probe_home="$(mktemp -d)" && export HOME="$probe_home" \
    && t3 --version | grep -F "$T3_VERSION" \
    && t3 serve --help | grep -q -- --host \
    && t3 serve --help | grep -q -- --port \
    && t3 auth pairing create --help | grep -q -- --json \
    && claude --version | grep -F "$CLAUDE_VERSION" \
    && claude auth status --help | grep -q -- --json \
    && claude auth login --help | grep -q -- --claudeai \
    && codex --version | grep -F "$CODEX_VERSION" \
    && codex app-server --help >/dev/null \
    && codex login --help | grep -q -- --device-auth \
    && gh --version | grep -F "$GH_VERSION" \
    && gh auth login --help | grep -q -- --web \
    && git config --system --get-all url.https://github.com/.insteadof | grep -q "git@github.com:" \
    && git config --system --get-all url.https://github.com/.insteadof | grep -q "ssh://git@github.com/" \
    && rm -rf "$probe_home"

# The desktop starts T3 via exec/start, not as the image entrypoint.
EXPOSE 3773
ENTRYPOINT []
CMD ["sleep", "infinity"]
