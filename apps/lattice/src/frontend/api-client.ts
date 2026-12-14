/**
 * api-client.ts — the browser's one way to call /api/*: a non-2xx status is an error,
 * a 503 while the server is still building the graph is retried after its Retry-After
 * (bounded), and JSON is checked with the wire.ts validator before the app sees it.
 */

/** A failed API call: an HTTP status that is not 2xx, or a payload that fails validation. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
    this.name = "ApiError";
  }
}

export interface FetchOptions {
  /** Retry 503 responses (the server answers 503 until the graph is built). */
  retry503?: boolean;
  signal?: AbortSignal;
  /** Test seams. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Most 503 retries, and the longest wait honored from one Retry-After header. */
export const MAX_503_RETRIES = 15;
const MAX_RETRY_WAIT_MS = 5_000;

/** GET `url`; returns the response when its status is 2xx, else throws ApiError. */
export async function fetchOk(url: string, options: FetchOptions = {}): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, options.signal ? { signal: options.signal } : {});
    if (response.ok) return response;
    if (response.status === 503 && options.retry503 && attempt < MAX_503_RETRIES) {
      const seconds = Number(response.headers.get("Retry-After"));
      await sleep(Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) : 1000);
      continue;
    }
    throw new ApiError(`${url} answered ${response.status}`, response.status);
  }
}

/** fetchOk, then parse JSON and check it with a wire.ts runtime validator. */
export async function fetchValidated<T>(url: string, isValid: (value: unknown) => value is T, options: FetchOptions = {}): Promise<T> {
  const body: unknown = await (await fetchOk(url, options)).json();
  if (!isValid(body)) throw new ApiError(`${url} returned an unexpected payload`, null);
  return body;
}
