const ALLOWED_X_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "fxtwitter.com",
  "www.fxtwitter.com",
  "vxtwitter.com",
  "www.vxtwitter.com",
  "fixupx.com",
  "www.fixupx.com",
  "fixvx.com",
  "www.fixvx.com",
]);

export class UrlParseError extends Error {
  readonly code: "INVALID_INPUT" | "ARTICLE_URL_NEEDS_TWEET_ID";

  constructor(
    message: string,
    code: "INVALID_INPUT" | "ARTICLE_URL_NEEDS_TWEET_ID" = "INVALID_INPUT",
  ) {
    super(message);
    this.name = "UrlParseError";
    this.code = code;
  }
}

function tryParseXUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const candidate =
    /^https?:\/\//i.test(trimmed)
      ? trimmed
      : /^(?:(?:www|mobile)\.)?(?:x|twitter|fxtwitter|vxtwitter|fixupx|fixvx)\.com\//i.test(
            trimmed,
          )
        ? `https://${trimmed}`
        : null;

  if (!candidate) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (!ALLOWED_X_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  return parsed;
}

/**
 * Extracts a numeric tweet ID from either a raw ID or an X/Twitter status URL.
 * Throws UrlParseError(ARTICLE_URL_NEEDS_TWEET_ID) for /i/article/<id> URLs.
 */
export function parseTweetId(input: string): string {
  const trimmed = input.trim();
  if (/^\d{1,25}$/.test(trimmed)) {
    return trimmed;
  }

  const url = tryParseXUrl(trimmed);
  if (url) {
    const pathname = url.pathname.replace(/\/+$/, "");

    // Detect /i/article/<id> or /<user>/article/<id>
    if (/^\/(?:i|[^/]+)\/article\/\d+$/i.test(pathname)) {
      throw new UrlParseError(
        "X Article direct URLs (/i/article/...) contain an article ID, but twitterapi.io requires the sharing tweet ID (/status/<tweet_id>). Please pass the post's /status/<id> URL or tweet ID instead.",
        "ARTICLE_URL_NEEDS_TWEET_ID",
      );
    }

    // Match /<user>/status/<id>, /i/web/status/<id>, /<user>/statuses/<id>
    const match = pathname.match(/\/status(?:es)?\/(\d{1,25})(?:\/|$)/i);
    if (match?.[1]) {
      return match[1];
    }
  }

  throw new UrlParseError(
    `Could not extract a tweet ID from "${trimmed}". Provide a numeric tweet ID or an X status URL like https://x.com/user/status/1234567890.`,
  );
}

/**
 * Extracts a numeric X List ID from a raw ID or https://x.com/i/lists/<id>.
 */
export function parseListId(input: string): string {
  const trimmed = input.trim();
  if (/^\d{1,25}$/.test(trimmed)) {
    return trimmed;
  }

  const url = tryParseXUrl(trimmed);
  if (url) {
    const match = url.pathname.match(/\/lists\/(\d{1,25})(?:\/|$)/i);
    if (match?.[1]) {
      return match[1];
    }
  }

  throw new UrlParseError(
    `Could not extract a list ID from "${trimmed}". Provide a numeric list ID or URL like https://x.com/i/lists/1234567890.`,
  );
}

/**
 * Extracts a numeric X Community ID from a raw ID or https://x.com/i/communities/<id>.
 */
export function parseCommunityId(input: string): string {
  const trimmed = input.trim();
  if (/^\d{1,25}$/.test(trimmed)) {
    return trimmed;
  }

  const url = tryParseXUrl(trimmed);
  if (url) {
    const match = url.pathname.match(/\/communities\/(\d{1,25})(?:\/|$)/i);
    if (match?.[1]) {
      return match[1];
    }
  }

  throw new UrlParseError(
    `Could not extract a community ID from "${trimmed}". Provide a numeric community ID or URL like https://x.com/i/communities/1234567890.`,
  );
}

/**
 * Extracts an X Space ID (alphanumeric, e.g. 1vAxR...) from a raw ID or https://x.com/i/spaces/<id>.
 */
export function parseSpaceId(input: string): string {
  const trimmed = input.trim();
  if (/^[A-Za-z0-9]{6,32}$/.test(trimmed)) {
    return trimmed;
  }

  const url = tryParseXUrl(trimmed);
  if (url) {
    const match = url.pathname.match(/\/spaces\/([A-Za-z0-9]{6,32})(?:\/|$)/i);
    if (match?.[1]) {
      return match[1];
    }
  }

  throw new UrlParseError(
    `Could not extract a Space ID from "${trimmed}". Provide a Space ID or URL like https://x.com/i/spaces/1vAxR....`,
  );
}

/**
 * Normalizes a username from "@handle", "handle", or "https://x.com/handle".
 */
export function normalizeUsername(input: string): string {
  const trimmed = input.trim();
  const url = tryParseXUrl(trimmed);
  if (url) {
    const seg = url.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
    if (seg && seg.toLowerCase() !== "i" && /^[A-Za-z0-9_]{1,20}$/.test(seg)) {
      return seg;
    }
    throw new UrlParseError(`Could not extract a username from URL "${trimmed}".`);
  }

  const cleaned = trimmed.replace(/^@+/, "");
  if (!/^[A-Za-z0-9_]{1,20}$/.test(cleaned)) {
    throw new UrlParseError(
      `Invalid X username "${trimmed}". Expected 1-20 alphanumeric/underscore characters (with or without leading @).`,
    );
  }
  return cleaned;
}
