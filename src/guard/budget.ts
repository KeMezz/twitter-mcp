import type { CacheStore } from "./cache.js";

export interface DailyUsageStats {
  date: string;
  estimated_credits_used: number;
  daily_credit_limit: number;
  api_calls: number;
  cache_hits: number;
  estimated_credits_saved: number;
}

export class GuardBlockedError extends Error {
  readonly reason: "DAILY_BUDGET_EXCEEDED" | "RATE_LIMIT_EXCEEDED";

  constructor(reason: "DAILY_BUDGET_EXCEEDED" | "RATE_LIMIT_EXCEEDED", message: string) {
    super(message);
    this.name = "GuardBlockedError";
    this.reason = reason;
  }
}

export interface BudgetGuardOptions {
  store: CacheStore;
  dailyCreditLimit: number;
  rateLimitPerMin: number;
  timezone?: string;
  nowFn?: () => Date;
}

export class BudgetGuard {
  private readonly store: CacheStore;
  private readonly dailyCreditLimit: number;
  private readonly rateLimitPerMin: number;
  private readonly timezone: string;
  private readonly nowFn: () => Date;

  constructor(options: BudgetGuardOptions) {
    this.store = options.store;
    this.dailyCreditLimit = Math.max(0, options.dailyCreditLimit);
    this.rateLimitPerMin = Math.max(1, options.rateLimitPerMin);
    this.timezone = options.timezone ?? "Asia/Seoul";
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  private getDateKey(): string {
    const now = this.nowFn();
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: this.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(now);
      const y = parts.find((p) => p.type === "year")?.value ?? "1970";
      const m = parts.find((p) => p.type === "month")?.value ?? "01";
      const d = parts.find((p) => p.type === "day")?.value ?? "01";
      return `${y}-${m}-${d}`;
    } catch {
      return now.toISOString().slice(0, 10);
    }
  }

  private getMinuteKey(): string {
    return this.nowFn().toISOString().slice(0, 16);
  }

  private budgetKey(): string {
    return `budget:v1:${this.getDateKey()}`;
  }

  private rateKey(): string {
    return `rate:v1:${this.getMinuteKey()}`;
  }

  async getTodayStats(): Promise<DailyUsageStats> {
    const date = this.getDateKey();
    const raw = await this.store.get(this.budgetKey());
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<DailyUsageStats>;
        return {
          date,
          estimated_credits_used: parsed.estimated_credits_used ?? 0,
          daily_credit_limit: this.dailyCreditLimit,
          api_calls: parsed.api_calls ?? 0,
          cache_hits: parsed.cache_hits ?? 0,
          estimated_credits_saved: parsed.estimated_credits_saved ?? 0,
        };
      } catch {
        // fall through to zero stats
      }
    }
    return {
      date,
      estimated_credits_used: 0,
      daily_credit_limit: this.dailyCreditLimit,
      api_calls: 0,
      cache_hits: 0,
      estimated_credits_saved: 0,
    };
  }

  async checkBeforeCall(minCredits = 15): Promise<DailyUsageStats> {
    const stats = await this.getTodayStats();
    if (this.dailyCreditLimit > 0 && stats.estimated_credits_used + minCredits > this.dailyCreditLimit) {
      throw new GuardBlockedError(
        "DAILY_BUDGET_EXCEEDED",
        `Daily safety budget exceeded (${stats.estimated_credits_used}/${this.dailyCreditLimit} estimated credits used on ${stats.date}). Check remaining balance with get_credit_balance or raise DAILY_CREDIT_LIMIT.`,
      );
    }

    const rateRaw = await this.store.get(this.rateKey());
    const currentMinCalls = rateRaw ? Number(rateRaw) || 0 : 0;
    if (currentMinCalls >= this.rateLimitPerMin) {
      throw new GuardBlockedError(
        "RATE_LIMIT_EXCEEDED",
        `Per-minute safety rate limit reached (${currentMinCalls}/${this.rateLimitPerMin} upstream calls/min). Wait briefly before retrying.`,
      );
    }

    await this.store.put(this.rateKey(), String(currentMinCalls + 1), 120);
    return stats;
  }

  async recordApiCall(estimatedCredits: number): Promise<DailyUsageStats> {
    const stats = await this.getTodayStats();
    const updated: DailyUsageStats = {
      ...stats,
      estimated_credits_used: stats.estimated_credits_used + Math.max(0, estimatedCredits),
      api_calls: stats.api_calls + 1,
    };
    await this.store.put(this.budgetKey(), JSON.stringify(updated), 48 * 60 * 60);
    return updated;
  }

  async recordCacheHit(savedCredits: number): Promise<DailyUsageStats> {
    const stats = await this.getTodayStats();
    const updated: DailyUsageStats = {
      ...stats,
      cache_hits: stats.cache_hits + 1,
      estimated_credits_saved: stats.estimated_credits_saved + Math.max(0, savedCredits),
    };
    await this.store.put(this.budgetKey(), JSON.stringify(updated), 48 * 60 * 60);
    return updated;
  }
}

export function estimateTweetCredits(tweetCount: number): number {
  return Math.max(15, tweetCount * 15);
}

export function estimateFollowerCredits(count: number): number {
  if (count >= 200) return Math.max(15, count * 1);
  if (count >= 100) return Math.max(15, count * 2);
  return Math.max(15, count * 3);
}

export function estimateVerifiedFollowerCredits(count: number): number {
  return Math.max(15, count * 3);
}
