export interface SqlDriver {
  exec(sql: string, ...params: unknown[]): void;
  one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
}

export interface OAuthConfig {
  issuer: string;
  resource: string;
  readScope: string;
  passphraseHash: string;
  preClientId?: string;
  preClientSecretHash?: string;
  allowedRedirectUris: string[];
}

export interface OAuthEnv {
  OAUTH_ISSUER?: string;
  OAUTH_RESOURCE?: string;
  OAUTH_SCOPE?: string;
  OAUTH_PASSPHRASE_HASH?: string;
  OAUTH_PRE_CLIENT_ID?: string;
  OAUTH_PRE_CLIENT_SECRET_HASH?: string;
  OAUTH_ALLOWED_REDIRECT_URIS?: string;
}

export interface TokenCheckResult {
  valid: boolean;
  insufficientScope: boolean;
  clientId?: string;
  scope?: string;
}

export interface ValidatedAuthorizeRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  state: string;
}

export class OAuthError extends Error {
  readonly error: string;
  readonly description: string;
  readonly status: number;

  constructor(error: string, description: string, status = 400) {
    super(`${error}: ${description}`);
    this.error = error;
    this.description = description;
    this.status = status;
  }
}

export class RedirectOAuthError extends OAuthError {
  readonly redirectUri: string;
  readonly state: string;

  constructor(redirectUri: string, error: string, description: string, state: string) {
    super(error, description, 303);
    this.redirectUri = redirectUri;
    this.state = state;
  }
}

export const DEFAULT_ALLOWED_REDIRECT_URIS = [
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://claude.ai/api/mcp/auth_callback",
];

const CHATGPT_DYNAMIC_CALLBACK_RE = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9._-]{1,128}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

const CONSENT_TTL_SEC = 600;
const AUTH_CODE_TTL_SEC = 60;
const ACCESS_TOKEN_TTL_SEC = 900; // 15 minutes
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 3600; // 30 days
const LOGIN_FAIL_WINDOW_SEC = 900; // 15 minutes
const LOGIN_FAIL_LIMIT = 5;

const encoder = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i]! ^ bBytes[i]!;
  }
  return diff === 0;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return bytesToBase64Url(new Uint8Array(digest));
}

export function randomToken(prefix: string, byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return `${prefix}${bytesToBase64Url(bytes)}`;
}

export async function hashPassphrase(passphrase: string, iterations = 100_000): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

export async function verifyPassphrase(passphrase: string, storedHash: string): Promise<boolean> {
  if (!passphrase || !storedHash) {
    return false;
  }
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") {
    return false;
  }
  const iterations = Number.parseInt(parts[1]!, 10);
  if (!Number.isFinite(iterations) || iterations < 10_000 || iterations > 500_000) {
    return false;
  }
  const salt = hexToBytes(parts[2]!);
  const expectedHex = parts[3]!.toLowerCase();
  if (!salt || salt.length < 8 || !/^[0-9a-f]{64}$/.test(expectedHex)) {
    return false;
  }
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  const derivedHex = bytesToHex(new Uint8Array(bits));
  return constantTimeEqual(derivedHex, expectedHex);
}

export function normalizeResource(uri: string): string {
  const trimmed = uri.trim();
  const parsed = new URL(trimmed);
  if (parsed.hash) {
    throw new OAuthError("invalid_target", "Resource indicator must not contain a fragment.");
  }
  return trimmed.replace(/\/+$/, "");
}

export function buildOAuthConfig(env: OAuthEnv): OAuthConfig | null {
  const issuer = (env.OAUTH_ISSUER ?? "").trim().replace(/\/+$/, "");
  const passphraseHash = (env.OAUTH_PASSPHRASE_HASH ?? "").trim();
  if (!issuer || !passphraseHash) {
    return null;
  }
  const resource = (env.OAUTH_RESOURCE ?? `${issuer}/mcp`).trim().replace(/\/+$/, "");
  const readScope = (env.OAUTH_SCOPE ?? "twitter:read").trim() || "twitter:read";
  const extraRedirects = (env.OAUTH_ALLOWED_REDIRECT_URIS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedRedirectUris = Array.from(new Set([...DEFAULT_ALLOWED_REDIRECT_URIS, ...extraRedirects]));

  return {
    issuer,
    resource,
    readScope,
    passphraseHash,
    preClientId: (env.OAUTH_PRE_CLIENT_ID ?? "").trim() || undefined,
    preClientSecretHash: (env.OAUTH_PRE_CLIENT_SECRET_HASH ?? "").trim().toLowerCase() || undefined,
    allowedRedirectUris,
  };
}

export function isAllowedRedirectUri(uri: string, allowlist: string[]): boolean {
  const trimmed = uri.trim();
  if (!trimmed || trimmed.includes("#")) {
    return false;
  }
  if (allowlist.includes(trimmed)) {
    return true;
  }
  return CHATGPT_DYNAMIC_CALLBACK_RE.test(trimmed);
}

export function buildRedirectUrl(
  issuer: string,
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") {
      url.searchParams.set(k, v);
    }
  }
  // RFC 9207: include issuer identifier on both success and error responses
  url.searchParams.set("iss", issuer);
  return url.toString();
}

export class OAuthCore {
  readonly sql: SqlDriver;
  readonly config: OAuthConfig;

  constructor(sql: SqlDriver, config: OAuthConfig) {
    this.sql = sql;
    this.config = config;
    this.initSchema();
    this.seedPreRegisteredClient();
  }

  private now(): number {
    return Math.floor(Date.now() / 1000);
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT,
        client_name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_consents (
        tx_id TEXT PRIMARY KEY,
        csrf_hash TEXT NOT NULL,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        state TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS oauth_access_tokens (
        token_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS oauth_login_fails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_at_family ON oauth_access_tokens(family_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_rt_family ON oauth_refresh_tokens(family_id);
    `);
  }

  private seedPreRegisteredClient(): void {
    if (!this.config.preClientId) {
      return;
    }
    const authMethod = this.config.preClientSecretHash ? "client_secret_basic" : "none";
    this.sql.exec(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET
         client_secret_hash = excluded.client_secret_hash,
         redirect_uris = excluded.redirect_uris,
         token_endpoint_auth_method = excluded.token_endpoint_auth_method`,
      this.config.preClientId,
      this.config.preClientSecretHash ?? null,
      "Pre-registered MCP Client",
      JSON.stringify(this.config.allowedRedirectUris),
      authMethod,
      this.now(),
    );
  }

  private cleanupExpired(now: number): void {
    this.sql.exec("DELETE FROM oauth_consents WHERE expires_at < ?", now - 60);
    this.sql.exec("DELETE FROM oauth_codes WHERE expires_at < ?", now - 300);
    this.sql.exec("DELETE FROM oauth_access_tokens WHERE expires_at < ?", now - 3600);
    this.sql.exec("DELETE FROM oauth_login_fails WHERE ts < ?", now - LOGIN_FAIL_WINDOW_SEC);
  }

  private getClient(clientId: string): {
    client_id: string;
    client_secret_hash: string | null;
    client_name: string;
    redirect_uris: string[];
    token_endpoint_auth_method: string;
  } | null {
    const row = this.sql.one<{
      client_id: string;
      client_secret_hash: string | null;
      client_name: string;
      redirect_uris: string;
      token_endpoint_auth_method: string;
    }>(
      "SELECT client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method FROM oauth_clients WHERE client_id = ?",
      clientId,
    );
    if (!row) {
      return null;
    }
    return {
      ...row,
      redirect_uris: JSON.parse(row.redirect_uris) as string[],
    };
  }

  private isRedirectAllowedForClient(client: { client_id: string; redirect_uris: string[] }, redirectUri: string): boolean {
    if (client.redirect_uris.includes(redirectUri)) {
      return true;
    }
    if (client.client_id === this.config.preClientId && isAllowedRedirectUri(redirectUri, this.config.allowedRedirectUris)) {
      return true;
    }
    return false;
  }

  async registerClient(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawUris = payload.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 5) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a non-empty array (max 5).");
    }
    const redirectUris: string[] = [];
    for (const item of rawUris) {
      if (typeof item !== "string" || !isAllowedRedirectUri(item, this.config.allowedRedirectUris)) {
        throw new OAuthError("invalid_redirect_uri", "Redirect URI is not in the server allowlist.");
      }
      redirectUris.push(item.trim());
    }

    const rawMethod = typeof payload.token_endpoint_auth_method === "string"
      ? payload.token_endpoint_auth_method
      : "none";
    if (!["none", "client_secret_basic", "client_secret_post"].includes(rawMethod)) {
      throw new OAuthError("invalid_client_metadata", "Unsupported token_endpoint_auth_method.");
    }

    const clientName = typeof payload.client_name === "string" && payload.client_name.trim()
      ? payload.client_name.trim().slice(0, 80)
      : "MCP Client";

    const clientId = randomToken("dcr_", 16);
    const now = this.now();
    let clientSecret: string | undefined;
    let clientSecretHash: string | null = null;
    if (rawMethod !== "none") {
      clientSecret = randomToken("dcs_", 32);
      clientSecretHash = await sha256Hex(clientSecret);
    }

    this.sql.exec(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      clientId,
      clientSecretHash,
      clientName,
      JSON.stringify(redirectUris),
      rawMethod,
      now,
    );

    const response: Record<string, unknown> = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: rawMethod,
      client_id_issued_at: now,
    };
    if (clientSecret) {
      response.client_secret = clientSecret;
      response.client_secret_expires_at = 0;
    }
    return response;
  }

  validateAuthorizeRequest(params: Record<string, string>): ValidatedAuthorizeRequest {
    const clientId = (params.client_id ?? "").trim();
    const redirectUri = (params.redirect_uri ?? "").trim();
    const state = params.state ?? "";

    const client = this.getClient(clientId);
    if (!client) {
      throw new OAuthError("invalid_request", "Unknown client_id.");
    }
    if (!redirectUri || !this.isRedirectAllowedForClient(client, redirectUri)) {
      throw new OAuthError("invalid_request", "Invalid or unauthorized redirect_uri.");
    }

    if ((params.response_type ?? "").trim() !== "code") {
      throw new RedirectOAuthError(redirectUri, "unsupported_response_type", "Only response_type=code is supported.", state);
    }

    const codeChallenge = (params.code_challenge ?? "").trim();
    const codeChallengeMethod = (params.code_challenge_method ?? "").trim();
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      throw new RedirectOAuthError(redirectUri, "invalid_request", "PKCE with code_challenge_method=S256 is required.", state);
    }

    let resource = this.config.resource;
    const rawResource = (params.resource ?? "").trim();
    if (rawResource) {
      let normalized: string;
      try {
        normalized = normalizeResource(rawResource);
      } catch {
        throw new RedirectOAuthError(redirectUri, "invalid_target", "Malformed resource parameter.", state);
      }
      if (normalized !== this.config.resource) {
        throw new RedirectOAuthError(redirectUri, "invalid_target", "Resource does not match this MCP server.", state);
      }
      resource = normalized;
    }

    const rawScope = (params.scope ?? "").trim();
    const allowedScopes = new Set([this.config.readScope, "offline_access"]);
    let requestedScopes = rawScope ? rawScope.split(/\s+/).filter(Boolean) : [this.config.readScope, "offline_access"];
    for (const s of requestedScopes) {
      if (!allowedScopes.has(s)) {
        throw new RedirectOAuthError(redirectUri, "invalid_scope", `Unsupported scope: ${s}`, state);
      }
    }
    if (!requestedScopes.includes(this.config.readScope)) {
      requestedScopes = [this.config.readScope, ...requestedScopes];
    }

    return {
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri,
      codeChallenge,
      resource,
      scope: requestedScopes.join(" "),
      state,
    };
  }

  async createConsent(req: ValidatedAuthorizeRequest): Promise<{ txId: string; csrfToken: string }> {
    const now = this.now();
    this.cleanupExpired(now);
    const txId = randomToken("tx_", 24);
    const csrfToken = randomToken("csrf_", 24);
    const csrfHash = await sha256Hex(csrfToken);
    this.sql.exec(
      `INSERT INTO oauth_consents (
         tx_id, csrf_hash, client_id, redirect_uri, code_challenge, resource, scope, state, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      txId,
      csrfHash,
      req.clientId,
      req.redirectUri,
      req.codeChallenge,
      req.resource,
      req.scope,
      req.state,
      now + CONSENT_TTL_SEC,
    );
    return { txId, csrfToken };
  }

  async consumeConsent(txId: string, csrfToken: string | null): Promise<ValidatedAuthorizeRequest | null> {
    if (!txId || !csrfToken) {
      return null;
    }
    const now = this.now();
    const row = this.sql.one<{
      tx_id: string;
      csrf_hash: string;
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      resource: string;
      scope: string;
      state: string;
      expires_at: number;
    }>("DELETE FROM oauth_consents WHERE tx_id = ? RETURNING *", txId);
    if (!row || row.expires_at < now) {
      return null;
    }
    const providedHash = await sha256Hex(csrfToken);
    if (!constantTimeEqual(providedHash, row.csrf_hash)) {
      return null;
    }
    const client = this.getClient(row.client_id);
    return {
      clientId: row.client_id,
      clientName: client?.client_name ?? row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      resource: row.resource,
      scope: row.scope,
      state: row.state,
    };
  }

  isLoginThrottled(): boolean {
    const cutoff = this.now() - LOGIN_FAIL_WINDOW_SEC;
    const row = this.sql.one<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM oauth_login_fails WHERE ts >= ?", cutoff);
    return (row?.cnt ?? 0) >= LOGIN_FAIL_LIMIT;
  }

  recordLoginFailure(): void {
    const now = this.now();
    this.sql.exec("DELETE FROM oauth_login_fails WHERE ts < ?", now - LOGIN_FAIL_WINDOW_SEC);
    this.sql.exec("INSERT INTO oauth_login_fails (ts) VALUES (?)", now);
  }

  async issueAuthCode(consent: ValidatedAuthorizeRequest): Promise<string> {
    const now = this.now();
    const code = randomToken("twc_", 32);
    const codeHash = await sha256Hex(code);
    this.sql.exec(
      `INSERT INTO oauth_codes (
         code_hash, client_id, redirect_uri, code_challenge, resource, scope, expires_at, used
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      codeHash,
      consent.clientId,
      consent.redirectUri,
      consent.codeChallenge,
      consent.resource,
      consent.scope,
      now + AUTH_CODE_TTL_SEC,
    );
    return code;
  }

  private async authenticateClient(clientId: string, clientSecret?: string | null): Promise<void> {
    const client = this.getClient(clientId);
    if (!client) {
      throw new OAuthError("invalid_client", "Unknown client_id.", 401);
    }
    if (client.client_secret_hash) {
      if (!clientSecret) {
        throw new OAuthError("invalid_client", "Client authentication required.", 401);
      }
      const providedHash = await sha256Hex(clientSecret);
      if (!constantTimeEqual(providedHash, client.client_secret_hash)) {
        throw new OAuthError("invalid_client", "Invalid client credentials.", 401);
      }
    }
  }

  private async issueTokenPair(args: {
    familyId: string;
    clientId: string;
    resource: string;
    scope: string;
    includeRefresh: boolean;
  }): Promise<Record<string, unknown>> {
    const now = this.now();
    const accessToken = randomToken("tw_at_", 32);
    const accessHash = await sha256Hex(accessToken);
    this.sql.exec(
      `INSERT INTO oauth_access_tokens (token_hash, family_id, client_id, resource, scope, expires_at, revoked)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      accessHash,
      args.familyId,
      args.clientId,
      args.resource,
      args.scope,
      now + ACCESS_TOKEN_TTL_SEC,
    );

    const resp: Record<string, unknown> = {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      scope: args.scope,
    };

    if (args.includeRefresh) {
      const refreshToken = randomToken("tw_rt_", 32);
      const refreshHash = await sha256Hex(refreshToken);
      this.sql.exec(
        `INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, resource, scope, expires_at, used_at, revoked)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 0)`,
        refreshHash,
        args.familyId,
        args.clientId,
        args.resource,
        args.scope,
        now + REFRESH_TOKEN_TTL_SEC,
      );
      resp.refresh_token = refreshToken;
    }

    return resp;
  }

  async exchangeAuthorizationCode(args: {
    code: string;
    clientId: string;
    clientSecret?: string | null;
    redirectUri: string;
    codeVerifier: string;
    resource?: string | null;
  }): Promise<Record<string, unknown>> {
    if (!args.code || !args.clientId || !args.redirectUri || !args.codeVerifier) {
      throw new OAuthError("invalid_request", "Missing required token parameters.");
    }
    if (!PKCE_VERIFIER_RE.test(args.codeVerifier)) {
      throw new OAuthError("invalid_grant", "Malformed PKCE code_verifier.");
    }

    await this.authenticateClient(args.clientId, args.clientSecret);
    const codeHash = await sha256Hex(args.code);
    const computedChallenge = await pkceS256(args.codeVerifier);
    const now = this.now();

    // Atomic single-use redemption: UPDATE ... WHERE used = 0 RETURNING *
    const row = this.sql.one<{
      code_hash: string;
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      resource: string;
      scope: string;
      expires_at: number;
    }>(
      "UPDATE oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0 RETURNING code_hash, client_id, redirect_uri, code_challenge, resource, scope, expires_at",
      codeHash,
    );
    if (!row || row.expires_at < now) {
      throw new OAuthError("invalid_grant", "Authorization code is invalid, expired, or already used.");
    }
    if (row.client_id !== args.clientId || row.redirect_uri !== args.redirectUri) {
      throw new OAuthError("invalid_grant", "Authorization code client or redirect_uri mismatch.");
    }
    if (!constantTimeEqual(computedChallenge, row.code_challenge)) {
      throw new OAuthError("invalid_grant", "PKCE verification failed.");
    }
    if (args.resource && args.resource.trim()) {
      let normalized: string;
      try {
        normalized = normalizeResource(args.resource);
      } catch {
        throw new OAuthError("invalid_target", "Malformed resource parameter.");
      }
      if (normalized !== row.resource) {
        throw new OAuthError("invalid_target", "Resource mismatch.");
      }
    }

    const familyId = randomToken("fam_", 16);
    // Always issue a rotating refresh token on authorization_code grant so clients
    // that request only the protected-resource scope (without offline_access) stay connected.
    return this.issueTokenPair({
      familyId,
      clientId: row.client_id,
      resource: row.resource,
      scope: row.scope,
      includeRefresh: true,
    });
  }

  async exchangeRefreshToken(args: {
    refreshToken: string;
    clientId: string;
    clientSecret?: string | null;
    resource?: string | null;
  }): Promise<Record<string, unknown>> {
    if (!args.refreshToken || !args.clientId) {
      throw new OAuthError("invalid_request", "Missing refresh_token or client_id.");
    }
    await this.authenticateClient(args.clientId, args.clientSecret);
    const tokenHash = await sha256Hex(args.refreshToken);
    const now = this.now();

    const existing = this.sql.one<{
      token_hash: string;
      family_id: string;
      client_id: string;
      resource: string;
      scope: string;
      expires_at: number;
      used_at: number | null;
      revoked: number;
    }>("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?", tokenHash);

    if (!existing) {
      throw new OAuthError("invalid_grant", "Invalid refresh token.");
    }

    // Reuse detection: revoke entire token family immediately
    if (existing.used_at !== null || existing.revoked !== 0) {
      this.sql.exec("UPDATE oauth_refresh_tokens SET revoked = 1 WHERE family_id = ?", existing.family_id);
      this.sql.exec("UPDATE oauth_access_tokens SET revoked = 1 WHERE family_id = ?", existing.family_id);
      throw new OAuthError("invalid_grant", "Refresh token reuse detected; token family revoked.");
    }

    if (existing.expires_at < now || existing.client_id !== args.clientId) {
      throw new OAuthError("invalid_grant", "Refresh token expired or client mismatch.");
    }
    if (args.resource && args.resource.trim()) {
      let normalized: string;
      try {
        normalized = normalizeResource(args.resource);
      } catch {
        throw new OAuthError("invalid_target", "Malformed resource parameter.");
      }
      if (normalized !== existing.resource) {
        throw new OAuthError("invalid_target", "Resource mismatch.");
      }
    }

    // Atomic mark-used check
    const consumed = this.sql.one<{ token_hash: string }>(
      "UPDATE oauth_refresh_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND revoked = 0 RETURNING token_hash",
      now,
      tokenHash,
    );
    if (!consumed) {
      this.sql.exec("UPDATE oauth_refresh_tokens SET revoked = 1 WHERE family_id = ?", existing.family_id);
      this.sql.exec("UPDATE oauth_access_tokens SET revoked = 1 WHERE family_id = ?", existing.family_id);
      throw new OAuthError("invalid_grant", "Refresh token already rotated; token family revoked.");
    }

    return this.issueTokenPair({
      familyId: existing.family_id,
      clientId: existing.client_id,
      resource: existing.resource,
      scope: existing.scope,
      includeRefresh: true,
    });
  }

  async verifyAccessToken(token: string): Promise<TokenCheckResult> {
    if (!token) {
      return { valid: false, insufficientScope: false };
    }
    const tokenHash = await sha256Hex(token);
    const now = this.now();
    const row = this.sql.one<{
      client_id: string;
      resource: string;
      scope: string;
      expires_at: number;
      revoked: number;
    }>(
      "SELECT client_id, resource, scope, expires_at, revoked FROM oauth_access_tokens WHERE token_hash = ?",
      tokenHash,
    );
    if (!row || row.revoked !== 0 || row.expires_at < now || row.resource !== this.config.resource) {
      return { valid: false, insufficientScope: false };
    }
    const scopes = row.scope.split(/\s+/);
    if (!scopes.includes(this.config.readScope)) {
      return { valid: false, insufficientScope: true, clientId: row.client_id, scope: row.scope };
    }
    return { valid: true, insufficientScope: false, clientId: row.client_id, scope: row.scope };
  }
}

class CloudflareSqlDriver implements SqlDriver {
  private readonly storage: SqlStorage;

  constructor(storage: SqlStorage) {
    this.storage = storage;
  }

  exec(sql: string, ...params: unknown[]): void {
    this.storage.exec(sql, ...params);
  }

  one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | null {
    const rows = this.storage.exec(sql, ...params).toArray();
    return (rows[0] as T | undefined) ?? null;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.storage.exec(sql, ...params).toArray() as T[];
  }
}

export class OAuthStore {
  private readonly core: OAuthCore | null;

  constructor(state: DurableObjectState, env: OAuthEnv) {
    const config = buildOAuthConfig(env);
    this.core = config ? new OAuthCore(new CloudflareSqlDriver(state.storage.sql), config) : null;
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.core) {
      return Response.json(
        { ok: false, error: "server_error", description: "OAuth is not configured.", status: 500 },
        { status: 500 },
      );
    }

    try {
      const body = (await request.json()) as { op: string; args?: Record<string, unknown> };
      const result = await dispatchOAuthOp(this.core, body.op, body.args ?? {});
      return Response.json({ ok: true, result });
    } catch (err) {
      if (err instanceof RedirectOAuthError) {
        return Response.json({
          ok: false,
          redirect: true,
          redirectUri: err.redirectUri,
          error: err.error,
          description: err.description,
          state: err.state,
          status: 303,
        });
      }
      if (err instanceof OAuthError) {
        return Response.json({
          ok: false,
          error: err.error,
          description: err.description,
          status: err.status,
        });
      }
      return Response.json(
        { ok: false, error: "server_error", description: "Internal OAuth error.", status: 500 },
        { status: 500 },
      );
    }
  }
}

export async function dispatchOAuthOp(
  core: OAuthCore,
  op: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (op) {
    case "registerClient":
      return core.registerClient(args);
    case "validateAuthorizeRequest":
      return core.validateAuthorizeRequest(args as Record<string, string>);
    case "createConsent":
      return core.createConsent(args as unknown as ValidatedAuthorizeRequest);
    case "consumeConsent":
      return core.consumeConsent(String(args.txId ?? ""), (args.csrfToken as string | null) ?? null);
    case "isLoginThrottled":
      return core.isLoginThrottled();
    case "recordLoginFailure":
      core.recordLoginFailure();
      return true;
    case "issueAuthCode":
      return core.issueAuthCode(args as unknown as ValidatedAuthorizeRequest);
    case "exchangeAuthorizationCode":
      return core.exchangeAuthorizationCode(args as Parameters<OAuthCore["exchangeAuthorizationCode"]>[0]);
    case "exchangeRefreshToken":
      return core.exchangeRefreshToken(args as Parameters<OAuthCore["exchangeRefreshToken"]>[0]);
    case "verifyAccessToken":
      return core.verifyAccessToken(String(args.token ?? ""));
    default:
      throw new OAuthError("server_error", `Unknown OAuth op: ${op}`, 500);
  }
}
