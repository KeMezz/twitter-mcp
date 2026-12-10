import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TwitterService } from "../../twitter/service.js";
import type { RawMyInfoResponse } from "../../twitter/types.js";
import { jsonToolResult, READ_ONLY_ANNOTATIONS, runToolSafely } from "../helpers.js";

export function registerAccountTools(server: McpServer, service: TwitterService): void {
  server.registerTool(
    "get_credit_balance",
    {
      title: "Get twitterapi.io Credit Balance & Today's Usage",
      description:
        "Check remaining twitterapi.io prepaid credit balance (USD equivalent included) along with today's estimated MCP credit usage, safety budget limit, and cache savings. Always allowed even if the daily safety cap is reached.",
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () =>
      runToolSafely(async () => {
        const res = await service.call<RawMyInfoResponse>({
          endpoint: "/oapi/my/info",
          ttlSeconds: 0,
          skipBudgetCheck: true,
          estimateCredits: () => 0,
        });

        const credits = res.data.recharge_credits ?? 0;
        const today = await service.getTodayStats();

        return jsonToolResult({
          remaining_credits: credits,
          remaining_usd: Number((credits / 100_000).toFixed(4)),
          approx_tweets_remaining: Math.floor(credits / 15),
          approx_articles_remaining: Math.floor(credits / 100),
          today_mcp_stats: today,
        });
      }),
  );
}
