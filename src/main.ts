import { createInterface } from "node:readline";
import { decodePluginRpc, type PluginRpcId, type PluginRpcRequest, type PluginRpcResult } from "@tenonade/protocol/plugin-rpc";
import { Root } from "./root.ts";
import { host, receive, send } from "./rpc.ts";

let dataDir: string;
const roots = new Map<string, Root>();
const active = new Map<PluginRpcId, AbortController>();

function bind(binding: Root["binding"]) {
  roots.get(binding.sessionId)?.close();
  roots.set(binding.sessionId, new Root(host, dataDir, binding));
}

async function refresh(root: Root) {
  try {
    await root.refresh();
  } catch (error) {
    const id = root.binding.sessionId;
    if (roots.get(id) !== root) return;
    // 宿主没有 session.unbound，解绑后只读请求会拒绝。
    if ((error as Error).message.includes("outside plugin scope")) {
      root.close();
      roots.delete(id);
    } else root.queue.unavailable.set(id, (error as Error).message);
  }
}

async function dispatch(request: PluginRpcRequest): Promise<PluginRpcResult> {
  switch (request.method) {
    case "initialize":
      dataDir = request.params.dataDir;
      return null;
    case "session.bound":
      bind(request.params);
      return null;
    case "tool.call": {
      const root = roots.get(request.params.sessionId);
      if (!root) throw new Error("Session is no longer bound");
      if (request.params.name !== "task") throw new Error("Unknown tool");
      return { type: "PluginToolResult", text: await root.task(request.params.arguments) };
    }
    case "context.collect": {
      const root = roots.get(request.params.sessionId);
      if (!root) throw new Error("Session is no longer bound");
      return root.context(request.params.maxTokens);
    }
    case "view.get": {
      await Promise.all([...roots.values()].map(refresh));
      const entries = [...roots.entries()];
      const items = entries.flatMap(([id, r]) => r.queue.rows(id, r.ledger, true))
        .sort((a, b) => a.rank - b.rank).map(({ title, detail }, index) => ({ id: String(index), title, detail }));
      return { content: { type: "list", items, actions: ["refresh"], empty: { zh: "没有要处理的事项", en: "Nothing needs attention" } } };
    }
    case "action.invoke":
      if (request.params.actionId !== "refresh") throw new Error("Unknown action");
      for (const root of roots.values()) {
        if (root.queue.unavailable.size) bind(root.binding);
      }
      await Promise.all([...roots.values()].map(refresh));
      host.changed();
      return { type: "PluginActionResult", text: "已刷新注意力队列" };
    case "shutdown":
      for (const root of roots.values()) root.close();
      return null;
    default:
      throw new Error("Unsupported method");
  }
}

async function respond(request: PluginRpcRequest) {
  const { id } = request;
  const controller = new AbortController();
  active.set(id, controller);
  try {
    const result = await dispatch(request);
    if (!controller.signal.aborted) send({ jsonrpc: "2.0", id, result });
  } catch (error) {
    if (!controller.signal.aborted) send({ jsonrpc: "2.0", id, error: { code: -32000, message: (error as Error).message } });
  } finally {
    active.delete(id);
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = decodePluginRpc(JSON.parse(line));
  if (!("method" in message)) receive(message);
  else if (message.method === "$/cancelRequest") active.get(message.params.id)?.abort();
  else if ("id" in message) void respond(message);
}
