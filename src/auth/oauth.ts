import {
  OAuthError,
  RedirectOAuthError,
  buildRedirectUrl,
  verifyPassphrase,
  type OAuthConfig,
  type TokenCheckResult,
  type ValidatedAuthorizeRequest,
} from "./oauth-store.js";

export interface OAuthRpcClient {
  call<T>(op: string, args?: Record<string, unknown>): Promise<T>;
}

const NO_STORE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
};

const CONSENT_SECURITY_HEADERS: Record<string, string> = {
  ...NO_STORE_HEADERS,
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com https://claude.ai; frame-ancestors 'none'",
};

const DISCOVERY_CORS_HEADERS: Record<string, string> = {
  ...NO_STORE_HEADERS,
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const CSRF_COOKIE_HTTPS = "__Host-tw_oauth_csrf";
const CSRF_COOKIE_LOCAL = "tw_oauth_csrf";

export function createDurableObjectOAuthClient(namespace: DurableObjectNamespace): OAuthRpcClient {
  const id = namespace.idFromName("oauth-v1");
  const stub = namespace.get(id);

  return {
    async call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
      const resp = await stub.fetch("https://oauth-store/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op, args }),
      });
      const data = (await resp.json()) as {
        ok: boolean;
        result?: T;
        redirect?: boolean;
        redirectUri?: string;
        error?: string;
        description?: string;
        state?: string;
        status?: number;
      };
      if (!data.ok) {
        if (data.redirect && data.redirectUri) {
          throw new RedirectOAuthError(
            data.redirectUri,
            data.error ?? "server_error",
            data.description ?? "Authorization error.",
            data.state ?? "",
          );
        }
        throw new OAuthError(
          data.error ?? "server_error",
          data.description ?? "OAuth store error.",
          data.status ?? 400,
        );
      }
      return data.result as T;
    },
  };
}

export function buildWwwAuthenticateHeader(config: OAuthConfig | null, error?: string): string {
  const parts = ['realm="twitter-mcp"'];
  if (config) {
    parts.push(`resource_metadata="${config.issuer}/.well-known/oauth-protected-resource/mcp"`);
  }
  if (error) {
    parts.push(`error="${error}"`);
    if (config && error === "insufficient_scope") {
      parts.push(`scope="${config.readScope}"`);
    }
  }
  return `Bearer ${parts.join(", ")}`;
}

export function protectedResourceMetadata(config: OAuthConfig): Record<string, unknown> {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
    // Keep offline_access out of protected-resource metadata; advertise it only on AS metadata.
    scopes_supported: [config.readScope],
  };
}

export function authorizationServerMetadata(config: OAuthConfig): Record<string, unknown> {
  return {
    issuer: config.issuer,
    authorization_endpoint: `${config.issuer}/oauth/authorize`,
    token_endpoint: `${config.issuer}/oauth/token`,
    registration_endpoint: `${config.issuer}/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    scopes_supported: [config.readScope, "offline_access"],
    authorization_response_iss_parameter_supported: true,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderConsentHtml(args: {
  txId: string;
  clientName: string;
  scope: string;
  resource: string;
  errorMessage?: string;
}): string {
  const errorBlock = args.errorMessage
    ? `<p class="err">${escapeHtml(args.errorMessage)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Authorize Twitter MCP</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 16px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; max-width: 420px; width: 100%; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 12px; font-size: 20px; }
  dl { background: #0f172a; border-radius: 8px; padding: 12px; margin: 14px 0; font-size: 13px; }
  dt { color: #94a3b8; font-weight: 600; margin-top: 6px; }
  dt:first-child { margin-top: 0; }
  dd { margin: 2px 0 0; word-break: break-all; }
  label { display: block; font-size: 13px; margin: 14px 0 6px; color: #cbd5e1; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
  .actions { display: flex; gap: 10px; margin-top: 16px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
  .approve { background: #2563eb; color: #fff; }
  .deny { background: #334155; color: #e2e8f0; }
  .err { background: #7f1d1d; color: #fecaca; padding: 8px 10px; border-radius: 8px; font-size: 13px; }
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize Twitter MCP</h1>
    <p>An application is requesting read-only access to your Twitter MCP server.</p>
    <dl>
      <dt>Client</dt><dd>${escapeHtml(args.clientName)}</dd>
      <dt>Resource</dt><dd>${escapeHtml(args.resource)}</dd>
      <dt>Scopes</dt><dd>${escapeHtml(args.scope)}</dd>
    </dl>
    ${errorBlock}
    <form method="post" action="/oauth/authorize" autocomplete="off">
      <input type="hidden" name="tx" value="${escapeHtml(args.txId)}">
      <label for="passphrase">Owner Passphrase</label>
      <input id="passphrase" name="passphrase" type="password" required autofocus>
      <div class="actions">
        <button class="approve" type="submit" name="action" value="approve">Approve</button>
        <button class="deny" type="submit" name="action" value="deny" formnovalidate>Deny</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function parseBasicClientAuth(authHeader: string | null): { clientId?: string; clientSecret?: string } {
  if (!authHeader || !authHeader.toLowerCase().startsWith("basic ")) {
    return {};
  }
  try {
    const decoded = atob(authHeader.slice(6).trim());
    const idx = decoded.indexOf(":");
    if (idx === -1) {
      return {};
    }
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return {};
  }
}

async function parseFormParams(request: Request): Promise<Record<string, string>> {
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  const text = await request.text();
  if (text.length > 65_536) {
    throw new OAuthError("invalid_request", "Request body too large.", 413);
  }
  if (ct.includes("application/json")) {
    const parsed = JSON.parse(text || "{}") as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  }
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export async function handleOAuthRoute(
  request: Request,
  config: OAuthConfig,
  rpc: OAuthRpcClient,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const isHttps = url.protocol === "https:" && config.issuer.startsWith("https://");
  const cookieName = isHttps ? CSRF_COOKIE_HTTPS : CSRF_COOKIE_LOCAL;

  // RFC 9728 Protected Resource Metadata
  if (
    method === "GET" &&
    (path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp")
  ) {
    return Response.json(protectedResourceMetadata(config), {
      status: 200,
      headers: DISCOVERY_CORS_HEADERS,
    });
  }

  // RFC 8414 Authorization Server Metadata
  if (method === "GET" && path === "/.well-known/oauth-authorization-server") {
    return Response.json(authorizationServerMetadata(config), {
      status: 200,
      headers: DISCOVERY_CORS_HEADERS,
    });
  }

  // RFC 7591 Dynamic Client Registration (strictly allowlisted redirect URIs)
  if (path === "/oauth/register") {
    if (method !== "POST") {
      return Response.json(
        { error: "method_not_allowed" },
        { status: 405, headers: NO_STORE_HEADERS },
      );
    }
    try {
      const text = await request.text();
      if (text.length > 65_536) {
        throw new OAuthError("invalid_request", "Request body too large.", 413);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text || "{}");
      } catch {
        throw new OAuthError("invalid_client_metadata", "Invalid JSON.");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new OAuthError("invalid_client_metadata", "JSON object expected.");
      }
      const reg = await rpc.call<Record<string, unknown>>(
        "registerClient",
        payload as Record<string, unknown>,
      );
      return Response.json(reg, { status: 201, headers: NO_STORE_HEADERS });
    } catch (err) {
      if (err instanceof OAuthError) {
        return Response.json(
          { error: err.error, error_description: err.description },
          { status: err.status, headers: NO_STORE_HEADERS },
        );
      }
      return Response.json(
        { error: "server_error", error_description: "Registration failed." },
        { status: 500, headers: NO_STORE_HEADERS },
      );
    }
  }

  // OAuth 2.1 Authorization Endpoint (no wildcard CORS)
  if (path === "/oauth/authorize") {
    if (method === "GET") {
      const params: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) {
        params[k] = v;
      }
      try {
        const validated = await rpc.call<ValidatedAuthorizeRequest>("validateAuthorizeRequest", params);
        const { txId, csrfToken } = await rpc.call<{ txId: string; csrfToken: string }>(
          "createConsent",
          validated as unknown as Record<string, unknown>,
        );
        const cookieFlags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=600${isHttps ? "; Secure" : ""}`;
        const html = renderConsentHtml({
          txId,
          clientName: validated.clientName,
          scope: validated.scope,
          resource: validated.resource,
        });
        return new Response(html, {
          status: 200,
          headers: {
            ...CONSENT_SECURITY_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": `${cookieName}=${csrfToken}; ${cookieFlags}`,
          },
        });
      } catch (err) {
        if (err instanceof RedirectOAuthError) {
          const location = buildRedirectUrl(config.issuer, err.redirectUri, {
            error: err.error,
            error_description: err.description,
            state: err.state,
          });
          return new Response(null, {
            status: 303,
            headers: { ...NO_STORE_HEADERS, Location: location },
          });
        }
        if (err instanceof OAuthError) {
          return new Response(`OAuth error (${err.error}): ${err.description}`, {
            status: err.status,
            headers: { ...CONSENT_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
          });
        }
        return new Response("Internal OAuth error.", {
          status: 500,
          headers: { ...CONSENT_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    }

    if (method === "POST") {
      let form: Record<string, string>;
      try {
        form = await parseFormParams(request);
      } catch (err) {
        if (err instanceof OAuthError) {
          return new Response(`OAuth error (${err.error}): ${err.description}`, {
            status: err.status,
            headers: { ...CONSENT_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
          });
        }
        return new Response("Invalid form payload.", {
          status: 400,
          headers: { ...CONSENT_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const txId = (form.tx ?? "").trim();
      const action = (form.action ?? "").trim();
      const passphrase = form.passphrase ?? "";
      const cookieHdr = request.headers.get("cookie");
      const csrfToken =
        parseCookie(cookieHdr, cookieName) ?? parseCookie(cookieHdr, CSRF_COOKIE_LOCAL);

      const consent = await rpc.call<ValidatedAuthorizeRequest | null>("consumeConsent", {
        txId,
        csrfToken,
      });
      if (!consent) {
        return new Response("Invalid or expired authorization session. Please retry from your client.", {
          status: 400,
          headers: { ...CONSENT_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const clearCookie = `${cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isHttps ? "; Secure" : ""}`;

      if (action !== "approve") {
        const location = buildRedirectUrl(config.issuer, consent.redirectUri, {
          error: "access_denied",
          state: consent.state,
        });
        return new Response(null, {
          status: 303,
          headers: {
            ...NO_STORE_HEADERS,
            "Set-Cookie": clearCookie,
            Location: location,
          },
        });
      }

      const throttled = await rpc.call<boolean>("isLoginThrottled");
      if (throttled) {
        return new Response("Too many failed attempts. Please wait 15 minutes.", {
          status: 429,
          headers: { ...CONSENT_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const okPw = await verifyPassphrase(passphrase, config.passphraseHash);
      if (!okPw) {
        await rpc.call("recordLoginFailure");
        const { txId: newTx, csrfToken: newCsrf } = await rpc.call<{
          txId: string;
          csrfToken: string;
        }>("createConsent", consent as unknown as Record<string, unknown>);
        const cookieFlags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=600${isHttps ? "; Secure" : ""}`;
        const html = renderConsentHtml({
          txId: newTx,
          clientName: consent.clientName,
          scope: consent.scope,
          resource: consent.resource,
          errorMessage: "Incorrect passphrase. Please try again.",
        });
        return new Response(html, {
          status: 401,
          headers: {
            ...CONSENT_SECURITY_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": `${cookieName}=${newCsrf}; ${cookieFlags}`,
          },
        });
      }

      const code = await rpc.call<string>(
        "issueAuthCode",
        consent as unknown as Record<string, unknown>,
      );
      const location = buildRedirectUrl(config.issuer, consent.redirectUri, {
        code,
        state: consent.state,
      });
      return new Response(null, {
        status: 303,
        headers: {
          ...NO_STORE_HEADERS,
          "Set-Cookie": clearCookie,
          Location: location,
        },
      });
    }

    return Response.json(
      { error: "method_not_allowed" },
      { status: 405, headers: NO_STORE_HEADERS },
    );
  }

  // OAuth 2.1 Token Endpoint
  if (path === "/oauth/token") {
    if (method !== "POST") {
      return Response.json(
        { error: "method_not_allowed" },
        { status: 405, headers: NO_STORE_HEADERS },
      );
    }
    try {
      const form = await parseFormParams(request);
      const basic = parseBasicClientAuth(request.headers.get("authorization"));
      const clientId = basic.clientId ?? (form.client_id ?? "").trim();
      const clientSecret = basic.clientId ? basic.clientSecret : (form.client_secret || null);
      const grantType = (form.grant_type ?? "").trim();

      let tokenResponse: Record<string, unknown>;
      if (grantType === "authorization_code") {
        tokenResponse = await rpc.call<Record<string, unknown>>("exchangeAuthorizationCode", {
          code: (form.code ?? "").trim(),
          clientId,
          clientSecret,
          redirectUri: (form.redirect_uri ?? "").trim(),
          codeVerifier: (form.code_verifier ?? "").trim(),
          resource: form.resource ?? null,
        });
      } else if (grantType === "refresh_token") {
        tokenResponse = await rpc.call<Record<string, unknown>>("exchangeRefreshToken", {
          refreshToken: (form.refresh_token ?? "").trim(),
          clientId,
          clientSecret,
          resource: form.resource ?? null,
        });
      } else {
        throw new OAuthError("unsupported_grant_type", "Unsupported grant_type.");
      }

      return Response.json(tokenResponse, { status: 200, headers: NO_STORE_HEADERS });
    } catch (err) {
      if (err instanceof OAuthError) {
        return Response.json(
          { error: err.error, error_description: err.description },
          { status: err.status, headers: NO_STORE_HEADERS },
        );
      }
      return Response.json(
        { error: "server_error", error_description: "Token exchange failed." },
        { status: 500, headers: NO_STORE_HEADERS },
      );
    }
  }

  return null;
}

export async function verifyOAuthBearer(
  request: Request,
  rpc: OAuthRpcClient,
): Promise<TokenCheckResult> {
  const auth = (request.headers.get("authorization") ?? "").trim();
  if (!auth.toLowerCase().startsWith("bearer ")) {
    return { valid: false, insufficientScope: false };
  }
  const token = auth.slice(7).trim();
  if (!token) {
    return { valid: false, insufficientScope: false };
  }
  return rpc.call<TokenCheckResult>("verifyAccessToken", { token });
}
