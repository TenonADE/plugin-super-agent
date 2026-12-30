import { createInterface } from "node:readline";
import { decodePluginRpc, type PluginRpcId, type PluginRpcRequest, type PluginRpcResult, type SessionBound } from "@tenonade/protocol/plugin-rpc";
import { board } from "./board.ts";
import { Root } from "./root.ts";
import { host, receive, send } from "./rpc.ts";

let dataDir: string;
const roots = new Map<string, Root>();
const active = new Map<PluginRpcId, AbortController>();

function bind(binding: SessionBound["params"]) {
  if (binding.topicOf) {
    const root = roots.get(binding.topicOf);
    if (!root) throw new Error("Main session is not bound");
    root.addTopic(binding.sessionId);
    return;
  }
  roots.get(binding.sessionId)?.close();
  roots.set(binding.sessionId, new Root(host, dataDir, binding));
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
      const { arguments: args, scope } = request.params;
      return { type: "PluginToolResult", text: await root.task(args, scope?.readOnly) };
    }
    case "context.collect": {
      const root = roots.get(request.params.sessionId);
      if (!root) throw new Error("Session is no longer bound");
      return root.context(request.params.maxTokens);
    }
    case "view.get": {
      const root = roots.get(request.params.context.sessionId ?? "");
      if (!root) return { content: { type: "list", items: [], empty: { zh: "这个对话不是 Domo", en: "This chat is not a Domo" } } };
      await root.refresh();
      return { content: board(root) };
    }
    case "action.invoke": {
      const { actionId, itemId, context } = request.params;
      const root = roots.get(context.sessionId ?? "");
      if (!root || actionId !== "cancel" || !itemId?.startsWith("task/")) throw new Error("Unknown action");
      // 同一个任务可以有多个搭档交回的待决定事项，后缀只用来区分行。
      root.cancel(itemId.split("/", 2)[1]);
      return { type: "PluginActionResult", text: "" };
    }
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
