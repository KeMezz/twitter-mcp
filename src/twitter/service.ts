import { TwitterApiClient } from "./client.js";
import { buildCacheKey, type CacheStore } from "../guard/cache.js";
import type { BudgetGuard, DailyUsageStats } from "../guard/budget.js";

export interface CallMeta {
  cached: boolean;
  estimated_credits: number;
  daily_credits_used: number;
  daily_credit_limit: number;
}

export interface CachedCallOptions<T> {
  endpoint: string;
  params?: Record<string, string | number | boolean | undefined>;
  ttlSeconds?: number;
  bypassCache?: boolean;
  minCredits?: number;
  estimateCredits: (data: T) => number;
  skipBudgetCheck?: boolean;
}

export interface CachedCallResult<T> {
  data: T;
  meta: CallMeta;
}

export class TwitterService {
  readonly client: TwitterApiClient;
  readonly cache: CacheStore;
  readonly budget: BudgetGuard;
  readonly cacheEnabled: boolean;

  constructor(options: {
    client: TwitterApiClient;
    cache: CacheStore;
    budget: BudgetGuard;
    cacheEnabled?: boolean;
  }) {
    this.client = options.client;
    this.cache = options.cache;
    this.budget = options.budget;
    this.cacheEnabled = options.cacheEnabled ?? true;
  }

  async call<T>(options: CachedCallOptions<T>): Promise<CachedCallResult<T>> {
    const params = options.params ?? {};
    const useCache = this.cacheEnabled && !options.bypassCache && (options.ttlSeconds ?? 0) > 0;
    const cacheKey = useCache ? await buildCacheKey(options.endpoint, params) : null;

    if (cacheKey) {
      const hit = await this.cache.get(cacheKey);
      if (hit) {
        try {
          const parsed = JSON.parse(hit) as { data: T; savedCredits?: number };
          const saved = parsed.savedCredits ?? options.minCredits ?? 15;
          const stats = await this.budget.recordCacheHit(saved);
          return {
            data: parsed.data,
            meta: {
              cached: true,
              estimated_credits: 0,
              daily_credits_used: stats.estimated_credits_used,
              daily_credit_limit: stats.daily_credit_limit,
            },
          };
        } catch {
          // Ignore corrupted cache entry and fetch fresh
        }
      }
    }

    if (!options.skipBudgetCheck) {
      await this.budget.checkBeforeCall(options.minCredits ?? 15);
    }

    const data = await this.client.get<T>(options.endpoint, params);
    const credits = options.estimateCredits(data);
    const stats =
      credits > 0 ? await this.budget.recordApiCall(credits) : await this.budget.getTodayStats();

    if (cacheKey && options.ttlSeconds) {
      await this.cache.put(
        cacheKey,
        JSON.stringify({ data, savedCredits: credits }),
        options.ttlSeconds,
      );
    }

    return {
      data,
      meta: {
        cached: false,
        estimated_credits: credits,
        daily_credits_used: stats.estimated_credits_used,
        daily_credit_limit: stats.daily_credit_limit,
      },
    };
  }

  async getTodayStats(): Promise<DailyUsageStats> {
    return this.budget.getTodayStats();
  }
}
