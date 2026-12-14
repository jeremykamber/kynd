/**
 * HTTP client for the VPS backend. Server actions use these helpers so the
 * base URL, bearer auth, and error handling are defined once. Endpoint
 * arguments are path segments under `/api/vps/`.
 */

import { VPS_BACKEND_URL, getVpsAuthToken } from "@/infrastructure/config";

function authorizationHeader(): Record<string, string> {
  return { Authorization: `Bearer ${getVpsAuthToken()}` };
}

function jsonHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", ...authorizationHeader() };
}

/** Quick control-plane calls must fail before Netlify's 30-second limit. */
const DEFAULT_VPS_TIMEOUT_MS = 15000;

function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

function timeoutError(endpoint: string, timeoutMs: number): Error {
  return new Error(
    `VPS ${endpoint} did not respond within ${timeoutMs / 1000}s. The backend may be overloaded; try again.`,
  );
}

/**
 * POST a JSON body to a VPS endpoint. Resolves with the parsed response body;
 * throws when the response is not ok.
 */
export async function vpsPost<T = unknown>(
  endpoint: string,
  body: unknown,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_VPS_TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(`${VPS_BACKEND_URL}/api/vps/${endpoint}`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) throw timeoutError(endpoint, timeoutMs);
    throw error;
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => res.statusText);
    throw new Error(`VPS ${endpoint} failed (${res.status}): ${errBody}`);
  }

  return res.json() as Promise<T>;
}

/**
 * POST a JSON body and return the raw Response, for callers that stream the
 * body (SSE/chunked). Does not throw on a non-ok status — check res.ok.
 */
export async function vpsFetchRaw(
  endpoint: string,
  body: unknown,
  options: { timeoutMs?: number } = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs;
  try {
    return await fetch(`${VPS_BACKEND_URL}/api/vps/${endpoint}`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(body),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (error) {
    if (timeoutMs && isTimeoutError(error)) throw timeoutError(endpoint, timeoutMs);
    throw error;
  }
}

/**
 * Reads a streaming VPS chat response as accumulated text. Each network read
 * is one or more delta pieces; the helper decodes them, appends them, and
 * yields the full text so far. Chat actions pass each yield to their
 * `streamableValue` update, which expects the complete reply, not a delta.
 */
export async function* readVpsTextStream(
  res: Response,
): AsyncGenerator<string> {
  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      const tail = decoder.decode();
      if (tail) {
        fullText += tail;
        yield fullText;
      }
      return;
    }
    fullText += decoder.decode(value, { stream: true });
    yield fullText;
  }
}

/**
 * POST a FormData body. Content-Type is left unset so fetch can add the
 * multipart boundary; returns the raw Response (callers check res.ok).
 */
export async function vpsPostForm(
  endpoint: string,
  formData: FormData,
): Promise<Response> {
  try {
    return await fetch(`${VPS_BACKEND_URL}/api/vps/${endpoint}`, {
      method: "POST",
      headers: authorizationHeader(),
      body: formData,
      signal: AbortSignal.timeout(DEFAULT_VPS_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeoutError(error)) throw timeoutError(endpoint, DEFAULT_VPS_TIMEOUT_MS);
    throw error;
  }
}

/**
 * GET a VPS endpoint with optional query params. Resolves with the parsed
 * JSON body; throws when the response is not ok.
 */
export async function vpsGet<T = unknown>(
  endpoint: string,
  params?: Record<string, string>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  if (!/^[a-z0-9-]+$/.test(endpoint)) {
    throw new Error(`Invalid VPS endpoint: ${endpoint}`);
  }
  const query = new URLSearchParams(params).toString();
  const url = `${VPS_BACKEND_URL}/api/vps/${endpoint}${query ? `?${query}` : ""}`;

  const timeoutMs = options.timeoutMs ?? DEFAULT_VPS_TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: authorizationHeader(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) throw timeoutError(endpoint, timeoutMs);
    throw error;
  }

  if (!res.ok) {
    throw new Error(`VPS ${endpoint} failed (${res.status})`);
  }

  return res.json() as Promise<T>;
}
