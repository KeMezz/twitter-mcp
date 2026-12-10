import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isAuthorizedRequest } from "./auth/bearer.js";
import { BudgetGuard } from "./guard/budget.js";
import { KvCacheStore, MemoryCacheStore, type CacheStore } from "./guard/cache.js";
import { createTwitterMcpServer } from "./mcp/server.js";
import { TwitterApiClient } from "./twitter/client.js";
import { TwitterService } from "./twitter/service.js";

export interface Env {
  TWITTERAPI_IO_API_KEY: string;
  MCP_AUTH_TOKEN: string;
  CACHE?: KVNamespace;
  DAILY_CREDIT_LIMIT?: string;
  RATE_LIMIT_PER_MIN?: string;
  CACHE_ENABLED?: string;
  TIMEZONE?: string;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Fallback in-memory store when KV binding is absent (e.g. unit tests)
const fallbackMemoryStore = new MemoryCacheStore();

export function buildTwitterService(env: Env, fetchFn?: typeof fetch, cacheOverride?: CacheStore): TwitterService {
  const cache: CacheStore =
    cacheOverride ?? (env.CACHE ? new KvCacheStore(env.CACHE) : fallbackMemoryStore);

  const dailyLimit = Number(env.DAILY_CREDIT_LIMIT ?? "10000");
  const rateLimit = Number(env.RATE_LIMIT_PER_MIN ?? "30");
  const cacheEnabled = (env.CACHE_ENABLED ?? "true").toLowerCase() !== "false";

  const budget = new BudgetGuard({
    store: cache,
    dailyCreditLimit: Number.isFinite(dailyLimit) ? dailyLimit : 10000,
    rateLimitPerMin: Number.isFinite(rateLimit) ? rateLimit : 30,
    timezone: env.TIMEZONE || "Asia/Seoul",
  });

  const client = new TwitterApiClient({
    apiKey: env.TWITTERAPI_IO_API_KEY,
    fetchFn,
  });

  return new TwitterService({ client, cache, budget, cacheEnabled });
}

export async function handleWorkerRequest(
  request: Request,
  env: Env,
  options?: { fetchFn?: typeof fetch; cacheOverride?: CacheStore },
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (url.pathname === "/health" && request.method === "GET") {
    return withCors(
      Response.json({
        ok: true,
        service: "twitter-mcp",
        version: "1.0.0",
      }),
    );
  }

  if (url.pathname === "/robots.txt" && request.method === "GET") {
    return new Response("User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  if (url.pathname !== "/mcp") {
    return withCors(
      Response.json(
        { error: "Not found. Use POST /mcp for Streamable HTTP MCP requests." },
        { status: 404 },
      ),
    );
  }

  const authorized = await isAuthorizedRequest(request, env.MCP_AUTH_TOKEN);
  if (!authorized) {
    return withCors(
      Response.json(
        { error: "Unauthorized. Provide a valid Authorization: Bearer <token> header." },
        {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer realm="twitter-mcp"' },
        },
      ),
    );
  }

  // Stateless Streamable HTTP: GET/DELETE are not used for stateful sessions
  if (request.method === "GET" || request.method === "DELETE") {
    return withCors(
      Response.json(
        { error: "Stateless MCP server: use POST /mcp with JSON-RPC payloads." },
        { status: 405, headers: { Allow: "POST, OPTIONS" } },
      ),
    );
  }

  if (request.method !== "POST") {
    return withCors(new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } }));
  }

  const service = buildTwitterService(env, options?.fetchFn, options?.cacheOverride);
  const server = createTwitterMcpServer(service);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  // Normalize permissive Accept headers (e.g. "*/*" or "application/json") so
  // stateless JSON responses work seamlessly across all MCP clients.
  const accept = request.headers.get("accept") ?? "";
  let normalizedRequest = request;
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    const headers = new Headers(request.headers);
    headers.set("accept", "application/json, text/event-stream");
    normalizedRequest = new Request(request, { headers });
  }

  await server.connect(transport);
  try {
    const mcpResponse = await transport.handleRequest(normalizedRequest);
    return withCors(mcpResponse);
  } finally {
    await transport.close();
    await server.close();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
