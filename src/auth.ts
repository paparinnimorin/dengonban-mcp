export interface Agent {
  id: string;
  display_name: string;
}
/** Phase 3 only. TODO: OAuth issuer, PKCE, audience/scope validation. Not implemented. */
export interface FutureOAuthAuthenticator {
  authenticateOAuth(request: Request): Promise<Agent | null>;
}
export async function hashToken(token: string): Promise<string> {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export function constantTimeEqual(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    difference |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return difference === 0;
}
export async function authenticate(
  request: Request,
  db: D1Database,
): Promise<Agent | null> {
  const match = /^Bearer ([^\s]+)$/i.exec(
    request.headers.get("Authorization") ?? "",
  );
  if (!match) return null;
  const hash = await hashToken(match[1]);
  const row = await db
    .prepare(
      "SELECT a.id,a.display_name,t.token_hash FROM tokens t JOIN agents a ON a.id=t.agent_id WHERE t.token_hash=? AND t.revoked_at IS NULL AND a.disabled=0",
    )
    .bind(hash)
    .first<Agent & { token_hash: string }>();
  const equal = constantTimeEqual(hash, row?.token_hash ?? "0".repeat(64));
  return row && equal ? { id: row.id, display_name: row.display_name } : null;
}
