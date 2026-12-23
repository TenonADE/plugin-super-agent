import { checkPluginRpcResult, type HostRequest, type HostSendMessage, type PluginRpcId,
  type PluginRpcMessage, type PluginRpcResult } from "@tenonade/protocol/plugin-rpc";
import type { DelegationTree, Snapshot, StreamData } from "@tenonade/protocol";

export type Command = Extract<HostRequest["params"]["command"], { sessionId: string }>;
type Result<C extends Command> = C["type"] extends "Subscribe" ? StreamData :
  C["type"] extends "GetSnapshot" ? Snapshot : DelegationTree;

export interface Host {
  read<C extends Command>(command: C, signal?: AbortSignal): Promise<Result<C>>;
  wake(sessionId: string, text: string, unknownDelegationId?: string): Promise<unknown>;
  changed(sessionId: string): void;
}

export function send(message: PluginRpcMessage) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) > 1024 * 1024) throw new Error("Plugin response exceeds 1 MiB");
  process.stdout.write(line + "\n");
}

type Request = HostRequest | HostSendMessage;
const pending = new Map<PluginRpcId, PromiseWithResolvers<PluginRpcResult> & { request: Request }>();
let nextId = 0;

async function call(request: Request, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { id } = request;
  const deferred = Promise.withResolvers<PluginRpcResult>();
  const abort = () => {
    send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
    deferred.reject(signal!.reason);
  };
  send(request);
  pending.set(id, { request, ...deferred });
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await deferred.promise;
  } finally {
    pending.delete(id);
    signal?.removeEventListener("abort", abort);
  }
}

export function receive(reply: Exclude<PluginRpcMessage, { method: string }>) {
  const waiter = reply.id !== null && pending.get(reply.id);
  if (!waiter) return;
  if ("error" in reply) return waiter.reject(new Error(reply.error.message));
  try {
    checkPluginRpcResult(waiter.request, reply.result);
    waiter.resolve(reply.result);
  } catch (error) {
    waiter.reject(error);
  }
}

export const host: Host = {
  read<C extends Command>(command: C, signal?: AbortSignal) {
    return call({ jsonrpc: "2.0", method: "host.request", id: ++nextId, params: { command } }, signal) as Promise<Result<C>>;
  },
  wake(sessionId, text, unknownDelegationId) {
    return call({ jsonrpc: "2.0", method: "host.sendMessage", id: ++nextId, params: { sessionId, text, ...(unknownDelegationId && { unknownDelegationId }) } });
  },
  changed(sessionId) {
    send({ jsonrpc: "2.0", method: "view.changed", params: { sessionId } });
  },
};
