export const DEFAULT_CLOUD_IDLE_MINUTES = 30;

const MAX_CLOUD_IDLE_MINUTES = 24 * 60;

/** A whole number of minutes the user can save as the default, or null when the text is not one. */
export function parseCloudIdleMinutes(text: string): number | null {
  if (!/^\d+$/u.test(text.trim())) return null;
  const minutes = Number(text);
  return Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= MAX_CLOUD_IDLE_MINUTES
    ? minutes
    : null;
}

/** A readable sandbox name. The provider also keys the sandbox by the thread id. */
function cloudSandboxName(projectTitle: string | undefined, threadId: string): string {
  const project = (projectTitle ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 24)
    .replace(/-+$/u, "");
  const thread = threadId.replace(/[^a-zA-Z0-9]/gu, "").slice(0, 8) || "thread";
  return `${project || "thread"}-${thread}`;
}

export function cloudDraftTags(input: {
  readonly threadId: string;
  readonly projectTitle: string | undefined;
  readonly projectIsScratch: boolean;
}) {
  const project = input.projectIsScratch ? undefined : input.projectTitle?.trim() || undefined;
  return {
    name: cloudSandboxName(project, input.threadId),
    threadId: input.threadId,
    ...(project ? { project } : {}),
  };
}

/** A dev-server port a sandbox can expose. The T3 server port is reserved. */
export function parseCloudPort(text: string): number | null {
  if (!/^\d+$/u.test(text.trim())) return null;
  const port = Number(text);
  if (port === 3773) return null;
  return port >= 3000 && port <= 9999 ? port : null;
}
