import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiptSummary, type Delegation, type DelegationReceipt, type ResultSummary, type TopicResultItem } from "@tenonade/protocol";

interface Draft {
  title?: string;
  request?: string;
  delegationIds?: string[];
  // 空字符串表示用户已经决定。
  decision?: string;
}

export interface TaskInput extends Draft {
  op: "add" | "update" | "close" | "cancel" | "list";
  tasks?: Draft[];
  taskId?: string;
  expectedVersion?: number;
}

// 只记摘要。全文留在子会话，按委派 ID 另取。
interface Receipt extends Omit<DelegationReceipt, "text" | "summary"> {
  delegationId: string;
  parentSessionId: string;
  summary: ResultSummary;
}

interface Version {
  taskId: string;
  version: number;
  title: string;
  request?: string;
  closed: boolean;
  cancelled?: boolean;
  // 留给用户决定的事，明确清除、派出或结束前一直保留。
  decision?: string;
  // 由话题第几次交回时记下或替换。主对话修订或结束任务时不带这个标记。
  topic?: { sessionId: string; revision: number };
  at: number;
  delegationIds: string[];
  receipts: Receipt[];
}

export class Ledger {
  readonly file: string;
  private readonly root: string;
  readonly versions: Version[] = [];

  constructor(dir: string, root: string) {
    this.root = root;
    this.file = join(dir, createHash("sha256").update(root).digest("hex") + ".json");
    if (existsSync(this.file)) {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      this.versions = data.versions;
    }
  }

  private save() {
    const temp = this.file + ".tmp";
    writeFileSync(temp, JSON.stringify({ versions: this.versions }), { mode: 0o600 });
    renameSync(temp, this.file);
  }

  private drafts(tasks: Draft[], topic?: Version["topic"]) {
    const linked = tasks.flatMap(task => task.delegationIds ?? []);
    if (new Set(linked).size !== linked.length || linked.some(id => this.owner(id))) throw new Error("Delegation already linked to a task");
    return tasks.map(({ title, request, delegationIds = [], decision }): Version => {
      const name = title?.trim() ? title : request;
      if (!name?.trim()) throw new Error("Provide a title or request for every task");
      return { taskId: randomUUID(), version: 1, title: name, request, closed: false, decision: decision || undefined,
        ...(topic && { topic }), at: Date.now(), delegationIds, receipts: [] };
    });
  }

  add(tasks: Draft[]) {
    const added = this.drafts(tasks);
    this.versions.push(...added);
    this.save();
    return added;
  }

  revise(input: TaskInput) {
    const { op, taskId, title, request, decision } = input;
    const last = this.versions.findLast(v => v.taskId === taskId);
    if (!last) throw new Error("Task not found. Use add for a new task");
    if (last.closed) throw new Error(last.cancelled ? "Task already cancelled" : "Task already closed");
    if (last.version !== input.expectedVersion) throw new Error("Version conflict. Current version is " + last.version);
    // 已关联到本任务的留在原来那一版。
    const delegationIds = [...new Set(input.delegationIds)].filter(id => this.owner(id)?.taskId !== taskId);
    if (delegationIds.some(id => this.owner(id))) throw new Error("Delegation already linked to a task");
    const closed = op !== "update";
    // 只接着保留直属搭档最新一次交回时仍未解决的问题。
    const waiting = last.decision ?? [...this.latestReceipts(last.receipts).values()].findLast(r => r.summary.decision)?.summary.decision;
    const next: Version = {
      taskId: last.taskId, version: last.version + 1, title: title ?? last.title, request: request ?? last.request,
      closed, ...(op === "cancel" && { cancelled: true }),
      decision: closed ? undefined : (decision ?? (delegationIds.length ? undefined : waiting)) || undefined,
      at: Date.now(), delegationIds, receipts: [],
    };
    this.versions.push(next);
    this.save();
    return next;
  }

  /** 话题交回时记下后续任务。再次交回时，之前记的还没动过的换成新的。重放同一次交回不重复记。 */
  handBack({ topicSessionId: sessionId, revision, tasks }: TopicResultItem) {
    const earlier = this.versions.filter(v => v.topic?.sessionId === sessionId);
    if (!tasks || earlier.some(v => v.topic!.revision >= revision)) return false;
    const latest = this.latest();
    // 主对话改过或结束的同一件事不再重记。话题自己撤回的以后还可以重新交回。
    const kept = earlier.filter(v => !latest.get(v.taskId)!.topic);
    const fresh = tasks.filter(t => !kept.some(v => v.title === t.title && v.request === t.request));
    const topic = { sessionId, revision };
    const replaced = earlier.filter(v => !v.closed && latest.get(v.taskId) === v).map(v =>
      ({ ...v, version: v.version + 1, closed: true, cancelled: true, decision: undefined, topic, at: Date.now() }));
    if (!replaced.length && !fresh.length) return false;
    // 旧任务的取消和新任务一起落盘，重启重放时不会缺一半。
    this.versions.push(...replaced, ...this.drafts(fresh, topic));
    this.save();
    return true;
  }

  owner(id: string) {
    return this.versions.find(v => v.delegationIds.includes(id));
  }

  closed(taskId: string) {
    return this.versions.some(v => v.taskId === taskId && v.closed);
  }

  // 结果交回后总管又改过或结束了任务，说明结果里要用户决定的事已经处理。
  handled(delegationId: string, endedAt = 0) {
    const owner = this.owner(delegationId);
    const now = owner && this.latest().get(owner.taskId)!;
    return !!now && now !== owner && (now.closed || now.at > endedAt);
  }

  // 每个任务的最新版本。
  latest() {
    return new Map(this.versions.map(v => [v.taskId, v]));
  }

  // 委派编号只在父会话内唯一，回执也可能乱序抵达。
  private latestReceipts(receipts: Receipt[]) {
    const latest = new Map<string, Receipt>();
    for (const receipt of receipts) {
      if (receipt.parentSessionId !== this.root) continue;
      const old = latest.get(receipt.delegationId);
      if (!old || receipt.revision > old.revision) latest.set(receipt.delegationId, receipt);
    }
    return latest;
  }

  // 每个任务取最新版本，附各版直属委派的当前状态和最近一次摘要。
  overview(delegations: Delegation[]) {
    return [...this.latest().values()].map(({ taskId, version, title, closed, cancelled, decision }) => {
      if (closed) return { taskId, version, title, closed, ...(cancelled && { cancelled }) };
      const versions = this.versions.filter(v => v.taskId === taskId);
      const receipts = this.latestReceipts(versions.flatMap(v => v.receipts));
      return { taskId, version, title, ...(decision && { decision }), delegations: versions.flatMap(v => v.delegationIds).map(delegationId => {
        const edge = delegations.find(d => d.parentSessionId === this.root && d.id === delegationId);
        const last = receipts.get(delegationId);
        return { delegationId, state: edge?.state, childSessionId: edge?.childSessionId,
          ...(last && { revision: last.revision, result: last.summary }) };
      }) };
    });
  }

  receive(branch: string, { id: delegationId, parentSessionId }: Delegation, receipt: DelegationReceipt) {
    const owner = this.owner(branch);
    if (!owner) return;
    const index = owner.receipts.findIndex(r => r.parentSessionId === parentSessionId &&
      r.delegationId === delegationId && r.revision === receipt.revision);
    const { text: _text, ...fields } = receipt;
    const entry = { delegationId, parentSessionId, ...fields, summary: receiptSummary(receipt) };
    if (index < 0) owner.receipts.push(entry);
    else if (receipt.deliveredToTurnId && !owner.receipts[index].deliveredToTurnId) owner.receipts[index] = entry;
    else return;
    this.save();
  }
}
