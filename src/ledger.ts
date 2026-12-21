import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Delegation, DelegationReceipt } from "@tenonade/protocol";

export interface TaskInput {
  op: "upsert" | "close" | "list";
  taskId?: string;
  title?: string;
  request?: string;
  expectedVersion?: number;
  delegationIds?: string[];
}

interface Version {
  taskId: string;
  version: number;
  title: string;
  request?: string;
  closed: boolean;
  delegationIds: string[];
  receipts: (DelegationReceipt & { delegationId: string; parentSessionId: string })[];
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
    const delegationIds = [...new Set(input.delegationIds)];
    if (delegationIds.some(id => this.owner(id))) throw new Error("Delegation already linked to a task version");
    const next: Version = {
      taskId, version: (last?.version ?? 0) + 1, title, request: input.request ?? last?.request,
      closed: input.op === "close", delegationIds, receipts: [],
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

  receive(branch: string, { id: delegationId, parentSessionId }: Delegation, receipt: DelegationReceipt) {
    const owner = this.owner(branch);
    if (!owner) return;
    const index = owner.receipts.findIndex(r => r.parentSessionId === parentSessionId &&
      r.delegationId === delegationId && r.revision === receipt.revision);
    const entry = { delegationId, parentSessionId, ...receipt };
    if (index < 0) owner.receipts.push(entry);
    else if (receipt.deliveredToTurnId && !owner.receipts[index].deliveredToTurnId) owner.receipts[index] = entry;
    else return;
    this.save();
  }
}
