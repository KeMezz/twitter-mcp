const DEFAULT_BASE_URL = "https://api.twitterapi.io";
const DEFAULT_TIMEOUT_MS = 25_000;

export class TwitterApiError extends Error {
  readonly status: number;
  readonly endpoint: string;
  readonly retryable: boolean;

  constructor(status: number, endpoint: string, message: string, retryable = false) {
    super(message);
    this.name = "TwitterApiError";
    this.status = status;
    this.endpoint = endpoint;
    this.retryable = retryable;
  }
}

export interface TwitterClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export class TwitterApiClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(options: TwitterClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    // Wrap global fetch to preserve globalThis binding in Cloudflare Workers (workerd)
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async get<T>(
    endpoint: string,
    params: Record<string, string | number | boolean | undefined> = {},
  ): Promise<T> {
    if (!this.apiKey) {
      throw new TwitterApiError(
        500,
        endpoint,
        "Server misconfiguration: TWITTERAPI_IO_API_KEY is not set.",
      );
    }

    const url = new URL(`${this.baseUrl}${endpoint}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    // Retry schedule for 503 (unbilled per twitterapi.io docs) and 429
    const backoff503Ms = [3000, 7000];
    let attempt503 = 0;
    let retried429 = false;

    while (true) {
      let response: Response;
      try {
        response = await this.fetchFn(url.toString(), {
          method: "GET",
          headers: {
            "X-API-Key": this.apiKey,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new TwitterApiError(
          504,
          endpoint,
          `Upstream request to ${endpoint} failed or timed out: ${msg}`,
          true,
        );
      }

      if (response.status === 402) {
        throw new TwitterApiError(
          402,
          endpoint,
          "twitterapi.io credits exhausted (HTTP 402). Top up your credits on the twitterapi.io dashboard before retrying.",
          false,
        );
      }

      if (response.status === 401 || response.status === 403) {
        throw new TwitterApiError(
          response.status,
          endpoint,
          `twitterapi.io authentication failed (HTTP ${response.status}). Check server TWITTERAPI_IO_API_KEY configuration.`,
          false,
        );
      }

      if (response.status === 503 && attempt503 < backoff503Ms.length) {
        const baseWait = backoff503Ms[attempt503] ?? 5000;
        const jitter = Math.floor(Math.random() * 1000);
        attempt503 += 1;
        await this.sleepFn(baseWait + jitter);
        continue;
      }

      if (response.status === 429 && !retried429) {
        retried429 = true;
        const retryAfterSec = Number(response.headers.get("retry-after"));
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 5000)
            : 2000;
        await this.sleepFn(waitMs);
        continue;
      }

      const text = await response.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const detail = extractErrorMessage(parsed) || text.slice(0, 300) || response.statusText;
        throw new TwitterApiError(
          response.status,
          endpoint,
          `twitterapi.io ${endpoint} returned HTTP ${response.status}: ${detail}`,
          response.status >= 500 || response.status === 429,
        );
      }

      if (parsed && typeof parsed === "object" && "status" in parsed) {
        const statusVal = (parsed as { status?: unknown }).status;
        if (typeof statusVal === "string" && statusVal.toLowerCase() === "error") {
          const detail = extractErrorMessage(parsed) || "Unknown API error";
          throw new TwitterApiError(400, endpoint, `twitterapi.io error on ${endpoint}: ${detail}`);
        }
      }

      return parsed as T;
    }
  }
}

function extractErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  for (const key of ["message", "msg", "detail", "error"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return null;
}
