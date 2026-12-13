# twitter-mcp

Self-hosted, read-only remote MCP server wrapping the [twitterapi.io](https://twitterapi.io) API on **Cloudflare Workers** (Stateless Streamable HTTP + Workers KV cache + daily credit safety guard).

Built to replace the hosted official MCP (`@twitterapi_io/mcp-server`) with full X Article reading, thread context, sortable Replies V2, curated X Lists, credibility checks, compact LLM-friendly responses, and strict server-side API key isolation.

## Why Build This?

- **Read X Articles end-to-end**: Tweets sharing X Articles often contain only a `t.co` link. `read_post` automatically detects article shares, calls `GET /twitter/article`, and converts Draft.js blocks (headings, blockquotes, lists, code blocks, images, bold/italic inline styles) into clean Markdown.
- **Cover missing read endpoints**: Adds thread context, Replies V2 (`Relevance`/`Latest`/`Likes`), X List timelines & members, Community tweets & info, user search, verified followers, Spaces, and credit balance monitoring.
- **Keep your API key private**: `TWITTERAPI_IO_API_KEY` stays strictly in Cloudflare Worker secrets; clients authenticate with a separate 256-bit `MCP_AUTH_TOKEN` (`Authorization: Bearer`).
- **Save LLM context and API credits**: Strips bloated tweet/user fields, expands `t.co` URLs, caps quote nesting to 1 level, caches responses in Cloudflare KV, and enforces a daily credit circuit breaker.
- **Strictly read-only**: Excludes cookie-based write/login endpoints to avoid X account suspension risks.

## Architecture

```text
MCP Client (claude.ai / Claude Code / Antigravity / MCP Inspector)
  -- HTTPS POST /mcp (Authorization: Bearer <MCP_AUTH_TOKEN>) -->
    Cloudflare Worker (Stateless Streamable HTTP)
      ├── Workers KV (tiered TTL cache + daily credit budget counter + per-minute rate limit)
      └── twitterapi.io REST API (X-API-Key from Worker secret)
```

## Tools (19 Read-Only)

| Category | Tools |
| :--- | :--- |
| **Posts & Articles** | `read_post` (auto-detects X Articles + optional thread), `get_article`, `get_tweet_thread` |
| **Search & Reactions** | `search_tweets`, `get_tweets_by_ids` (up to 50), `get_tweet_replies` (V2 sortable + V1 time range), `get_tweet_quotes` |
| **Users & Credibility** | `get_user_info` (optional `include_about` for country & username-change history), `get_user_tweets`, `get_user_mentions`, `search_users`, `get_user_connections` (`followings`, `followers`, `verified_followers`) |
| **Lists, Communities & Trends** | `get_list_tweets`, `get_list_members`, `search_community_tweets`, `get_community_info`, `get_trends` (WOEID + location aliases), `get_space_detail` |
| **Account** | `get_credit_balance` (remaining credits, USD equivalent, today's MCP usage & cache savings) |

## Cost & Reliability Guards

- **Tiered KV Cache**: 7 days for X Articles (100 credits/call), 12h for user profiles, 6h for community info, 1h for list members / verified followers, 30m for tweets by ID, 15m for threads, 5m for searches & feeds (`bypass_cache: true` available).
- **Daily Safety Cap**: Defaults to `DAILY_CREDIT_LIMIT=10000` ($0.10/day, ~666 tweets) plus `RATE_LIMIT_PER_MIN=30`.
- **Upstream Error Handling**: Immediately stops on HTTP `402` (credits exhausted) with zero retries; retries unbilled HTTP `503` up to 2 times with jittered backoff.

## Local Development

```bash
pnpm install
cp .dev.vars.example .dev.vars            # set TWITTERAPI_IO_API_KEY and MCP_AUTH_TOKEN
cp wrangler.jsonc.example wrangler.jsonc  # set your custom domain and KV namespace ID
pnpm typecheck
pnpm test
pnpm dev                                  # http://localhost:8787/mcp
```

Test locally with MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP
# URL: http://localhost:8787/mcp
# Header: Authorization: Bearer <MCP_AUTH_TOKEN>
```

## Deployment (Cloudflare Workers)

1. Copy the config template and create a Workers KV namespace:
   ```bash
   cp wrangler.jsonc.example wrangler.jsonc
   pnpm exec wrangler kv namespace create CACHE
   ```
   Put the returned KV namespace `id` and your custom subdomain (e.g. `twitter-mcp.example.com`) into `wrangler.jsonc` (`wrangler.jsonc` is gitignored so your personal domain and resource IDs stay local).
2. Generate a strong client Bearer token and upload Worker secrets:
   ```bash
   openssl rand -hex 32
   pnpm exec wrangler secret put TWITTERAPI_IO_API_KEY
   pnpm exec wrangler secret put MCP_AUTH_TOKEN
   ```
3. Deploy:
   ```bash
   pnpm deploy
   ```

## Connecting to Claude (`claude.ai`)

1. Open **Customize -> Connectors -> Add custom connector**.
2. **URL**: `https://twitter-mcp.example.com/mcp`
3. **Sign-in Method**: **API key** -> **Send as**: **`Authorization: Bearer`** -> paste `MCP_AUTH_TOKEN`.
4. Tip for scheduled briefings: avoid running at `:00` or `:30` (e.g., schedule at `:17` or `:43`) to dodge top-of-hour `503` spikes on `twitterapi.io`.

## Optional: Single-User OAuth 2.1 (ChatGPT Connectors)

For clients that require OAuth 2.1 (such as ChatGPT Apps & Connectors), this server includes an opt-in, self-contained single-user OAuth 2.1 provider backed by a **SQLite Durable Object (`OAuthStore`)** for strongly consistent single-use authorization codes and rotating refresh tokens (with family revocation on reuse).

1. Set `OAUTH_ISSUER` (e.g. `https://twitter-mcp.example.com`) and `OAUTH_SCOPE` (`twitter:read`) in `wrangler.jsonc`.
2. Generate a PBKDF2-SHA256 passphrase hash and upload `OAUTH_PASSPHRASE_HASH` (and optionally `OAUTH_PRE_CLIENT_ID` + `OAUTH_PRE_CLIENT_SECRET_HASH`) via `wrangler secret put`.
3. Deploy with `pnpm deploy`. Existing static `Authorization: Bearer <MCP_AUTH_TOKEN>` clients continue to work alongside OAuth 2.1.

## License

MIT
