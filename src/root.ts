import timers from "node:timers/promises";
import { applyItemDelta, type DelegationItem, type SessionEvent, type SessionItem, type Snapshot } from "@tenonade/protocol";
import type { ContextCollectResult, SessionBound, PluginToolArguments } from "@tenonade/protocol/plugin-rpc";
import { Ledger, type TaskInput } from "./ledger.ts";
import { Queue, providerError } from "./queue.ts";
import type { Host } from "./rpc.ts";

// 与宿主的估算一致：ASCII 四个字符一个 token，其他文字一字一个。
function clipTokens(text: string, tokens: number) {
  let left = tokens, end = 0;
  for (const char of text) {
    left -= char.charCodeAt(0) < 128 ? 0.25 : 1;
    if (left < 0) break;
    end += char.length;
  }
  return text.slice(0, end);
}

export class Root {
  readonly binding: Pick<SessionBound["params"], "sessionId">;
  readonly host: Host;
  readonly ledger: Ledger;
  readonly queue = new Queue();
  readonly topics = new Map<string, Queue>();
  readonly stop = new AbortController();
  readonly watching = new Set<string>();
  private running = false;
  private background = false;
  private readonly unknown = new Map<string, NodeJS.Timeout>();

  constructor(host: Host, dataDir: string, binding: Pick<SessionBound["params"], "sessionId">) {
    this.host = host;
    this.binding = binding;
    this.ledger = new Ledger(dataDir, binding.sessionId);
    void this.watch(binding.sessionId, this.queue);
  }

  addTopic(sessionId: string) {
    if (this.topics.has(sessionId)) return;
    const queue = new Queue();
    this.topics.set(sessionId, queue);
    void this.watch(sessionId, queue);
  }

  get busy() {
    return this.running || this.background;
  }

  private changed() {
    this.host.changed(this.binding.sessionId);
  }

  close() {
    this.stop.abort();
    for (const timer of this.unknown.values()) clearTimeout(timer);
  }

  async refresh() {
    await Promise.all([this.refreshTree(), ...Array.from(this.topics, ([id, queue]) => this.refreshTree(id, queue))]);
  }

  private async refreshTree(sessionId = this.binding.sessionId, queue = this.queue) {
    const tree = await this.host.read({ type: "GetDelegationTree", sessionId }, this.stop.signal);
    queue.tree = tree;
    for (const edge of tree.delegations) {
      if (edge.childSessionId && !edge.targetPeerId && edge.deviceId === tree.rootDeviceId) {
        void this.watch(edge.childSessionId, queue);
      }
    }
  }

  private follow(sessionId: string, item: SessionItem, queue: Queue) {
    // 话题本身的原生子 Agent 不属于派给搭档的任务。
    if (item.type === "subagent" && !this.topics.has(sessionId)) void this.watch(item.childSessionId, queue);
    if (item.type === "topicResult" && queue === this.queue && this.ledger.handBack(item)) this.changed();
    if (item.type !== "delegation") return;
    const { delegation: d, receipt } = item;
    if (d.childSessionId && !d.targetPeerId) void this.watch(d.childSessionId, queue);
    // 话题的回执由话题跟进，只更新面板。
    if (queue === this.queue && receipt && !receipt.partial) {
      const branch = this.queue.branch(this.binding.sessionId, d);
      if (branch) this.ledger.receive(branch, d, receipt);
    }
  }

  private async watch(sessionId: string, queue: Queue) {
    if (this.watching.has(sessionId)) return;
    this.watching.add(sessionId);
    const { signal } = this.stop;
    while (!signal.aborted) try {
      const since = Date.now();
      const snap = await this.host.read({ type: "GetSnapshot", sessionId }, signal).catch((error: Error): Snapshot => {
        // 历史太长时没有快照，从头重放事件。
        if (!error.message.includes("exceeds 1 MiB")) throw error;
        return { type: "Snapshot", sessionId, cursor: 0, entities: [], items: [] };
      });
      if (sessionId === this.binding.sessionId) {
        this.running = snap.entities.findLast(e => e.type === "Turn")?.status === "running";
        this.background = !!snap.entities.find(e => e.type === "Session")?.background;
      }
      queue.snapshot(snap);
      for (const item of snap.items) {
        this.follow(sessionId, item, queue);
        // 内核按 revision 去重，重启或重新绑定后可以放心补提醒。下级委派没有这层去重，只在变化时提醒。
        if (item.type === "delegation" && sessionId === this.binding.sessionId) this.checkUnknown(item);
      }
      this.changed();
      let cursor = snap.cursor;
      while (!signal.aborted) {
        const { event } = await this.host.read({ type: "Subscribe", sessionId, cursor }, signal);
        if (event.type === "SnapshotRequired") break;
        cursor = event.seq;
        this.event(event, since, queue);
      }
    } catch (error) {
      const { message } = error as Error;
      // 解绑后不再有权读取，由宿主下次绑定重新开始。
      if (signal.aborted) return;
      if (message.includes("outside plugin scope")) {
        if (sessionId === this.binding.sessionId || this.topics.has(sessionId)) this.close();
        return;
      }
      if (!queue.unavailable.has(sessionId)) {
        queue.unavailable.set(sessionId, message);
        this.changed();
      }
      await timers.setTimeout(5000, undefined, { signal }).catch(() => {});
    }
  }

  // 断线后多半很快恢复，并由内核照常交回执。等一段时间仍无消息才提醒，避免先后唤醒两次。
  private checkUnknown({ id, notification, delegation: d }: DelegationItem) {
    if (d.state !== "unknown") {
      clearTimeout(this.unknown.get(id));
      this.unknown.delete(id);
    } else if (notification !== "none" && !this.unknown.has(id)) {
      this.unknown.set(id, setTimeout(() => this.remind("A delegation is still in the unknown state",
        d.parentSessionId === this.binding.sessionId ? d.id : undefined), 60_000));
    }
  }

  private remind(reason: string, unknownDelegationId?: string) {
    this.wake(reason + ". Check the ledger with task list. Ask the user before retrying or switching provider or harness.", unknownDelegationId);
  }

  private wake(text: string, unknownDelegationId?: string) {
    const { sessionId } = this.binding;
    void this.host.wake(sessionId, text, unknownDelegationId)
      .catch((error: Error) => {
        if (this.stop.signal.aborted) return;
        this.queue.unavailable.set(sessionId, error.message);
        this.changed();
      });
  }

  private event(event: SessionEvent, since: number, queue: Queue) {
    // 普通回执由内核投递给直接父会话。仅补充没有直接回执的阻塞变化，重放到的旧失败不再提醒。
    if (queue === this.queue && event.type === "TurnEnded" && event.error && providerError(event.error) && (event.endedAt ?? since) >= since) {
      const edge = [...queue.cards.values()].find(c => c.delegation.childSessionId === event.sessionId);
      if (edge && edge.delegation.parentSessionId !== this.binding.sessionId && edge.notification !== "none") {
        this.remind("A nested delegation failed with " + event.error.kind);
      }
    }
    if (event.type === "ItemDelta" && event.field === "result") {
      const card = queue.cards.get(event.itemId);
      if (!card?.receipt?.partial) return;
      const next = applyItemDelta(card, event);
      queue.item(event.sessionId, next);
      if (event.endStatus) {
        this.follow(event.sessionId, next, queue);
        this.changed();
      }
      return;
    }
    if (event.type === "ItemAdded" || event.type === "ItemUpdated") {
      if (!["delegation", "subagent", "question", "approval", "topicResult"].includes(event.item.type)) return;
      const item = event.item;
      if (queue === this.queue && item.type === "delegation") this.checkUnknown(item);
      this.follow(event.sessionId, item, queue);
    }
    const busy = this.busy;
    if (event.sessionId === this.binding.sessionId) {
      if (event.type === "TurnStarted") this.running = true;
      if (event.type === "TurnEnded") this.running = false;
      if (event.type === "SessionCreated" || event.type === "SessionUpdated") this.background = !!event.session.background;
    }
    if (queue.event(event) || busy !== this.busy) this.changed();
  }

  // 换上下文时带上未完成的任务。等用户决定和还没派发的在前，它们没有别处可查，其余按最近改过的排。
  // 要求最多占一半，给其他任务和委派摘要留位置。
  async context(maxTokens: number): Promise<ContextCollectResult> {
    await this.refreshTree();
    const { sessionId } = this.binding;
    const recency = (taskId: string) => this.ledger.versions.findLastIndex(v => v.taskId === taskId);
    const rank = (task: { decision?: string; delegations: unknown[] }) => task.decision ? 0 : task.delegations.length ? 2 : 1;
    const open = this.ledger.overview(sessionId, this.queue.tree?.delegations ?? []).flatMap(task => "delegations" in task ? [task] : [])
      .sort((a, b) => rank(a) - rank(b) || recency(b.taskId) - recency(a.taskId));
    const share = Math.floor(maxTokens / 2 / Math.max(1, open.length));
    const endedAt = (id: string) => [...this.queue.cards.values()]
      .find(({ delegation: d }) => d.parentSessionId === sessionId && d.id === id)?.endedAt;
    const entries = open.map(({ taskId, version, title, decision, delegations }) => [
      `${title} (taskId ${taskId}, version ${version})`,
      ...this.request(taskId, title, share),
      ...(decision ? ["user decision needed: " + decision] : delegations.length ? [] : ["not started"]),
      ...delegations.map(({ delegationId, state, childSessionId, result }) => [
        `delegation ${delegationId}: ${state ?? "unknown"}${childSessionId ? `, session ${childSessionId}` : ""}`,
        ...(result ? [`${result.outcome ?? "reply"}: ${result.text}`] : []),
        ...(result?.openIssues ?? []).map(issue => "open issue: " + issue),
        ...(result?.decision && !this.ledger.handled(delegationId, endedAt(delegationId)) ? ["user decision needed: " + result.decision] : []),
      ].join("\n")),
    ].join("\n"));
    return { title: "Open tasks", entries, omitted: 0, more: "Read the rest with task list. Add taskId for the full request." };
  }

  private request(taskId: string, title: string, maxTokens: number) {
    const { request } = this.ledger.versions.findLast(v => v.taskId === taskId)!;
    if (!request || request === title) return [];
    const text = clipTokens(request, maxTokens);
    return ["request: " + text + (text === request ? "" : ` [truncated, use task list with taskId ${taskId}]`)];
  }

  /** 话题以 readOnly 查看主对话的任务。 */
  async task(args: PluginToolArguments, readOnly = false) {
    const input = args as unknown as TaskInput;
    if (input.op === "list") {
      await this.refreshTree();
      const { taskId } = input;
      if (taskId) return JSON.stringify({ versions: this.ledger.versions.filter(v => v.taskId === taskId) });
      const { sessionId } = this.binding;
      return JSON.stringify({
        tasks: this.ledger.overview(sessionId, this.queue.tree?.delegations ?? []),
        attention: this.queue.rows(sessionId, this.ledger).sort((a, b) => a.rank - b.rank),
      });
    }
    if (readOnly) throw new Error("Topics can only list tasks. The main conversation updates them");
    const saved = input.op === "add" ? this.ledger.add(input.tasks ?? []) : this.ledger.revise(input);
    for (const item of this.queue.cards.values()) this.follow(item.delegation.parentSessionId, item, this.queue);
    this.changed();
    return JSON.stringify(saved);
  }

  /** 用户在面板上取消。Domo 可能正按旧要求安排，所以要告诉它。 */
  cancel(taskId: string) {
    const last = this.ledger.latest().get(taskId);
    if (!last || last.closed) return;
    this.ledger.revise({ op: "cancel", taskId, expectedVersion: last.version });
    this.changed();
    this.wake(`The user cancelled the task "${last.title}" on the board. Stop any work on it. No reply is needed otherwise.`);
  }
}
