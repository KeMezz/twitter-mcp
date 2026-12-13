import { describe, expect, it } from "vitest";
import type { OAuthRpcClient } from "../src/auth/oauth.js";
import {
  OAuthCore,
  buildOAuthConfig,
  dispatchOAuthOp,
  hashPassphrase,
  pkceS256,
  sha256Hex,
  type SqlDriver,
} from "../src/auth/oauth-store.js";
import { handleWorkerRequest, type Env } from "../src/index.js";

interface NodeSqliteStmt {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface NodeSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStmt;
}

async function createNodeSqlDriver(): Promise<SqlDriver> {
  const mod = (await import("node:sqlite" as string)) as {
    DatabaseSync: new (path: string) => NodeSqliteDb;
  };
  const db = new mod.DatabaseSync(":memory:");
  return {
    exec(sql: string, ...params: unknown[]): void {
      if (params.length === 0) {
        db.exec(sql);
      } else {
        db.prepare(sql).run(...params);
      }
    },
    one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null {
      const row = db.prepare(sql).get(...params);
      return (row as T | undefined) ?? null;
    },
    all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
      return db.prepare(sql).all(...params) as T[];
    },
  };
}

function createDirectRpc(core: OAuthCore): OAuthRpcClient {
  return {
    async call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
      return (await dispatchOAuthOp(core, op, args)) as T;
    },
  };
}

describe("Twitter MCP OAuth 2.1 (SQLite DO core)", () => {
  it("supports full PKCE S256 flow, RFC 9207 iss, single-use replay rejection, refresh rotation + family revocation, and static Bearer compatibility", async () => {
    const passphraseHash = await hashPassphrase("owner-twitter-pass");
    const preClientSecretHash = await sha256Hex("pre-client-secret-xyz");

    const env: Env = {
      TWITTERAPI_IO_API_KEY: "dummy-api-key",
      MCP_AUTH_TOKEN: "static-bearer-for-claude",
      OAUTH_ISSUER: "https://twitter-mcp.example.com",
      OAUTH_RESOURCE: "https://twitter-mcp.example.com/mcp",
      OAUTH_SCOPE: "twitter:read",
      OAUTH_PASSPHRASE_HASH: passphraseHash,
      OAUTH_PRE_CLIENT_ID: "tw-pre-client",
      OAUTH_PRE_CLIENT_SECRET_HASH: preClientSecretHash,
    };

    const config = buildOAuthConfig(env)!;
    expect(config).not.toBeNull();
    const core = new OAuthCore(await createNodeSqlDriver(), config);
    const rpc = createDirectRpc(core);
    const call = (req: Request) => handleWorkerRequest(req, env, { oauthRpcOverride: rpc });

    // 1. Static Bearer still works for claude.ai & agy
    const rStatic = await call(
      new Request("https://twitter-mcp.example.com/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer static-bearer-for-claude",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(rStatic.status).toBe(200);
    const staticJson = (await rStatic.json()) as { result: { tools: Array<{ name: string }> } };
    expect(staticJson.result.tools.length).toBe(19);

    // 2. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate
    const r401 = await call(
      new Request("https://twitter-mcp.example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(r401.status).toBe(401);
    expect(r401.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://twitter-mcp.example.com/.well-known/oauth-protected-resource/mcp"',
    );

    // 3. Invalid Origin header rejected with 403
    const rBadOrigin = await call(
      new Request("https://twitter-mcp.example.com/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer static-bearer-for-claude",
          Origin: "https://evil.example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(rBadOrigin.status).toBe(403);

    // 4. Discovery documents (RFC 9728 + RFC 8414 + RFC 9207)
    const prm = (await (
      await call(new Request("https://twitter-mcp.example.com/.well-known/oauth-protected-resource/mcp"))
    ).json()) as { resource: string; scopes_supported: string[] };
    expect(prm.resource).toBe("https://twitter-mcp.example.com/mcp");
    expect(prm.scopes_supported).toEqual(["twitter:read"]);

    const asm = (await (
      await call(new Request("https://twitter-mcp.example.com/.well-known/oauth-authorization-server"))
    ).json()) as {
      issuer: string;
      authorization_response_iss_parameter_supported: boolean;
      scopes_supported: string[];
    };
    expect(asm.issuer).toBe("https://twitter-mcp.example.com");
    expect(asm.authorization_response_iss_parameter_supported).toBe(true);
    expect(asm.scopes_supported).toContain("offline_access");

    // 5. DCR rejects arbitrary redirect URI and accepts ChatGPT dynamic callback
    const rBadDcr = await call(
      new Request("https://twitter-mcp.example.com/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://evil.example.com/cb"] }),
      }),
    );
    expect(rBadDcr.status).toBe(400);

    const rGoodDcr = await call(
      new Request("https://twitter-mcp.example.com/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT",
          redirect_uris: ["https://chatgpt.com/connector/oauth/cb_abc123"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    expect(rGoodDcr.status).toBe(201);
    const dcrClientId = ((await rGoodDcr.json()) as { client_id: string }).client_id;

    // 6. Error redirect includes RFC 9207 iss + state
    const rErr = await call(
      new Request(
        `https://twitter-mcp.example.com/oauth/authorize?client_id=tw-pre-client&redirect_uri=${encodeURIComponent(
          "https://chatgpt.com/connector_platform_oauth_redirect",
        )}&response_type=token&state=st-err-1`,
      ),
    );
    expect(rErr.status).toBe(303);
    const errUrl = new URL(rErr.headers.get("location")!);
    expect(errUrl.searchParams.get("error")).toBe("unsupported_response_type");
    expect(errUrl.searchParams.get("iss")).toBe("https://twitter-mcp.example.com");
    expect(errUrl.searchParams.get("state")).toBe("st-err-1");

    // 7. Consent HTML has strict headers and no wildcard CORS
    const verifier = "z".repeat(64);
    const challenge = await pkceS256(verifier);
    const authUrl = new URL("https://twitter-mcp.example.com/oauth/authorize");
    authUrl.searchParams.set("client_id", dcrClientId);
    authUrl.searchParams.set("redirect_uri", "https://chatgpt.com/connector/oauth/cb_abc123");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", "https://twitter-mcp.example.com/mcp");
    authUrl.searchParams.set("scope", "twitter:read");
    authUrl.searchParams.set("state", "st-ok-1");

    const rGet = await call(new Request(authUrl.toString()));
    expect(rGet.status).toBe(200);
    expect(rGet.headers.get("cache-control")).toContain("no-store");
    expect(rGet.headers.get("content-security-policy")).toContain("https://chatgpt.com");
    expect(rGet.headers.get("access-control-allow-origin")).toBeNull();
    const setCookie = rGet.headers.get("set-cookie")!;
    expect(setCookie).toContain("__Host-tw_oauth_csrf=");
    const cookiePair = setCookie.split(";")[0]!;
    const html = await rGet.text();
    const txMatch = html.match(/name="tx" value="([^"]+)"/);
    expect(txMatch).not.toBeNull();
    const txId = txMatch![1]!;

    // OPTIONS /oauth/authorize must not emit wildcard CORS
    const rOpt = await call(new Request("https://twitter-mcp.example.com/oauth/authorize", { method: "OPTIONS" }));
    expect(rOpt.headers.get("access-control-allow-origin")).toBeNull();

    // Approve consent
    const rPost = await call(
      new Request("https://twitter-mcp.example.com/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: cookiePair,
        },
        body: new URLSearchParams({
          tx: txId,
          passphrase: "owner-twitter-pass",
          action: "approve",
        }).toString(),
      }),
    );
    expect(rPost.status).toBe(303);
    const okLoc = new URL(rPost.headers.get("location")!);
    expect(okLoc.searchParams.get("iss")).toBe("https://twitter-mcp.example.com");
    expect(okLoc.searchParams.get("state")).toBe("st-ok-1");
    const code = okLoc.searchParams.get("code")!;
    expect(code.length).toBeGreaterThan(20);

    // Exchange code -> tokens
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: dcrClientId,
      redirect_uri: "https://chatgpt.com/connector/oauth/cb_abc123",
      code_verifier: verifier,
      resource: "https://twitter-mcp.example.com/mcp",
    }).toString();

    const rTok = await call(
      new Request("https://twitter-mcp.example.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenBody,
      }),
    );
    expect(rTok.status).toBe(200);
    const tok = (await rTok.json()) as { access_token: string; refresh_token: string };
    expect(tok.access_token).toMatch(/^tw_at_/);
    expect(tok.refresh_token).toMatch(/^tw_rt_/);

    // Single-use replay rejection
    const rReplay = await call(
      new Request("https://twitter-mcp.example.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenBody,
      }),
    );
    expect(rReplay.status).toBe(400);

    // Call /mcp with OAuth access token
    const rMcp = await call(
      new Request("https://twitter-mcp.example.com/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
    );
    expect(rMcp.status).toBe(200);

    // 8. Refresh rotation + reuse detection revokes whole token family
    const rRef = await call(
      new Request("https://twitter-mcp.example.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tok.refresh_token,
          client_id: dcrClientId,
        }).toString(),
      }),
    );
    expect(rRef.status).toBe(200);
    const refJson = (await rRef.json()) as { access_token: string; refresh_token: string };
    expect(refJson.access_token).not.toBe(tok.access_token);

    // Reuse old refresh token -> family revoked
    const rReuse = await call(
      new Request("https://twitter-mcp.example.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tok.refresh_token,
          client_id: dcrClientId,
        }).toString(),
      }),
    );
    expect(rReuse.status).toBe(400);

    // New access token in revoked family must now return 401
    const rRevoked = await call(
      new Request("https://twitter-mcp.example.com/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${refJson.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      }),
    );
    expect(rRevoked.status).toBe(401);
  });
});
