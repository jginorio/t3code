import * as Schema from "effect/Schema";

const httpStatuses = new WeakMap<Error, number>();

const httpError = (status: number) => {
  const error = new Error(`Daytona request failed (HTTP ${status}).`);
  httpStatuses.set(error, status);
  return error;
};

export const httpStatus = (error: unknown) =>
  error instanceof Error ? (httpStatuses.get(error) ?? null) : null;

export const lacksScope = (error: unknown) =>
  httpStatus(error) === 401 || httpStatus(error) === 403;

export function sandboxPathId(id: string) {
  if (!id || id === "." || id === "..") throw new Error("Invalid Daytona sandbox ID.");
  return encodeURIComponent(id);
}

export async function readDaytonaJson<A>(response: Response, schema: Schema.Schema<A>) {
  const data: unknown = await response.json().catch(() => null);
  if (!Schema.is(schema)(data)) throw new Error("Invalid Daytona response.");
  return data;
}

export type DaytonaSend = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  signal: AbortSignal,
  body?: object | string,
  headers?: Readonly<Record<string, string>>,
) => Promise<Response>;

/** The one place a request leaves for Daytona; errors carry a status and never the response body. */
export function createDaytonaSend(request: typeof fetch): DaytonaSend {
  return async (method, url, signal, body, headers) => {
    let response: Response;
    try {
      signal.throwIfAborted();
      const raw = typeof body === "string";
      response = await request(url, {
        method,
        signal,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        ...(body !== undefined || headers
          ? {
              headers: {
                ...(body !== undefined
                  ? { "Content-Type": raw ? "application/octet-stream" : "application/json" }
                  : {}),
                ...headers,
              },
              ...(body !== undefined ? { body: raw ? body : JSON.stringify(body) } : {}),
            }
          : {}),
      });
    } catch {
      if (signal.aborted) throw new DOMException("Daytona request cancelled.", "AbortError");
      // The transport error can include the response body or request target.
      throw new Error("Daytona request failed.");
    }
    if (!response.ok) throw httpError(response.status);
    return response;
  };
}

/** Hosts a Daytona toolbox or VNC proxy may live on; anything else never sees a credential. */
export function isDaytonaHost(hostname: string) {
  const host = hostname.toLowerCase();
  return ["daytona.com", "daytona.io"].some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

/** An https origin under daytona.com or daytona.io, without credentials, port, path or query. */
export function daytonaProxyHost(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid Daytona proxy.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !isDaytonaHost(url.hostname)
  ) {
    throw new Error("Invalid Daytona proxy.");
  }
  return url.hostname.toLowerCase();
}
