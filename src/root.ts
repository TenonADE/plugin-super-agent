import { applyItemDelta, type SessionEvent, type SessionItem } from "@tenonade/protocol";
import type { SessionBound, PluginToolArguments } from "@tenonade/protocol/plugin-rpc";
import { Ledger, type TaskInput } from "./ledger.ts";
import { Queue, providerError } from "./queue.ts";
import type { Host } from "./rpc.ts";

export class Root {
  readonly binding: Pick<SessionBound["params"], "sessionId">;
  readonly host: Host;
  readonly ledger: Ledger;
  readonly queue = new Queue();
  readonly stop = new AbortController();
  readonly watching = new Set<string>();

  constructor(host: Host, dataDir: string, binding: Pick<SessionBound["params"], "sessionId">) {
    this.host = host;
    this.binding = binding;
    this.ledger = new Ledger(dataDir, binding.sessionId);
    void this.watch(binding.sessionId);
  }

  close() {
    this.stop.abort();
  }

  async refresh() {
    const { sessionId } = this.binding;
    const tree = await this.host.read({ type: "GetDelegationTree", sessionId }, this.stop.signal);
    this.queue.tree = tree;
    for (const edge of tree.delegations) {
      if (edge.childSessionId && !edge.targetPeerId && edge.deviceId === tree.rootDeviceId) {
        void this.watch(edge.childSessionId);
      }
    }
  }

  private follow(item: SessionItem) {
    if (item.type === "subagent") void this.watch(item.childSessionId);
    if (item.type !== "delegation") return;
    const { delegation: d, receipt } = item;
    if (d.childSessionId && !d.targetPeerId) void this.watch(d.childSessionId);
    if (receipt && !receipt.partial) {
      const branch = this.queue.branch(this.binding.sessionId, d);
      if (branch) this.ledger.receive(branch, d, receipt);
    }
  }

  private async watch(sessionId: string) {
    if (this.watching.has(sessionId)) return;
    this.watching.add(sessionId);
    const { signal } = this.stop;
    try {
      while (!signal.aborted) {
        const snap = await this.host.read({ type: "GetSnapshot", sessionId }, signal);
        this.queue.snapshot(snap);
        for (const item of snap.items) this.follow(item);
        this.host.changed();
        let cursor = snap.cursor;
        while (!signal.aborted) {
          const { event } = await this.host.read({ type: "Subscribe", sessionId, cursor }, signal);
          if (event.type === "SnapshotRequired") break;
          cursor = event.seq;
          this.event(event);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      this.watching.delete(sessionId);
      this.queue.unavailable.set(sessionId, (error as Error).message);
      this.host.changed();
    }
  }

  private remind(reason: string) {
    const { sessionId } = this.binding;
    void this.host.wake(sessionId, reason + ". Check the ledger with task list. Ask the user before retrying or switching provider or harness.")
      .catch((error: Error) => {
        if (this.stop.signal.aborted) return;
        this.queue.unavailable.set(sessionId, error.message);
        this.host.changed();
      });
  }

  private event(event: SessionEvent) {
    // 普通回执由内核投递给直接父会话。仅补充没有直接回执的阻塞变化。
    if (event.type === "TurnEnded" && event.error && providerError(event.error)) {
      const edge = [...this.queue.cards.values()].find(c => c.delegation.childSessionId === event.sessionId);
      if (edge && edge.delegation.parentSessionId !== this.binding.sessionId && edge.notification !== "none") {
        this.remind("A nested delegation failed with " + event.error.kind);
      }
    }
    if (event.type === "ItemDelta" && event.field === "result") {
      const card = this.queue.cards.get(event.itemId);
      if (!card?.receipt?.partial) return;
      const next = applyItemDelta(card, event);
      this.queue.item(event.sessionId, next);
      if (event.endStatus) {
        this.follow(next);
        this.host.changed();
      }
      return;
    }
    if (event.type === "ItemAdded" || event.type === "ItemUpdated") {
      if (!["delegation", "subagent", "question"].includes(event.item.type)) return;
      const item = event.item;
      if (item.type === "delegation" && item.notification !== "none" && item.delegation.state === "unknown" &&
          this.queue.cards.get(item.id)?.delegation.state !== "unknown") this.remind("A delegation entered the unknown state");
      this.follow(item);
    }
    if (this.queue.event(event)) this.host.changed();
  }

  async task(args: PluginToolArguments) {
    const input = args as unknown as TaskInput;
    if (input.op === "list") {
      await this.refresh();
      return JSON.stringify({
        versions: this.ledger.versions.filter(v => !input.taskId || v.taskId === input.taskId),
        delegations: this.queue.tree?.delegations, attention: this.queue.rows(this.binding.sessionId, this.ledger).sort((a, b) => a.rank - b.rank),
      });
    }
    const version = this.ledger.revise(input);
    for (const item of this.queue.cards.values()) this.follow(item);
    this.host.changed();
    return JSON.stringify(version);
  }
}
