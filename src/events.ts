export interface Env {
  DB: D1Database;
  GROK_ROUTINE_WEBHOOK_URL?: string;
  EVENT_SIGNING_SECRET?: string;
  GROK_ROUTINE_WEBHOOK_AUTH_HEADER?: string;
}
export type Clock = () => number;
export type Fetcher = typeof fetch;
export async function signature(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const keyBytes = secret.startsWith("whsec_")
    ? Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${id}.${timestamp}.${body}`),
    ),
  );
  return `v1,${btoa(String.fromCharCode(...bytes))}`;
}
export async function flushOutbox(
  env: Env,
  clock: Clock,
  send: Fetcher,
): Promise<void> {
  if (!env.GROK_ROUTINE_WEBHOOK_URL || !env.EVENT_SIGNING_SECRET) return;
  const secret = env.EVENT_SIGNING_SECRET;
  const now = clock();
  // Atomic lease prevents the request handler and cron from sending the same row concurrently.
  const rows = await env.DB.prepare(
    "UPDATE outbox SET status='sending',next_attempt_at=? WHERE event_id IN (SELECT event_id FROM outbox WHERE (status='pending' OR status='sending') AND next_attempt_at<=? ORDER BY next_attempt_at LIMIT 20) RETURNING *",
  )
    .bind(now + 120000, now)
    .all<{
      event_id: string;
      target: string;
      payload_json: string;
      attempts: number;
    }>();
  await Promise.all(
    rows.results.map(async (row) => {
      let ok = false;
      let stage = "prepare";
      let detail = "";
      try {
        const timestamp = String(Math.floor(now / 1000));
        const headers = new Headers({ "Content-Type": "application/json" });
        if (env.GROK_ROUTINE_WEBHOOK_AUTH_HEADER) {
          const colon = env.GROK_ROUTINE_WEBHOOK_AUTH_HEADER.indexOf(":");
          if (colon < 1) throw new Error("Invalid auth header configuration");
          headers.set(
            env.GROK_ROUTINE_WEBHOOK_AUTH_HEADER.slice(0, colon).trim(),
            env.GROK_ROUTINE_WEBHOOK_AUTH_HEADER.slice(colon + 1).trim(),
          );
        }
        headers.set("webhook-id", row.event_id);
        headers.set("webhook-timestamp", timestamp);
        headers.set(
          "webhook-signature",
          await signature(secret, row.event_id, timestamp, row.payload_json),
        );
        stage = "fetch";
        const response = await send(row.target, {
          method: "POST",
          headers,
          body: row.payload_json,
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        });
        ok = response.ok;
        detail = `http_${response.status}`;
        await response.body?.cancel();
      } catch (error) {
        detail = error instanceof Error ? error.name : "unknown";
      }
      // Diagnostic only: stage + status/error class. No payload, headers, URL or secrets.
      if (!ok)
        console.warn(
          JSON.stringify({ outbox_send_failed: true, stage, detail, attempt: row.attempts + 1 }),
        );
      const attempts = row.attempts + 1;
      const status = ok ? "done" : attempts >= 8 ? "failed" : "pending";
      await env.DB.prepare(
        "UPDATE outbox SET attempts=?,status=?,next_attempt_at=?,completed_at=? WHERE event_id=?",
      )
        .bind(
          attempts,
          status,
          now + Math.min(3600000, 1000 * 2 ** attempts),
          status === "pending" ? null : now,
          row.event_id,
        )
        .run();
    }),
  );
}
export async function cleanup(db: D1Database, now: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM messages WHERE expires_at<=?").bind(now),
    db
      .prepare(
        "DELETE FROM outbox WHERE status IN ('done','failed') AND completed_at<=?",
      )
      .bind(now - 3 * 86400000),
    db.prepare("DELETE FROM audit WHERE ts<=?").bind(now - 90 * 86400000),
    db
      .prepare("DELETE FROM rate_counters WHERE posted_at<=?")
      .bind(now - 86400000),
  ]);
}
