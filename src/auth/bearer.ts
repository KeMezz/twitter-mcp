async function sha256Bytes(value: string): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new Uint8Array(buf);
}

/**
 * Constant-time token comparison (hashes both inputs first so differing lengths
 * also compare in fixed 32-byte time).
 */
export async function constantTimeEquals(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i += 1) {
    diff |= (ha[i] ?? 0) ^ (hb[i] ?? 0);
  }
  return diff === 0;
}

export function extractRequestToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) {
      return match[1].trim();
    }
    // Support raw Authorization header (no prefix) if configured that way
    if (!auth.includes(" ")) {
      return auth.trim();
    }
  }

  const apiKeyHeader = request.headers.get("x-api-key");
  if (apiKeyHeader?.trim()) {
    return apiKeyHeader.trim();
  }

  return null;
}

export async function isAuthorizedRequest(
  request: Request,
  expectedToken: string | undefined,
): Promise<boolean> {
  if (!expectedToken || !expectedToken.trim()) {
    return false;
  }
  const provided = extractRequestToken(request);
  if (!provided) {
    return false;
  }
  return constantTimeEquals(provided, expectedToken.trim());
}
