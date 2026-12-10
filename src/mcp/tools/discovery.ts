import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  compactCommunity,
  compactSpace,
  compactTrend,
  compactTweet,
  compactUser,
} from "../../format/compact.js";
import { resolveWoeid } from "../../format/woeid.js";
import { estimateTweetCredits } from "../../guard/budget.js";
import { TTL_SECONDS } from "../../guard/cache.js";
import type { TwitterService } from "../../twitter/service.js";
import type {
  RawCommunityInfo,
  RawSpaceDetail,
  RawTrend,
  RawTweetsPage,
  RawUsersPage,
} from "../../twitter/types.js";
import { parseCommunityId, parseListId, parseSpaceId } from "../../twitter/url-parser.js";
import { jsonToolResult, READ_ONLY_ANNOTATIONS, runToolSafely } from "../helpers.js";

export function registerDiscoveryTools(server: McpServer, service: TwitterService): void {
  server.registerTool(
    "get_list_tweets",
    {
      title: "Get X List Tweets",
      description:
        "Fetch recent tweets from a curated X List (supports since_time/until_time UNIX timestamps). Ideal for daily morning briefings because one call covers all curated accounts (15 credits/tweet).",
      inputSchema: {
        list_url_or_id: z
          .string()
          .min(1)
          .describe("X List URL (https://x.com/i/lists/...) or numeric list ID"),
        since_time: z
          .number()
          .int()
          .optional()
          .describe("UNIX timestamp (seconds) lower bound — great for fetching last 24 hours."),
        until_time: z.number().int().optional().describe("UNIX timestamp (seconds) upper bound."),
        include_replies: z.boolean().default(false),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const listId = parseListId(args.list_url_or_id);
        const res = await service.call<RawTweetsPage>({
          endpoint: "/twitter/list/tweets",
          params: {
            listId,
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
          list_id: listId,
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
    "get_list_members",
    {
      title: "Get X List Members (Source Quality Check)",
      description:
        "Inspect the accounts curated inside an X List (20 per page, cached 1 hour) to verify source quality and coverage.",
      inputSchema: {
        list_url_or_id: z.string().min(1).describe("X List URL or numeric list ID"),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const listId = parseListId(args.list_url_or_id);
        const res = await service.call<RawUsersPage>({
          endpoint: "/twitter/list/members",
          params: { list_id: listId, cursor: args.cursor },
          ttlSeconds: TTL_SECONDS.listMembers,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: (d) => Math.max(15, (d.members?.length ?? 0) * 18),
        });

        const rawMembers = res.data.members ?? [];
        const sliced = rawMembers.slice(0, args.limit);
        return jsonToolResult({
          list_id: listId,
          members: args.detail === "full" ? sliced : sliced.map(compactUser),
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
    "search_community_tweets",
    {
      title: "Read or Search X Community Tweets",
      description:
        "Either read recent tweets from a specific X Community (provide community_url_or_id) OR search tweets across all X Communities by keyword (provide query). Costs 15 credits/tweet.",
      inputSchema: {
        community_url_or_id: z
          .string()
          .optional()
          .describe("Specific X Community URL or ID to read its timeline"),
        query: z
          .string()
          .optional()
          .describe("Keyword to search across all X Communities (used when community_url_or_id is omitted)"),
        query_type: z.enum(["Latest", "Top"]).default("Latest"),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(20).default(20),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        if (!args.community_url_or_id && !args.query) {
          throw new Error("Provide either community_url_or_id or query.");
        }

        if (args.community_url_or_id) {
          const communityId = parseCommunityId(args.community_url_or_id);
          const res = await service.call<RawTweetsPage>({
            endpoint: "/twitter/community/tweets",
            params: { community_id: communityId, cursor: args.cursor },
            ttlSeconds: TTL_SECONDS.feed,
            bypassCache: args.bypass_cache,
            minCredits: 15,
            estimateCredits: (d) => estimateTweetCredits(d.tweets?.length ?? 0),
          });
          const rawTweets = res.data.tweets ?? [];
          const sliced = rawTweets.slice(0, args.limit);
          return jsonToolResult({
            community_id: communityId,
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
          endpoint: "/twitter/community/get_tweets_from_all_community",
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
    "get_community_info",
    {
      title: "Get X Community Info (Credibility Check)",
      description:
        "Get metadata, description, member count, creator, and rules of an X Community (20 credits, cached 6 hours). Useful for assessing source credibility.",
      inputSchema: {
        community_url_or_id: z.string().min(1).describe("X Community URL or numeric community ID"),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const communityId = parseCommunityId(args.community_url_or_id);
        const res = await service.call<{ community_info?: RawCommunityInfo }>({
          endpoint: "/twitter/community/info",
          params: { community_id: communityId },
          ttlSeconds: TTL_SECONDS.communityInfo,
          bypassCache: args.bypass_cache,
          minCredits: 20,
          estimateCredits: () => 20,
        });

        const info = res.data.community_info;
        return jsonToolResult({
          community_id: communityId,
          community: info ? (args.detail === "full" ? info : compactCommunity(info)) : null,
          meta: res.meta,
        });
      }),
  );

  server.registerTool(
    "get_trends",
    {
      title: "Get X Trending Topics",
      description:
        "Get current trending topics on X for a location. Supports friendly location names ('worldwide', 'korea', 'seoul', 'japan', 'tokyo', 'us', 'uk', etc.) or a numeric WOEID.",
      inputSchema: {
        location: z
          .union([z.string(), z.number()])
          .default("worldwide")
          .describe("Location alias (e.g. 'korea', 'japan', 'us', 'worldwide') or numeric WOEID"),
        count: z.number().int().min(1).max(50).default(20),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const { woeid, label } = resolveWoeid(args.location);
        const res = await service.call<{ trends?: RawTrend[] }>({
          endpoint: "/twitter/trends",
          params: { woeid, count: args.count },
          ttlSeconds: TTL_SECONDS.feed,
          bypassCache: args.bypass_cache,
          minCredits: 15,
          estimateCredits: () => 15,
        });

        return jsonToolResult({
          location: label,
          woeid,
          trends: (res.data.trends ?? []).slice(0, args.count).map(compactTrend),
          meta: res.meta,
        });
      }),
  );

  server.registerTool(
    "get_space_detail",
    {
      title: "Get X Space Detail",
      description:
        "Get details of an X Space by URL or Space ID (title, live/ended state, creator, hosts, speakers, listener counts). Costs 30 credits.",
      inputSchema: {
        space_url_or_id: z
          .string()
          .min(1)
          .describe("X Space URL (https://x.com/i/spaces/...) or Space ID"),
        detail: z.enum(["compact", "full"]).default("compact"),
        bypass_cache: z.boolean().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) =>
      runToolSafely(async () => {
        const spaceId = parseSpaceId(args.space_url_or_id);
        const res = await service.call<{ data?: { space?: RawSpaceDetail } }>({
          endpoint: "/twitter/spaces/detail",
          params: { space_id: spaceId },
          ttlSeconds: TTL_SECONDS.spaceDetail,
          bypassCache: args.bypass_cache,
          minCredits: 30,
          estimateCredits: () => 30,
        });

        const space = res.data.data?.space;
        return jsonToolResult({
          space_id: spaceId,
          space: space ? (args.detail === "full" ? space : compactSpace(space)) : null,
          meta: res.meta,
        });
      }),
  );
}
