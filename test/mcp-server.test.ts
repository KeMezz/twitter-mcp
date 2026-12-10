import { describe, expect, it, vi } from "vitest";
import { handleWorkerRequest, type Env } from "../src/index.js";
import { MemoryCacheStore } from "../src/guard/cache.js";
import { TwitterApiClient, TwitterApiError } from "../src/twitter/client.js";

const TEST_ENV: Env = {
  TWITTERAPI_IO_API_KEY: "test-twitter-secret",
  MCP_AUTH_TOKEN: "test-mcp-bearer-token-256bit",
  DAILY_CREDIT_LIMIT: "10000",
  RATE_LIMIT_PER_MIN: "30",
  CACHE_ENABLED: "true",
  TIMEZONE: "Asia/Seoul",
};

function makeMcpRequest(body: unknown, token?: string): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return new Request("https://twitter-mcp.example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("TwitterApiClient retries and errors", () => {
  it("retries 503 up to 2 times and succeeds without throwing", async () => {
    let calls = 0;
    const fetchMock: typeof fetch = async () => {
      calls += 1;
      if (calls <= 2) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return Response.json({ recharge_credits: 50000 });
    };

    const client = new TwitterApiClient({
      apiKey: "key",
      fetchFn: fetchMock,
      sleepFn: async () => {},
    });

    const data = await client.get<{ recharge_credits: number }>("/oapi/my/info");
    expect(data.recharge_credits).toBe(50000);
    expect(calls).toBe(3);
  });

  it("stops immediately on 402 without retrying", async () => {
    let calls = 0;
    const fetchMock: typeof fetch = async () => {
      calls += 1;
      return new Response("Payment Required", { status: 402 });
    };

    const client = new TwitterApiClient({
      apiKey: "key",
      fetchFn: fetchMock,
      sleepFn: async () => {},
    });

    await expect(client.get("/twitter/tweets", { tweet_ids: "1" })).rejects.toThrow(TwitterApiError);
    expect(calls).toBe(1);
  });
});

describe("MCP Streamable HTTP Worker end-to-end", () => {
  it("serves /health and rejects unauthorized /mcp calls with 401", async () => {
    const health = await handleWorkerRequest(
      new Request("https://twitter-mcp.example.com/health"),
      TEST_ENV,
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: "twitter-mcp" });

    const unauth = await handleWorkerRequest(
      makeMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      TEST_ENV,
    );
    expect(unauth.status).toBe(401);

    const wrongToken = await handleWorkerRequest(
      makeMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "wrong-token"),
      TEST_ENV,
    );
    expect(wrongToken.status).toBe(401);
  });

  it("lists all 19 read-only tools", async () => {
    const res = await handleWorkerRequest(
      makeMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, TEST_ENV.MCP_AUTH_TOKEN),
      TEST_ENV,
      { cacheOverride: new MemoryCacheStore() },
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    const names = json.result.tools.map((t) => t.name);
    expect(names).toHaveLength(19);
    expect(names).toContain("read_post");
    expect(names).toContain("get_article");
    expect(names).toContain("get_tweet_thread");
    expect(names).toContain("get_list_tweets");
    expect(names).toContain("get_list_members");
    expect(names).toContain("get_user_connections");
    expect(names).toContain("get_community_info");
    expect(names).toContain("get_credit_balance");
  });

  it("auto-fetches X Article in read_post and caches subsequent calls (0 credits)", async () => {
    const cache = new MemoryCacheStore();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/twitter/tweets") {
        return Response.json({
          tweets: [
            {
              id: "1905545699552375179",
              text: "https://t.co/articleShort",
              entities: {
                urls: [
                  {
                    url: "https://t.co/articleShort",
                    expanded_url: "https://x.com/i/article/999",
                  },
                ],
              },
              author: { id: "1", userName: "author1", name: "Author One", isBlueVerified: true },
            },
          ],
        });
      }
      if (url.pathname === "/twitter/article") {
        return Response.json({
          article: {
            title: "Deep Dive on MCP",
            likeCount: 500,
            contents: [
              { type: "header-two", text: "Why Remote MCP" },
              { type: "unstyled", text: "It runs cleanly on Workers." },
            ],
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const callBody = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "read_post",
        arguments: {
          tweet_url_or_id: "https://x.com/author1/status/1905545699552375179?s=20",
        },
      },
    };

    // First call: hits /twitter/tweets + /twitter/article = 115 credits
    const first = await handleWorkerRequest(
      makeMcpRequest(callBody, TEST_ENV.MCP_AUTH_TOKEN),
      TEST_ENV,
      { fetchFn: fetchMock, cacheOverride: cache },
    );
    const firstRpc = (await first.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(firstRpc.result.isError).toBeUndefined();
    const firstPayload = JSON.parse(firstRpc.result.content[0]!.text);
    expect(firstPayload.found).toBe(true);
    expect(firstPayload.article.title).toBe("Deep Dive on MCP");
    expect(firstPayload.article.markdown).toContain("## Why Remote MCP");
    expect(firstPayload.meta.cached).toBe(false);
    expect(firstPayload.meta.estimated_credits).toBe(115);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Second call: 100% cache hit, 0 upstream calls, 0 credits
    const second = await handleWorkerRequest(
      makeMcpRequest(callBody, TEST_ENV.MCP_AUTH_TOKEN),
      TEST_ENV,
      { fetchFn: fetchMock, cacheOverride: cache },
    );
    const secondRpc = (await second.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const secondPayload = JSON.parse(secondRpc.result.content[0]!.text);
    expect(secondPayload.meta.cached).toBe(true);
    expect(secondPayload.meta.estimated_credits).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("blocks upstream calls when daily credit safety budget is exceeded", async () => {
    const cache = new MemoryCacheStore();
    const tightEnv: Env = { ...TEST_ENV, DAILY_CREDIT_LIMIT: "50" };
    const fetchMock = vi.fn(async () => Response.json({ article: { title: "Expensive" } }));

    const res = await handleWorkerRequest(
      makeMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "get_article",
            arguments: { tweet_url_or_id: "123456" },
          },
        },
        tightEnv.MCP_AUTH_TOKEN,
      ),
      tightEnv,
      { fetchFn: fetchMock, cacheOverride: cache },
    );

    const rpc = (await res.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(rpc.result.isError).toBe(true);
    expect(rpc.result.content[0]!.text).toContain("Daily safety budget exceeded");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves username to user_id for verified_followers and supports get_credit_balance", async () => {
    const cache = new MemoryCacheStore();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/twitter/user/info") {
        return Response.json({
          data: { id: "44196397", userName: "testexpert", name: "Test Expert" },
        });
      }
      if (url.pathname === "/twitter/user/verifiedFollowers") {
        expect(url.searchParams.get("user_id")).toBe("44196397");
        return Response.json({
          followers: [
            { id: "10", userName: "peer1", name: "Peer One", isBlueVerified: true, followers: 50000 },
          ],
          has_next_page: false,
        });
      }
      if (url.pathname === "/oapi/my/info") {
        return Response.json({ recharge_credits: 250000 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const vfRes = await handleWorkerRequest(
      makeMcpRequest(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "get_user_connections",
            arguments: { username: "@testexpert", relation: "verified_followers" },
          },
        },
        TEST_ENV.MCP_AUTH_TOKEN,
      ),
      TEST_ENV,
      { fetchFn: fetchMock, cacheOverride: cache },
    );
    const vfPayload = JSON.parse(
      ((await vfRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!
        .text,
    );
    expect(vfPayload.user_id).toBe("44196397");
    expect(vfPayload.users).toHaveLength(1);
    expect(vfPayload.users[0].username).toBe("peer1");

    const balRes = await handleWorkerRequest(
      makeMcpRequest(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "get_credit_balance", arguments: {} },
        },
        TEST_ENV.MCP_AUTH_TOKEN,
      ),
      TEST_ENV,
      { fetchFn: fetchMock, cacheOverride: cache },
    );
    const balPayload = JSON.parse(
      ((await balRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!
        .text,
    );
    expect(balPayload.remaining_credits).toBe(250000);
    expect(balPayload.remaining_usd).toBe(2.5);
    expect(balPayload.today_mcp_stats.estimated_credits_used).toBeGreaterThan(0);
  });
});
