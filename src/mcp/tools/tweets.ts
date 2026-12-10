import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { compactTweet } from "../../format/compact.js";
import { estimateTweetCredits } from "../../guard/budget.js";
import { TTL_SECONDS } from "../../guard/cache.js";
import type { TwitterService } from "../../twitter/service.js";
import type { RawTweetsPage } from "../../twitter/types.js";
import { parseTweetId } from "../../twitter/url-parser.js";
import { jsonToolResult, READ_ONLY_ANNOTATIONS, runToolSafely } from "../helpers.js";

export function registerTweetTools(server: McpServer, service: TwitterService): void {
  server.registerTool(
    "search_tweets",
    {
      title: "Advanced Search Tweets",
      description:
        "Search public X tweets using Twitter search operators (from:, since:, until:, since_time:, lang:, min_faves:, -is:retweet, etc.). Returns up to 20 tweets per page (15 credits/tweet, ~300cr/page). Narrow queries with time bounds to avoid wasted credits.",
      inputSchema: {
        query: z.string().min(1).describe("X search query, e.g. '(AI OR LLM) min_faves:50 lang:en'"),
        query_type: z
          .enum(["Latest", "Top"])
          .default("Latest")
          .describe("Sort order: 'Latest' (chronological) or 'Top' (relevance/engagement)."),
        cursor: z.string().optional().describe("Cursor for next page"),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const res = await service.call<RawTweetsPage>({
          endpoint: "/twitter/tweet/advanced_search",
          params: {
            query: args.query,
            queryType: args.query_type,
            cursor: args.cursor,
          },
          ttlSeconds: TTL_SECONDS.feed,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
        });

        const rawTweets = res.data.tweets ?? [];
        const sliced = rawTweets.slice(0, args.limit);
        return jsonToolResult({
          query: args.query,
          query_type: args.query_type,
          tweets: args.detail === "full" ? sliced : sliced.map((t) => compactTweet(t)),
          pagination: {
            has_next_page: Boolean(res.data.has_next_page && res.data.next_cursor),
            next_cursor: res.data.next_cursor || undefined,
            returned: sliced.length,
          },
          meta: res.meta,
        });
      }),
  );

  server.registerTool(
    "get_tweets_by_ids",
    {
      title: "Batch Get Tweets by IDs or URLs",
      description:
        "Fetch up to 50 tweets in one request by tweet IDs or X URLs (15 credits per returned tweet). Prefer this over repeated single calls when reading multiple regular posts.",
      inputSchema: {
        tweet_urls_or_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(50)
          .describe("List of 1 to 50 tweet IDs or X status URLs"),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const ids = [...new Set(args.tweet_urls_or_ids.map(parseTweetId))];
        const res = await service.call<RawTweetsPage>({
          endpoint: "/twitter/tweets",
          params: { tweet_ids: ids.join(",") },
          ttlSeconds: TTL_SECONDS.tweetsByIds,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
        });

        const rawTweets = (res.data.tweets ?? []).filter((t) => Boolean(t.id));
        const returnedIds = new Set(rawTweets.map((t) => t.id));
        const missingIds = ids.filter((id) => !returnedIds.has(id));

        return jsonToolResult({
          tweets: args.detail === "full" ? rawTweets : rawTweets.map((t) => compactTweet(t)),
          missing_ids: missingIds.length > 0 ? missingIds : undefined,
          meta: res.meta,
        });
      }),
  );

  server.registerTool(
    "get_tweet_replies",
    {
      title: "Get Tweet Replies (V2 Sortable)",
      description:
        "Get replies to a tweet. Uses Replies V2 by default supporting Relevance/Latest/Likes sorting; automatically uses V1 when since_time or until_time UNIX timestamps are specified. Costs 15 credits/tweet.",
      inputSchema: {
        tweet_url_or_id: z.string().min(1).describe("Tweet URL or numeric tweet ID"),
        sort: z
          .enum(["Relevance", "Latest", "Likes"])
          .default("Relevance")
          .describe("Sort order (Replies V2). Ignored if since_time/until_time are set."),
        since_time: z
          .number()
          .int()
          .optional()
          .describe("Optional UNIX timestamp (seconds) lower bound (routes to Replies V1)."),
        until_time: z
          .number()
          .int()
          .optional()
          .describe("Optional UNIX timestamp (seconds) upper bound (routes to Replies V1)."),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const tweetId = parseTweetId(args.tweet_url_or_id);
        const useV1 = args.since_time !== undefined || args.until_time !== undefined;
        const endpoint = useV1 ? "/twitter/tweet/replies" : "/twitter/tweet/replies/v2";
        const params = useV1
          ? {
              tweetId,
              sinceTime: args.since_time,
              untilTime: args.until_time,
              cursor: args.cursor,
            }
          : {
              tweetId,
              queryType: args.sort,
              cursor: args.cursor,
            };

        const res = await service.call<RawTweetsPage>({
          endpoint,
          params,
          ttlSeconds: TTL_SECONDS.feed,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
        });

        const rawTweets = res.data.tweets ?? [];
        const sliced = rawTweets.slice(0, args.limit);
        return jsonToolResult({
          tweet_id: tweetId,
          mode: useV1 ? "v1_time_filtered" : `v2_${args.sort.toLowerCase()}`,
          replies: args.detail === "full" ? sliced : sliced.map((t) => compactTweet(t)),
          pagination: {
            has_next_page: Boolean(res.data.has_next_page && res.data.next_cursor),
            next_cursor: res.data.next_cursor || undefined,
            returned: sliced.length,
          },
          meta: res.meta,
        });
      }),
  );

  server.registerTool(
    "get_tweet_quotes",
    {
      title: "Get Quote Tweets",
      description:
        "Get quote-tweets referencing a tweet to gauge community commentary and reactions. Costs 15 credits/tweet.",
      inputSchema: {
        tweet_url_or_id: z.string().min(1).describe("Tweet URL or numeric tweet ID"),
        since_time: z.number().int().optional().describe("UNIX timestamp (seconds) lower bound"),
        until_time: z.number().int().optional().describe("UNIX timestamp (seconds) upper bound"),
        include_replies: z.boolean().default(true),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const tweetId = parseTweetId(args.tweet_url_or_id);
        const res = await service.call<RawTweetsPage>({
          endpoint: "/twitter/tweet/quotes",
          params: {
            tweetId,
            sinceTime: args.since_time,
            untilTime: args.until_time,
            includeReplies: args.include_replies,
            cursor: args.cursor,
          },
          ttlSeconds: TTL_SECONDS.feed,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
        });

        const rawTweets = res.data.tweets ?? [];
        const sliced = rawTweets.slice(0, args.limit);
        return jsonToolResult({
          tweet_id: tweetId,
          quotes: args.detail === "full" ? sliced : sliced.map((t) => compactTweet(t)),
          pagination: {
            has_next_page: Boolean(res.data.has_next_page && res.data.next_cursor),
            next_cursor: res.data.next_cursor || undefined,
            returned: sliced.length,
          },
          meta: res.meta,
        });
      }),
  );
}
