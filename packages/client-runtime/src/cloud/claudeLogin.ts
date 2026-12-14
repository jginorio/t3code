const CLAUDE_AUTH_HOSTS = new Set([
  "claude.com",
  "www.claude.com",
  "claude.ai",
  "www.claude.ai",
  "platform.claude.com",
]);

/** True when the URL is an https address on Anthropic's Claude login hosts. */
export function isClaudeAuthUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && CLAUDE_AUTH_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/** The first Anthropic login URL in command output. Localhost callbacks are ignored. */
function claudeAuthLoginUrl(text: string): string | null {
  const matches = text.match(/https:\/\/[^\s"'<>]+/gu) ?? [];
  return matches.find((match) => isClaudeAuthUrl(match)) ?? null;
}

export async function readClaudeAuthLoginUrl(
  logs: AsyncIterable<{ readonly stream: string; readonly data: string }>,
  signal: AbortSignal,
): Promise<string | null> {
  let buffer = "";
  for await (const line of logs) {
    if (signal.aborted) return null;
    buffer = `${buffer}${line.data}`.slice(-8192);
    const url = claudeAuthLoginUrl(buffer);
    if (url) return url;
  }
  return claudeAuthLoginUrl(buffer);
}
