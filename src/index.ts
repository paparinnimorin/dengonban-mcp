import { authenticate } from "./auth";
import {
  cleanup,
  flushOutbox,
  type Clock,
  type Env,
  type Fetcher,
} from "./events";
import { callTool, ToolError, toolDefinitions, WARNING } from "./tools";
const json = (value: unknown, status = 200) => Response.json(value, { status });
export function createWorker(clock: Clock = Date.now, send: Fetcher = fetch) {
  return {
    async fetch(
      request: Request,
      env: Env,
      ctx: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/healthz" && request.method === "GET")
        return json({ ok: true });
      if (url.pathname !== "/mcp")
        return new Response("Not found", { status: 404 });
      if (request.method !== "POST")
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      if (
        request.headers.has("Origin") &&
        request.headers.get("Origin") !== url.origin
      )
        return new Response(null, { status: 403 });
      const agent = await authenticate(request, env.DB);
      if (!agent) return json({ error: "Unauthorized" }, 401);
      let raw: unknown;
      try {
        raw = await request.json();
      } catch {
        return json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
      }
      const rpcError = (code: number, message: string, id: unknown = null) =>
        json({ jsonrpc: "2.0", id, error: { code, message } });
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return rpcError(-32600, "Invalid Request");
      const r = raw as Record<string, unknown>;
      const hasId = Object.hasOwn(r, "id");
      if (
        r.jsonrpc !== "2.0" ||
        typeof r.method !== "string" ||
        (hasId &&
          r.id !== null &&
          typeof r.id !== "string" &&
          typeof r.id !== "number")
      )
        return rpcError(-32600, "Invalid Request");
      if (!hasId) return new Response(null, { status: 202 });
      const result = (value: unknown) =>
        json({ jsonrpc: "2.0", id: r.id, result: value });
      if (
        r.params !== undefined &&
        (!r.params || typeof r.params !== "object" || Array.isArray(r.params))
      )
        return rpcError(-32602, "Invalid params", r.id);
      const p = (r.params ?? {}) as Record<string, unknown>;
      if (r.method === "initialize") {
        if (
          typeof p.protocolVersion !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(p.protocolVersion)
        )
          return rpcError(-32602, "Invalid params", r.id);
        return result({
          protocolVersion: p.protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "dengonban-mcp", version: "0.1.0" },
          instructions: WARNING,
        });
      }
      if (r.method === "ping") return result({});
      if (r.method === "tools/list") return result({ tools: toolDefinitions });
      if (r.method !== "tools/call")
        return rpcError(-32601, "Method not found", r.id);
      if (
        typeof p.name !== "string" ||
        (p.arguments !== undefined &&
          (!p.arguments ||
            typeof p.arguments !== "object" ||
            Array.isArray(p.arguments)))
      )
        return rpcError(-32602, "Invalid params", r.id);
      let data: Record<string, unknown>,
        errorCode: string | null = null;
      try {
        data = await callTool(
          env,
          agent,
          p.name,
          (p.arguments ?? {}) as Record<string, unknown>,
          clock(),
        );
      } catch (error) {
        errorCode = error instanceof ToolError ? error.code : "INTERNAL_ERROR";
        data = {
          error: errorCode,
          ...(error instanceof ToolError ? error.details : {}),
        };
      }
      // Unknown tool names and argument values never enter audit records.
      const tool = toolDefinitions.some((t) => t.name === p.name)
        ? p.name
        : "unknown";
      await env.DB.prepare(
        "INSERT INTO audit(ts,agent_id,tool,ok,error_code) VALUES(?,?,?,?,?)",
      )
        .bind(clock(), agent.id, tool, errorCode ? 0 : 1, errorCode)
        .run();
      if (p.name === "post_message" && !errorCode)
        ctx.waitUntil(flushOutbox(env, clock, send));
      // The JSON text starts with a warning field; the same object is structuredContent.
      const structuredContent = { warning: WARNING, ...data };
      return result({
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
        isError: !!errorCode,
      });
    },
    async scheduled(
      controller: ScheduledController,
      env: Env,
      ctx: ExecutionContext,
    ) {
      ctx.waitUntil(flushOutbox(env, clock, send));
      if (controller.cron === "0 0 * * *")
        ctx.waitUntil(cleanup(env.DB, clock()));
    },
  };
}
export default createWorker();
