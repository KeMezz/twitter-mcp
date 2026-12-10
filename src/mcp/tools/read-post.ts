import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatArticle } from "../../format/article-markdown.js";
import { compactTweet, detectArticleCandidate } from "../../format/compact.js";
import { estimateTweetCredits } from "../../guard/budget.js";
import { TTL_SECONDS } from "../../guard/cache.js";
import type { TwitterService } from "../../twitter/service.js";
import type { RawArticleResponse, RawTweetsPage } from "../../twitter/types.js";
import { parseTweetId } from "../../twitter/url-parser.js";
import { jsonToolResult, READ_ONLY_ANNOTATIONS, runToolSafely } from "../helpers.js";

export function registerReadPostTools(server: McpServer, service: TwitterService): void {
  server.registerTool(
    "read_post",
    {
      title: "Read X Post (Auto Article & Thread)",
      description:
        "Read an X/Twitter post from a URL or tweet ID. Automatically detects X Articles (long-form posts whose tweet text is only a t.co link) and fetches the full article Markdown when include_article=true (+100 credits, cached 7 days). Optionally fetches the full thread context when include_thread=true.",
      inputSchema: {
        tweet_url_or_id: z
          .string()
          .min(1)
          .describe("X/Twitter post URL (e.g. https://x.com/user/status/123...) or numeric tweet ID"),
        include_article: z
          .boolean()
          .default(true)
          .describe(
            "When true (default), automatically calls /twitter/article (100 credits, cached 7 days) if the post appears to share an X Article.",
          ),
        include_thread: z
          .boolean()
          .default(false)
          .describe("When true, also fetches surrounding thread context (parent & author follow-ups)."),
        max_thread_pages: z
          .number()
          .int()
          .min(1)
          .max(2)
          .default(1)
          .describe("Maximum pages of thread context when include_thread=true (1-2, default 1)."),
        max_article_chars: z
          .number()
          .int()
          .min(1000)
          .max(150000)
          .default(50000)
          .describe("Maximum characters of article Markdown to return (default 50000)."),
        detail: z
          .enum(["compact", "full"])
          .default("compact")
          .describe("Output verbosity. Default 'compact' saves context tokens."),
        bypass_cache: z.boolean().default(false).describe("Bypass server cache and fetch fresh data."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const tweetId = parseTweetId(args.tweet_url_or_id);
        let totalEstimatedCredits = 0;
        let allCached = true;
        let lastDailyUsed = 0;
        let lastDailyLimit = 0;

        const tweetRes = await service.call<RawTweetsPage>({
          endpoint: "/twitter/tweets",
          params: { tweet_ids: tweetId },
          ttlSeconds: TTL_SECONDS.tweetsByIds,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
        });

        totalEstimatedCredits += tweetRes.meta.estimated_credits;
        allCached = allCached && tweetRes.meta.cached;
        lastDailyUsed = tweetRes.meta.daily_credits_used;
        lastDailyLimit = tweetRes.meta.daily_credit_limit;

        const tweet = (tweetRes.data.tweets ?? []).find((t) => t.id === tweetId) ?? tweetRes.data.tweets?.[0];
        if (!tweet || !tweet.id) {
          return jsonToolResult({
            found: false,
            tweet_id: tweetId,
            message: "Tweet not found (may be deleted, protected, or from a suspended account).",
            meta: tweetRes.meta,
          });
        }

        const isArticleCandidate = detectArticleCandidate(tweet);
        let articleOutput: ReturnType<typeof formatArticle> | undefined;
        let articleNote: string | undefined;

        if (args.include_article && isArticleCandidate) {
          try {
            const artRes = await service.call<RawArticleResponse>({
              endpoint: "/twitter/article",
              params: { tweet_id: tweetId },
              ttlSeconds: TTL_SECONDS.article,
              bypassCache: args.bypass_cache,
              minCredits: 100,
              estimateCredits: (d) => (d.article ? 100 : 15),
            });
            totalEstimatedCredits += artRes.meta.estimated_credits;
            allCached = allCached && artRes.meta.cached;
            lastDailyUsed = artRes.meta.daily_credits_used;
            lastDailyLimit = artRes.meta.daily_credit_limit;

            if (artRes.data.article) {
              articleOutput = formatArticle(artRes.data.article, args.max_article_chars);
            } else {
              articleNote = "Tweet looked like an article link, but no X Article content was returned.";
            }
          } catch (err) {
            articleNote = `Article auto-fetch skipped/failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        }

        let threadTweets: unknown[] | undefined;
        let threadHasMore = false;
        let threadNextCursor: string | undefined;

        if (args.include_thread) {
          const collected = new Map<string, ReturnType<typeof compactTweet> | unknown>();
          let cursor = "";
          for (let page = 0; page < args.max_thread_pages; page += 1) {
            const thRes = await service.call<RawTweetsPage>({
              endpoint: "/twitter/tweet/thread_context",
              params: { tweetId, cursor: cursor || undefined },
              ttlSeconds: TTL_SECONDS.thread,
              bypassCache: args.bypass_cache,
              minCredits: 15,
              estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
            });
            totalEstimatedCredits += thRes.meta.estimated_credits;
            allCached = allCached && thRes.meta.cached;
            lastDailyUsed = thRes.meta.daily_credits_used;
            lastDailyLimit = thRes.meta.daily_credit_limit;

            for (const item of thRes.data.tweets ?? []) {
              if (item.id && !collected.has(item.id)) {
                collected.set(item.id, args.detail === "full" ? item : compactTweet(item));
              }
            }
            threadHasMore = Boolean(thRes.data.has_next_page && thRes.data.next_cursor);
            threadNextCursor = thRes.data.next_cursor || undefined;
            if (!threadHasMore || !threadNextCursor) break;
            cursor = threadNextCursor;
          }
          threadTweets = Array.from(collected.values());
        }

        return jsonToolResult({
          found: true,
          post: args.detail === "full" ? tweet : compactTweet(tweet),
          article: articleOutput,
          article_note: articleNote,
          thread: threadTweets
            ? {
                tweets: threadTweets,
                has_next_page: threadHasMore,
                next_cursor: threadNextCursor,
              }
            : undefined,
          meta: {
            cached: allCached,
            estimated_credits: totalEstimatedCredits,
            daily_credits_used: lastDailyUsed,
            daily_credit_limit: lastDailyLimit,
          },
        });
      }),
  );

  server.registerTool(
    "get_article",
    {
      title: "Get X Article Full Text",
      description:
        "Fetch the full title and Markdown body of an X Article by the tweet URL or tweet ID that shares it. Costs 100 credits per uncached call (cached 7 days). Prefer read_post when unsure whether a post is an article.",
      inputSchema: {
        tweet_url_or_id: z
          .string()
          .min(1)
          .describe("The sharing tweet URL (/status/<id>) or numeric tweet ID"),
        max_chars: z
          .number()
          .int()
          .min(1000)
          .max(150000)
          .default(50000)
          .describe("Maximum Markdown characters to return (default 50000)."),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const tweetId = parseTweetId(args.tweet_url_or_id);
        const res = await service.call<RawArticleResponse>({
          endpoint: "/twitter/article",
          params: { tweet_id: tweetId },
          ttlSeconds: TTL_SECONDS.article,
          bypassCache: args.bypass_cache,
          minCredits: 100,
          estimateCredits: (d) => (d.article ? 100 : 15),
        });

        if (!res.data.article) {
          return jsonToolResult({
            found: false,
            tweet_id: tweetId,
            message: "No X Article found for this tweet ID.",
            meta: res.meta,
          });
        }

        return jsonToolResult({
          found: true,
          tweet_id: tweetId,
          article: formatArticle(res.data.article, args.max_chars),
          meta: res.meta,
        });
      }),
  );

  server.registerTool(
    "get_tweet_thread",
    {
      title: "Get Tweet Thread Context",
      description:
        "Fetch the conversation thread around a tweet (parent tweets it replies to and follow-up replies below it). Costs 15 credits per returned tweet (min 15).",
      inputSchema: {
        tweet_url_or_id: z.string().min(1).describe("Tweet URL or numeric tweet ID"),
        cursor: z.string().optional().describe("Pagination cursor from previous response"),
        limit: z.number().int().min(1).max(50).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const tweetId = parseTweetId(args.tweet_url_or_id);
        const res = await service.call<RawTweetsPage>({
          endpoint: "/twitter/tweet/thread_context",
          params: { tweetId, cursor: args.cursor },
          ttlSeconds: TTL_SECONDS.thread,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
        });

        const rawTweets = res.data.tweets ?? [];
        const sliced = rawTweets.slice(0, args.limit);
        return jsonToolResult({
          tweet_id: tweetId,
          tweets: args.detail === "full" ? sliced : sliced.map((t) => compactTweet(t)),
          pagination: {
            has_next_page: Boolean(res.data.has_next_page && res.data.next_cursor),
            next_cursor: res.data.next_cursor || undefined,
            returned: sliced.length,
            api_page_size: rawTweets.length,
          },
          meta: res.meta,
        });
      }),
  );
}
