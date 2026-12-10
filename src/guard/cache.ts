export interface CacheStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export const TTL_SECONDS = {
  article: 7 * 24 * 60 * 60, // 7 days (100 credits/call, rarely changes)
  userProfile: 12 * 60 * 60, // 12 hours
  communityInfo: 6 * 60 * 60, // 6 hours
  listMembers: 60 * 60, // 1 hour
  verifiedFollowers: 60 * 60, // 1 hour
  tweetsByIds: 30 * 60, // 30 minutes
  thread: 15 * 60, // 15 minutes
  spaceDetail: 10 * 60, // 10 minutes
  feed: 5 * 60, // 5 minutes (search, timelines, replies, quotes, lists, trends)
} as const;

export class KvCacheStore implements CacheStore {
  constructor(private readonly kv: KVNamespace) {}

  async get(key: string): Promise<string | null> {
    try {
      return await this.kv.get(key);
    } catch {
      return null;
    }
  }

  async put(key: string, value: string, ttlSeconds: number): Promise<void> {
    try {
      // Cloudflare KV requires expirationTtl >= 60 seconds
      const clampedTtl = Math.max(60, Math.floor(ttlSeconds));
      await this.kv.put(key, value, { expirationTtl: clampedTtl });
    } catch {
      // Never fail a tool call because of a KV write quota or transient error
    }
  }
}

export class MemoryCacheStore implements CacheStore {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (this.nowFn() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async put(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.store.set(key, {
      value,
      expiresAt: this.nowFn() + Math.max(1, ttlSeconds) * 1000,
    });
  }
}

export async function buildCacheKey(
  endpoint: string,
  params: Record<string, string | number | boolean | undefined>,
): Promise<string> {
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${String(v)}`);

  const raw = `${endpoint}?${entries.join("&")}`;
  const data = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `cache:v1:${endpoint}:${hex.slice(0, 32)}`;
}
