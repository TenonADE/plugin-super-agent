import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiptSummary, type Delegation, type DelegationReceipt, type ResultSummary } from "@tenonade/protocol";

export interface TaskInput {
  op: "upsert" | "close" | "list";
  taskId?: string;
  title?: string;
  request?: string;
  expectedVersion?: number;
  delegationIds?: string[];
  decision?: string;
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
  // 总管留给用户决定的事，只对这一版有效。
  decision?: string;
  at: number;
  delegationIds: string[];
  receipts: Receipt[];
}

export class Ledger {
  readonly file: string;
  readonly versions: Version[] = [];

  constructor(dir: string, root: string) {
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

  revise(input: TaskInput) {
    const taskId = input.taskId ?? randomUUID();
    const last = this.versions.findLast(v => v.taskId === taskId);
    if (last?.version !== input.expectedVersion || (!last && input.op === "close")) {
      throw new Error("Version conflict. Current version is " + (last?.version ?? "missing"));
    }
    if (last?.closed) throw new Error("Task already closed");
    const title = input.title ?? last?.title ?? input.request;
    if (!title?.trim()) throw new Error("Provide a title or request");
    // 已关联到本任务的留在原来那一版。
    const delegationIds = [...new Set(input.delegationIds)].filter(id => this.owner(id)?.taskId !== taskId);
    if (delegationIds.some(id => this.owner(id))) throw new Error("Delegation already linked to a task version");
    const next: Version = {
      taskId, version: (last?.version ?? 0) + 1, title, request: input.request ?? last?.request,
      closed: input.op === "close", decision: input.decision, at: Date.now(), delegationIds, receipts: [],
    };
    this.versions.push(next);
    this.save();
    return next;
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

  // 每个任务取最新版本，附各版直属委派的当前状态和最近一次摘要。
  overview(root: string, delegations: Delegation[]) {
    return [...this.latest().values()].map(({ taskId, version, title, closed, decision }) => {
      if (closed) return { taskId, version, title, closed };
      const versions = this.versions.filter(v => v.taskId === taskId);
      const receipts = versions.flatMap(v => v.receipts).filter(r => r.parentSessionId === root);
      return { taskId, version, title, ...(decision && { decision }), delegations: versions.flatMap(v => v.delegationIds).map(delegationId => {
        const edge = delegations.find(d => d.parentSessionId === root && d.id === delegationId);
        const last = receipts.filter(r => r.delegationId === delegationId).sort((a, b) => b.revision - a.revision)[0];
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
