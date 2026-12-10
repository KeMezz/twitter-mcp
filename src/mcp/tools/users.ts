import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { compactTweet, compactUser } from "../../format/compact.js";
import {
  estimateFollowerCredits,
  estimateTweetCredits,
  estimateVerifiedFollowerCredits,
} from "../../guard/budget.js";
import { TTL_SECONDS } from "../../guard/cache.js";
import type { TwitterService } from "../../twitter/service.js";
import type {
  RawTweetsPage,
  RawUserInfo,
  RawUserLastTweetsResponse,
  RawUsersPage,
} from "../../twitter/types.js";
import { normalizeUsername } from "../../twitter/url-parser.js";
import { jsonToolResult, READ_ONLY_ANNOTATIONS, runToolSafely } from "../helpers.js";

export function registerUserTools(server: McpServer, service: TwitterService): void {
  server.registerTool(
    "get_user_info",
    {
      title: "Get X User Profile & Credibility Info",
      description:
        "Get an X user's profile (bio, followers, verification, creation date, pinned tweet, suspended/automated status). Set include_about=true (+30 credits) to also fetch account country, creation method, and username-change history for credibility/impersonation checks.",
      inputSchema: {
        username: z.string().min(1).describe("X username (with or without @) or profile URL"),
        include_about: z
          .boolean()
          .default(false)
          .describe(
            "Also call /twitter/user_about (+30 credits, cached 12h) for country and username change history.",
          ),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const userName = normalizeUsername(args.username);
        const infoRes = await service.call<{ data?: RawUserInfo }>({
          endpoint: "/twitter/user/info",
          params: { userName },
          ttlSeconds: TTL_SECONDS.userProfile,
          bypassCache: args.bypass_cache,
          minCredits: 18,
          estimateCredits: () => 18,
        });

        let aboutData: Record<string, unknown> | undefined;
        let totalCredits = infoRes.meta.estimated_credits;
        let allCached = infoRes.meta.cached;
        let dailyUsed = infoRes.meta.daily_credits_used;
        let dailyLimit = infoRes.meta.daily_credit_limit;

        if (args.include_about) {
          const aboutRes = await service.call<{ data?: Record<string, unknown> }>({
            endpoint: "/twitter/user_about",
            params: { userName },
            ttlSeconds: TTL_SECONDS.userProfile,
            bypassCache: args.bypass_cache,
            minCredits: 30,
            estimateCredits: () => 30,
          });
          aboutData = aboutRes.data.data;
          totalCredits += aboutRes.meta.estimated_credits;
          allCached = allCached && aboutRes.meta.cached;
          dailyUsed = aboutRes.meta.daily_credits_used;
          dailyLimit = aboutRes.meta.daily_credit_limit;
        }

        const user = infoRes.data.data;
        return jsonToolResult({
          user: user ? (args.detail === "full" ? user : compactUser(user)) : null,
          about: aboutData,
          meta: {
            cached: allCached,
            estimated_credits: totalCredits,
            daily_credits_used: dailyUsed,
            daily_credit_limit: dailyLimit,
          },
        });
      }),
  );

  server.registerTool(
    "get_user_tweets",
    {
      title: "Get User Recent Tweets",
      description:
        "Get a user's recent tweets (up to 20 per page, 15 credits/tweet). Accepts username (default, uses last_tweets) or numeric user_id (uses tweet_timeline).",
      inputSchema: {
        username: z.string().optional().describe("X username or profile URL"),
        user_id: z.string().optional().describe("Numeric X user ID (optional alternative to username)"),
        include_replies: z.boolean().default(false),
        include_retweets: z
          .boolean()
          .default(true)
          .describe("When false, filters retweets out of the returned list to save context."),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        if (!args.username && !args.user_id) {
          throw new Error("Provide either username or user_id.");
        }

        if (args.username) {
          const userName = normalizeUsername(args.username);
          const res = await service.call<RawUserLastTweetsResponse>({
            endpoint: "/twitter/user/last_tweets",
            params: {
              userName,
              includeReplies: args.include_replies,
              cursor: args.cursor,
            },
            ttlSeconds: TTL_SECONDS.feed,
            bypassCache: args.bypass_cache,
            minCredits: 15,
            estimateCredits: (d) =>
              estimateTweetCredits((d.data?.tweets ?? d.tweets ?? []).length),
          });

          const rawTweets = res.data.data?.tweets ?? res.data.tweets ?? [];
          const filtered = args.include_retweets
            ? rawTweets
            : rawTweets.filter((t) => !t.isRetweet);
          const sliced = filtered.slice(0, args.limit);
          const pinned = res.data.data?.pin_tweet;

          return jsonToolResult({
            username: userName,
            pinned_tweet: pinned ? (args.detail === "full" ? pinned : compactTweet(pinned)) : undefined,
            tweets: args.detail === "full" ? sliced : sliced.map((t) => compactTweet(t)),
            pagination: {
              has_next_page: Boolean(res.data.has_next_page && res.data.next_cursor),
              next_cursor: res.data.next_cursor || undefined,
              returned: sliced.length,
            },
            meta: res.meta,
          });
        }

        const res = await service.call<RawTweetsPage>({
          endpoint: "/twitter/user/tweet_timeline",
          params: {
            userId: args.user_id,
            includeReplies: args.include_replies,
            includeParentTweet: args.include_replies,
            cursor: args.cursor,
          },
          ttlSeconds: TTL_SECONDS.feed,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
        });

        const rawTweets = res.data.tweets ?? [];
        const filtered = args.include_retweets
          ? rawTweets
          : rawTweets.filter((t) => !t.isRetweet);
        const sliced = filtered.slice(0, args.limit);

        return jsonToolResult({
          user_id: args.user_id,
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
    "get_user_mentions",
    {
      title: "Get User Mentions",
      description:
        "Get recent tweets mentioning a specific X account (up to 20 per page, 15 credits/tweet).",
      inputSchema: {
        username: z.string().min(1).describe("X username or profile URL"),
        since_time: z.number().int().optional(),
        until_time: z.number().int().optional(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const userName = normalizeUsername(args.username);
        const res = await service.call<RawTweetsPage>({
          endpoint: "/twitter/user/mentions",
          params: {
            userName,
            sinceTime: args.since_time,
            untilTime: args.until_time,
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
          username: userName,
          mentions: args.detail === "full" ? sliced : sliced.map((t) => compactTweet(t)),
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
    "search_users",
    {
      title: "Search X Users",
      description:
        "Search X accounts by keyword/name/topic to find authoritative people or organizations.",
      inputSchema: {
        query: z.string().min(1).describe("Search keyword"),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(15),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const res = await service.call<RawUsersPage>({
          endpoint: "/twitter/user/search",
          params: { query: args.query, cursor: args.cursor },
          ttlSeconds: TTL_SECONDS.feed,
          bypassCache: args.bypass_cache,
          minCredits: 18,
          estimateCredits: (d) => Math.max(15, (d.users?.length ?? 0) * 18),
        });

        const rawUsers = res.data.users ?? [];
        const sliced = rawUsers.slice(0, args.limit);
        return jsonToolResult({
          query: args.query,
          users: args.detail === "full" ? sliced : sliced.map(compactUser),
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
    "get_user_connections",
    {
      title: "Get User Followings / Followers / Verified Followers",
      description:
        "Inspect who an account follows ('followings'), who follows it ('followers'), or its verified/blue-check followers ('verified_followers', ~60cr/page — great for verifying whether reputable peers actually follow an account). Automatically resolves username to user_id when needed.",
      inputSchema: {
        username: z.string().min(1).describe("X username or profile URL"),
        relation: z
          .enum(["followings", "followers", "verified_followers"])
          .describe(
            "Connection type: 'verified_followers' is ideal for checking account credibility.",
          ),
        page_size: z
          .number()
          .int()
          .min(20)
          .max(200)
          .default(50)
          .describe("API pageSize for followers/followings (20-200; ignored for verified_followers)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(30)
          .describe("Maximum users to return in tool output to keep context concise."),
        cursor: z.string().optional(),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const userName = normalizeUsername(args.username);

        if (args.relation === "verified_followers") {
          // /twitter/user/verifiedFollowers requires numeric user_id
          const profileRes = await service.call<{ data?: RawUserInfo }>({
            endpoint: "/twitter/user/info",
            params: { userName },
            ttlSeconds: TTL_SECONDS.userProfile,
            bypassCache: false,
            minCredits: 18,
            estimateCredits: () => 18,
          });
          const userId = profileRes.data.data?.id;
          if (!userId) {
            throw new Error(`Could not resolve user_id for @${userName}.`);
          }

          const res = await service.call<RawUsersPage>({
            endpoint: "/twitter/user/verifiedFollowers",
            params: { user_id: userId, cursor: args.cursor },
            ttlSeconds: TTL_SECONDS.verifiedFollowers,
            bypassCache: args.bypass_cache,
            minCredits: 15,
            estimateCredits: (d) => estimateVerifiedFollowerCredits(d.followers?.length ?? 0),
          });

          const rawUsers = res.data.followers ?? [];
          const sliced = rawUsers.slice(0, args.limit);
          return jsonToolResult({
            username: userName,
            user_id: userId,
            relation: args.relation,
            users: args.detail === "full" ? sliced : sliced.map(compactUser),
            pagination: {
              has_next_page: Boolean(res.data.has_next_page && res.data.next_cursor),
              next_cursor: res.data.next_cursor || undefined,
              returned: sliced.length,
            },
            meta: {
              cached: profileRes.meta.cached && res.meta.cached,
              estimated_credits: profileRes.meta.estimated_credits + res.meta.estimated_credits,
              daily_credits_used: res.meta.daily_credits_used,
              daily_credit_limit: res.meta.daily_credit_limit,
            },
          });
        }

        const endpoint =
          args.relation === "followings" ? "/twitter/user/followings" : "/twitter/user/followers";
        const res = await service.call<RawUsersPage>({
          endpoint,
          params: {
            userName,
            pageSize: args.page_size,
            cursor: args.cursor,
          },
          ttlSeconds: TTL_SECONDS.feed,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) =>
            estimateFollowerCredits((d.followings ?? d.followers ?? []).length),
        });

        const rawUsers =
          args.relation === "followings"
            ? (res.data.followings ?? [])
            : (res.data.followers ?? []);
        const sliced = rawUsers.slice(0, args.limit);

        return jsonToolResult({
          username: userName,
          relation: args.relation,
          users: args.detail === "full" ? sliced : sliced.map(compactUser),
          pagination: {
            has_next_page: Boolean(res.data.has_next_page && res.data.next_cursor),
            next_cursor: res.data.next_cursor || undefined,
            returned: sliced.length,
            api_page_size: rawUsers.length,
          },
          meta: res.meta,
        });
      }),
  );
}
