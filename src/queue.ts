import type {
  Delegation, DelegationItem, DelegationTree, PluginViewItem, QuestionItem, SessionEvent, SessionItem,
  Snapshot, TurnError,
} from "@tenonade/protocol";
import type { Ledger } from "./ledger.ts";

const labels = ["等人", "阻塞或 unknown", "等 agent", "待核对"];
const waits = ["Waiting for user", "Blocked or unknown", "Waiting for agent", "Needs review"];
interface Row extends PluginViewItem { rank: number }

export function providerError(error: TurnError) {
  return error.kind !== "plugin" && error.kind !== "other";
}

export class Queue {
  readonly cards = new Map<string, DelegationItem>();
  readonly dialogs = new Map<string, Map<string, QuestionItem>>();
  readonly failures = new Map<string, TurnError>();
  readonly unavailable = new Map<string, string>();
  tree?: DelegationTree;

  snapshot({ sessionId, entities, items }: Snapshot) {
    this.unavailable.delete(sessionId);
    this.failures.delete(sessionId);
    this.dialogs.delete(sessionId);
    const turn = entities.filter(e => e.type === "Turn").at(-1);
    if (turn?.status === "failed") this.failures.set(sessionId, turn.error ?? { kind: "other" });
    for (const item of items) this.item(sessionId, item);
  }

  item(sessionId: string, item: SessionItem) {
    if (item.type === "delegation") this.cards.set(item.id, item);
    if (item.type === "question") {
      const dialogs = this.dialogs.get(sessionId) ?? new Map();
      if (item.status === "pending") dialogs.set(item.id, item);
      else dialogs.delete(item.id);
      this.dialogs.set(sessionId, dialogs);
    }
  }

  event(event: SessionEvent) {
    if (event.type === "ItemAdded" || event.type === "ItemUpdated") this.item(event.sessionId, event.item);
    else if (event.type === "TurnStarted") return this.failures.delete(event.sessionId);
    else if (event.type === "TurnEnded" && event.status === "failed") {
      this.failures.set(event.sessionId, event.error ?? { kind: "other" });
    } else return false;
    return true;
  }

  // delegationId 只在父会话中唯一。下级委派随根会话派出的那条边归属任务版本。
  branch(root: string, edge: Delegation) {
    let current: Delegation | undefined = edge;
    while (current && current.parentSessionId !== root) {
      const parent: string = current.parentSessionId;
      current = [...this.cards.values()].find(c => c.delegation.childSessionId === parent)?.delegation;
    }
    return current?.id;
  }

  rows(root: string, ledger: Ledger, human = false) {
    const rows: Row[] = [];
    const add = (rank: number, title: string, detail: string) =>
      rows.push({ rank, title: (human ? labels : waits)[rank] + " · " + title, detail: root + " · " + detail });
    for (const dialogs of this.dialogs.values()) {
      for (const item of dialogs.values()) {
        add(0, human ? "提问" : "Question", item.id + " " + [...item.prompt].slice(0, 160).join(""));
      }
    }
    for (const [id, reason] of this.unavailable) add(1, human ? "订阅中断" : "Subscription interrupted", id + " " + reason);
    for (const id of this.tree?.incompleteDevices ?? []) add(1, human ? "设备状态未知" : "Device status unknown", id);
    for (const [id, error] of this.failures) {
      add(1, error.kind, id + (error.retryAt ? " · retryAt " + error.retryAt : "") +
        (providerError(error) ? human ? " · 请先询问用户是否更换 provider 或 harness" :
          " · Ask the user before switching provider or harness" : ""));
    }
    const cards = [...this.cards.values()];
    for (const card of cards) {
      for (const ref of card.pending ?? []) {
        if (!this.dialogs.get(ref.sessionId)?.has(ref.itemId)) add(0, ref.kind, ref.deviceId + " " + ref.sessionId + " " + ref.itemId);
      }
    }
    for (const d of this.tree?.delegations ?? cards.map(c => c.delegation)) {
      const card = cards.find(c => c.delegation.parentSessionId === d.parentSessionId && c.delegation.id === d.id);
      const branch = this.branch(root, d);
      const owner = branch && ledger.owner(branch);
      const label = owner ? owner.title + " v" + owner.version : [...(card?.task || d.id)].slice(0, 80).join("");
      const ask = d.permissionRequest;
      if (d.state === "queued" && ask && !ask.decision) {
        add(0, label, [d.id, human ? "等待用户授权" : "User authorization required", ask.harness,
          ask.parentMode + " → " + ask.requestedMode].join(" "));
        continue;
      }
      if (d.state === "awaiting_input" && (card?.pending?.length ||
        (d.childSessionId && this.dialogs.get(d.childSessionId)?.size))) continue;
      if (d.childSessionId && this.failures.has(d.childSessionId)) continue;
      const rank = d.state === "awaiting_input" ? 0 : ["unknown", "failed", "cancelled"].includes(d.state) ? 1 :
        ["completed", "reported"].includes(d.state) ? 3 : 2;
      if (rank === 3 && owner && ledger.closed(owner.taskId)) continue;
      add(rank, label, [d.id, d.state, d.childSessionId, card?.reason].filter(Boolean).join(" "));
    }
    return rows;
  }
}
