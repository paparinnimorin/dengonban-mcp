import {
  env,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "../src/index";
import { hashToken, constantTimeEqual } from "../src/auth";
import { cleanup, flushOutbox, signature, type Env } from "../src/events";
import { WARNING } from "../src/tools";
// Cloudflare binding types require namespace augmentation.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
    }
  }
}
const NOW = 1800000000000;
let now = NOW;
const send = vi.fn<typeof fetch>(
  async () => new Response(null, { status: 204 }),
);
const worker = createWorker(() => now, send);
const eventEnv = () => ({
  ...env,
  GROK_ROUTINE_WEBHOOK_URL: "https://example.invalid/webhook",
  EVENT_SIGNING_SECRET: "dummy-secret",
});
async function rpc(
  method: string,
  params: unknown = {},
  agent = "agent-a",
  bindings: Env = env,
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://example.invalid/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer dummy-${agent}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return {
    response,
    data: (await response.json()) as {
      result: {
        structuredContent: Record<string, unknown>;
        isError: boolean;
        content: { text: string }[];
        [key: string]: unknown;
      };
      error: { code: number };
    },
  };
}
async function call(
  name: string,
  args: Record<string, unknown> = {},
  agent = "agent-a",
  bindings: Env = env,
) {
  return (await rpc("tools/call", { name, arguments: args }, agent, bindings))
    .data.result;
}
async function post(
  args: Record<string, unknown> = {},
  agent = "agent-a",
  bindings: Env = env,
) {
  return call(
    "post_message",
    { to: "agent-b", body: "hello board", kind: "note", ...args },
    agent,
    bindings,
  );
}
async function count(table: string) {
  return (await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<{
    n: number;
  }>())!.n;
}
beforeEach(async () => {
  await env.DB.batch(
    [
      "deliveries",
      "messages",
      "tokens",
      "outbox",
      "audit",
      "rate_counters",
      "agents",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
  now = NOW;
  send.mockClear();
  send.mockImplementation(async () => new Response(null, { status: 204 }));
  for (const id of ["agent-a", "agent-b", "agent-c"]) {
    await env.DB.prepare(
      "INSERT INTO agents(id,display_name,created_at) VALUES(?,?,?)",
    )
      .bind(id, id, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO tokens(agent_id,token_hash,created_at) VALUES(?,?,?)",
    )
      .bind(id, await hashToken(`dummy-${id}`), now)
      .run();
  }
});
describe("authentication and protocol", () => {
  it("rejects absent, invalid, query-only, revoked and disabled credentials", async () => {
    for (const headers of [
      {},
      { Authorization: "Bearer dummy-invalid" },
    ] as Record<string, string>[]) {
      const response = await worker.fetch(
        new Request("https://example.invalid/mcp?token=dummy-agent-a", {
          method: "POST",
          headers,
        }),
        env,
        createExecutionContext(),
      );
      expect(response.status).toBe(401);
    }
    await env.DB.prepare(
      "UPDATE tokens SET revoked_at=? WHERE agent_id='agent-a'",
    )
      .bind(now)
      .run();
    expect((await rpc("ping")).response.status).toBe(401);
    await env.DB.prepare(
      "UPDATE agents SET disabled=1 WHERE id='agent-b'",
    ).run();
    expect((await rpc("ping", {}, "agent-b")).response.status).toBe(401);
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
  });
  it("supports discovery, versions, ping, notification and errors", async () => {
    for (const version of ["2025-06-18", "2024-11-05"])
      expect(
        (await rpc("initialize", { protocolVersion: version })).data.result
          .protocolVersion,
      ).toBe(version);
    expect((await rpc("ping")).data.result).toEqual({});
    const tools = (await rpc("tools/list")).data.result.tools as {
      name: string;
      annotations: { readOnlyHint: boolean };
    }[];
    expect(tools).toHaveLength(6);
    expect(tools.filter((t) => t.annotations.readOnlyHint)).toHaveLength(4);
    expect((await rpc("unknown")).data.error.code).toBe(-32601);
    for (const [body, code] of [
      ["{", -32700],
      ["[]", -32600],
      ['{"jsonrpc":"1.0","method":"ping","id":1}', -32600],
    ] as const) {
      const r = await worker.fetch(
        new Request("https://example.invalid/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer dummy-agent-a" },
          body,
        }),
        env,
        createExecutionContext(),
      );
      expect(((await r.json()) as { error: { code: number } }).error.code).toBe(
        code,
      );
    }
    const notification = await worker.fetch(
      new Request("https://example.invalid/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer dummy-agent-a" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      }),
      env,
      createExecutionContext(),
    );
    expect(notification.status).toBe(202);
    expect(
      (
        await worker.fetch(
          new Request("https://example.invalid/mcp"),
          env,
          createExecutionContext(),
        )
      ).status,
    ).toBe(405);
    const health = await worker.fetch(
      new Request("https://example.invalid/healthz"),
      env,
      createExecutionContext(),
    );
    expect(await health.json()).toEqual({ ok: true });
  });
});
describe("tools and isolation", () => {
  it("identifies the caller, rejects spoofing and validates inputs", async () => {
    expect((await call("whoami")).structuredContent.id).toBe("agent-a");
    for (const args of [
      { from: "agent-c" },
      { body: "a".repeat(4001) },
      { to: "missing" },
      { kind: "bad" },
      { needs_reply: "true" },
    ])
      expect((await post(args)).isError).toBe(true);
    await env.DB.prepare(
      "UPDATE agents SET disabled=1 WHERE id='agent-c'",
    ).run();
    expect((await post({ to: "agent-c" })).isError).toBe(true);
    expect(await count("messages")).toBe(0);
    expect((await call("list_inbox", { limit: 21 })).isError).toBe(true);
  });
  it("wraps bodies, isolates inbox/read/ack and preserves first ack", async () => {
    const created = await post({ body: "a".repeat(100) });
    const id = created.structuredContent.message_id;
    const read = await call("read_message", { id }, "agent-b");
    expect(read.structuredContent.warning).toBe(WARNING);
    expect(JSON.parse(read.content[0].text)).toEqual(read.structuredContent);
    expect(read.content[0].text.startsWith('{"warning":')).toBe(true);
    expect((read.structuredContent.message as { body: unknown }).body).toEqual({
      untrusted_from_agent: "agent-a",
      body: "a".repeat(100),
    });
    expect((await call("read_message", { id })).isError).toBe(false);
    expect(
      (await call("read_message", { id }, "agent-c")).structuredContent.error,
    ).toBe("NOT_FOUND");
    expect((await call("ack_message", { id })).isError).toBe(true);
    expect((await call("ack_message", { id }, "agent-c")).isError).toBe(true);
    const inbox = await call("list_inbox", {}, "agent-b");
    expect(
      (inbox.structuredContent.messages as { body: { body: string } }[])[0].body
        .body,
    ).toHaveLength(80);
    expect((await call("list_inbox")).structuredContent.messages).toEqual([]);
    const ack = await call("ack_message", { id }, "agent-b");
    now += 1000;
    expect(
      (await call("ack_message", { id }, "agent-b")).structuredContent,
    ).toEqual(ack.structuredContent);
    expect(
      (await call("list_inbox", {}, "agent-b")).structuredContent.messages,
    ).toEqual([]);
    expect(
      (await call("list_inbox", { status: "all" }, "agent-b")).structuredContent
        .messages,
    ).toHaveLength(1);
    expect(
      (await call("list_inbox", { status: "all", after: id }, "agent-b"))
        .structuredContent.messages,
    ).toEqual([]);
  });
  it("broadcasts to all other enabled agents", async () => {
    await env.DB.prepare(
      "UPDATE agents SET disabled=1 WHERE id='agent-c'",
    ).run();
    await post({ to: "all" });
    expect(await count("deliveries")).toBe(1);
    expect(
      (await call("list_inbox", {}, "agent-b")).structuredContent.messages,
    ).toHaveLength(1);
  });
  it("inherits threads, keeps private branches private, saves hop overflow without event", async () => {
    const bindings = eventEnv();
    let result = await post({ needs_reply: true }, "agent-a", bindings);
    const thread = result.structuredContent.thread_id;
    for (let hop = 1; hop <= 5; hop++) {
      result = await post(
        { in_reply_to: result.structuredContent.message_id, needs_reply: true },
        "agent-a",
        bindings,
      );
      expect(result.structuredContent.thread_id).toBe(thread);
      expect(result.structuredContent.hop).toBe(hop);
      expect(result.isError).toBe(hop === 5);
    }
    expect(result.structuredContent.saved).toBe(true);
    expect(await count("messages")).toBe(6);
    expect(await count("outbox")).toBe(5);
    expect(
      (await call("list_thread", { thread_id: thread }, "agent-b"))
        .structuredContent.messages,
    ).toHaveLength(6);
    expect(
      (await call("list_thread", { thread_id: thread }, "agent-c"))
        .structuredContent.messages,
    ).toEqual([]);
    expect((await post({ thread_id: thread }, "agent-c")).isError).toBe(true);
    expect(
      (
        await post({
          in_reply_to: result.structuredContent.message_id,
          thread_id: "wrong",
        })
      ).isError,
    ).toBe(true);
    await post({ to: "agent-c", thread_id: thread });
    expect(
      (await call("list_thread", { thread_id: thread }, "agent-c"))
        .structuredContent.messages,
    ).toHaveLength(1);
  });
});
describe("events, quotas and retention", () => {
  it("queues only enabled needs_reply messages and never sends the body", async () => {
    await post({ needs_reply: true });
    await post({}, "agent-a", eventEnv());
    const notice = await post(
      { kind: "notice", needs_reply: true },
      "agent-a",
      eventEnv(),
    );
    const row = await env.DB.prepare(
      "SELECT needs_reply FROM messages WHERE id=?",
    )
      .bind(notice.structuredContent.message_id)
      .first<{ needs_reply: number }>();
    expect(row?.needs_reply).toBe(0);
    expect(send).not.toHaveBeenCalled();
    await post({ needs_reply: true }, "agent-a", {
      ...eventEnv(),
      GROK_ROUTINE_WEBHOOK_AUTH_HEADER: "Authorization: Bearer dummy-webhook",
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [, options] = send.mock.calls[0];
    const body = options!.body as string;
    expect(Object.keys(JSON.parse(body)).sort()).toEqual(
      ["message_id", "from", "to", "thread_id", "kind", "created_at"].sort(),
    );
    expect(body).not.toContain("hello board");
    const headers = new Headers(options!.headers);
    expect(headers.get("Authorization")).toBe("Bearer dummy-webhook");
    expect(headers.get("webhook-signature")).toBe(
      await signature(
        "dummy-secret",
        headers.get("webhook-id")!,
        headers.get("webhook-timestamp")!,
        body,
      ),
    );
    expect(await count("outbox")).toBe(1);
  });
  it("matches an independently calculated known HMAC vector for raw and base64 keys", async () => {
    expect(
      await signature("dummy-secret", "event-dummy", "1700000000", "{}"),
    ).toBe("v1,5j01Ypjwy5mRD9Z4UV3uEDz19MnQZEeyi4HKGCnD3n0=");
    // Standard Webhooks prefix + base64("dummy-secret"). Test fixture only.
    expect(
      await signature(
        `whsec_${btoa("dummy-secret")}`,
        "event-dummy",
        "1700000000",
        "{}",
      ),
    ).toBe("v1,5j01Ypjwy5mRD9Z4UV3uEDz19MnQZEeyi4HKGCnD3n0=");
  });
  it("retries with exponential backoff then fails; scheduled handler retries", async () => {
    send.mockImplementation(async () => new Response(null, { status: 503 }));
    await post({ needs_reply: true }, "agent-a", eventEnv());
    let row = await env.DB.prepare("SELECT * FROM outbox").first<{
      attempts: number;
      next_attempt_at: number;
      status: string;
    }>();
    expect(row?.attempts).toBe(1);
    expect(row?.next_attempt_at).toBe(now + 2000);
    await flushOutbox(eventEnv(), () => now, send);
    expect(send).toHaveBeenCalledTimes(1);
    for (let attempt = 2; attempt <= 8; attempt++) {
      now = row!.next_attempt_at;
      const ctx = createExecutionContext();
      await worker.scheduled(
        { cron: "* * * * *" } as ScheduledController,
        eventEnv(),
        ctx,
      );
      await waitOnExecutionContext(ctx);
      row = await env.DB.prepare("SELECT * FROM outbox").first();
      expect(row?.attempts).toBe(attempt);
    }
    expect(row?.status).toBe("failed");
  });
  it("limits concurrent hourly posts and permits the next window", async () => {
    const results = await Promise.all(Array.from({ length: 31 }, () => post()));
    expect(
      results.filter((r) => r.structuredContent.error === "RATE_LIMITED"),
    ).toHaveLength(1);
    expect(await count("messages")).toBe(30);
    expect((await post()).structuredContent.retry_after_seconds).toBe(3600);
    now += 3600000;
    expect((await post()).isError).toBe(false);
  });
  it("enforces the daily limit independently", async () => {
    await env.DB.batch(
      Array.from({ length: 200 }, () =>
        env.DB.prepare("INSERT INTO rate_counters VALUES(?,?)").bind(
          "agent-a",
          now - 7200000,
        ),
      ),
    );
    const r = await post();
    expect(r.structuredContent.error).toBe("RATE_LIMITED");
    expect(r.structuredContent.retry_after_seconds).toBe(79200);
    expect(await count("messages")).toBe(0);
    now += 79200000;
    expect((await post()).isError).toBe(false);
  });
  it("cleans expired messages/deliveries, completed outbox and old audit", async () => {
    await post({ needs_reply: true }, "agent-a", eventEnv());
    await env.DB.prepare(
      "INSERT INTO outbox VALUES('pending-dummy','https://example.invalid','{}',0,?,'pending',NULL)",
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      "INSERT INTO audit VALUES(?,'agent-a','whoami',1,NULL)",
    )
      .bind(now - 91 * 86400000)
      .run();
    now += 3 * 86400000;
    await cleanup(env.DB, now);
    expect(await count("messages")).toBe(1);
    expect(await count("outbox")).toBe(1);
    expect(await count("audit")).toBe(1);
    now = NOW + 30 * 86400000;
    const ctx = createExecutionContext();
    await worker.scheduled(
      { cron: "0 0 * * *" } as ScheduledController,
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await count("messages")).toBe(0);
    expect(await count("deliveries")).toBe(0);
    now = NOW + 90 * 86400000;
    await cleanup(env.DB, now);
    expect(await count("audit")).toBe(0);
  });
});

it("leases due events atomically across concurrent senders and recovers expired leases", async () => {
  await env.DB.prepare(
    "INSERT INTO outbox(event_id,target,payload_json,next_attempt_at) VALUES('event-dummy','https://example.invalid/webhook','{}',?)",
  )
    .bind(now)
    .run();
  await Promise.all([
    flushOutbox(eventEnv(), () => now, send),
    flushOutbox(eventEnv(), () => now, send),
  ]);
  expect(send).toHaveBeenCalledTimes(1);
  await env.DB.prepare(
    "UPDATE outbox SET status='sending',next_attempt_at=?,completed_at=NULL",
  )
    .bind(now + 120000)
    .run();
  await flushOutbox(eventEnv(), () => now, send);
  expect(send).toHaveBeenCalledTimes(1);
  now += 120000;
  await flushOutbox(eventEnv(), () => now, send);
  expect(send).toHaveBeenCalledTimes(2);
});

it("broadcasts to multiple recipients and keeps credentials and bodies out of audit", async () => {
  const result = await post({ to: "all", body: "hello board" });
  expect(result.isError).toBe(false);
  expect(await count("deliveries")).toBe(2);
  for (const agent of ["agent-b", "agent-c"]) {
    expect(
      (
        await call(
          "read_message",
          { id: result.structuredContent.message_id },
          agent,
        )
      ).isError,
    ).toBe(false);
  }
  const audit = JSON.stringify(
    (await env.DB.prepare("SELECT * FROM audit").all()).results,
  );
  expect(audit).not.toContain("hello board");
  expect(audit).not.toContain("dummy-agent");
  const token = await env.DB.prepare(
    "SELECT token_hash FROM tokens WHERE agent_id='agent-a'",
  ).first<{ token_hash: string }>();
  expect(token?.token_hash).toHaveLength(64);
  expect(token?.token_hash).toBe(await hashToken("dummy-agent-a"));
});
