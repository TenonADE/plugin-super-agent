// 任务面板：一位总管的“等你决定”“未开始”“进行中”和“已结束”。只填 ID，电脑、项目和 Agent 的名称由客户端显示。
import { clipText, type Delegation, type DelegationPermissionMode } from "@tenonade/protocol";
import type { LocalizedText, PluginListView, PluginViewItem } from "@tenonade/protocol/plugin-rpc";
import type { Ledger } from "./ledger.ts";
import type { Queue } from "./queue.ts";
import type { Root } from "./root.ts";

const FINISHED_LIMIT = 50;

const status = {
  you: { status: { zh: "等你", en: "Needs you" }, tone: "waiting" },
  agent: { status: { zh: "等 Domo", en: "With Domo" } },
  domo: { status: { zh: "Domo 在处理", en: "Domo is on it" }, tone: "running" },
  returned: { status: { zh: "已交回", en: "Handed back" } },
  running: { status: { zh: "进行中", en: "In progress" }, tone: "running" },
  error: { status: { zh: "出错", en: "Error" }, tone: "error" },
  todo: { status: { zh: "未开始", en: "Not started" } },
  done: { status: { zh: "完成", en: "Done" }, tone: "success" },
  cancelled: { status: { zh: "已取消", en: "Cancelled" } },
} satisfies Record<string, Pick<PluginViewItem, "status" | "tone">>;

const modes: Record<DelegationPermissionMode, { zh: string; en: string }> = {
  "approval-required": { zh: "编辑前询问", en: "Ask before edits" },
  "auto-accept-edits": { zh: "接受编辑", en: "Accept edits" },
  auto: { zh: "自动", en: "Auto" },
  "full-access": { zh: "完全访问", en: "Full access" },
  "runtime-default": { zh: "跟随 Agent", en: "Follow agent" },
};

const pendingText = (kind: string): LocalizedText => kind === "approval" ? { zh: "有一项操作等你批准", en: "An action needs your approval" }
  : kind === "question" ? { zh: "有一个问题等你回答", en: "A question needs your answer" }
    : { zh: "任务停下来了，需要你处理", en: "The task stopped and needs you" };

const line = (text: string) => clipText(text.trim().split("\n", 1)[0].replaceAll("`", ""), 200);

function rows(root: string, queue: Queue, ledger?: Ledger, busy = false) {
  const delegations = queue.delegations();
  const needs: PluginViewItem[] = [];
  // 有事等用户的直属委派，包括它的下级在等。
  const waiting = new Set<string>();

  const name = (d: Delegation) => line(queue.card(d)?.task ?? "") || undefined;
  const label = (d: Delegation) => ledger?.owner(queue.branch(root, d) ?? "")?.title ?? name(d);
  const byChild = (sessionId: string) => delegations.find(d => d.childSessionId === sessionId);
  // 跨机委派的下级都在同一台目标机上。
  const peerOf = (d: Delegation | undefined): string | undefined => d && (d.targetPeerId ?? peerOf(byChild(d.parentSessionId)));
  const session = (sessionId: string, peerId?: string, itemId?: string) => ({ link: { type: "session" as const, sessionId, peerId, itemId } });
  const unreachable = (d: Delegation) => d.state === "unknown" || !!queue.tree?.incompleteDevices?.includes(d.deviceId);
  const place = (d: Delegation) => ({
    place: { peerId: peerOf(d), sessionId: d.childSessionId, projectId: d.projectId, runtimeId: d.runtimeId },
  });
  const need = (d: Delegation | undefined, item: Omit<PluginViewItem, "group" | "tone">) => {
    const branch = d && queue.branch(root, d);
    if (branch) waiting.add(branch);
    needs.push({ detail: d && label(d), ...(d && place(d)), ...item, group: "needs", tone: "waiting" });
  };

  for (const d of delegations) {
    const ask = d.permissionRequest;
    if (d.state !== "queued" || !ask || ask.decision) continue;
    const from = modes[ask.parentMode], to = modes[ask.requestedMode];
    need(d, {
      id: `permission/${d.parentSessionId}/${d.id}`,
      title: { zh: `是否允许使用“${to.zh}”权限？派出它的对话是“${from.zh}”`, en: `Allow “${to.en}” permission? The chat that started it has “${from.en}”` },
      // 其他电脑上的下级委派拿不到卡片，用委派 ID 定位。
      ...session(d.parentSessionId, peerOf(byChild(d.parentSessionId)), queue.card(d)?.id ?? d.id),
    });
  }
  for (const [sessionId, dialogs] of queue.dialogs) {
    // 话题本身的提问和审批留在话题内。
    if (!ledger && sessionId === root) continue;
    for (const item of dialogs.values()) {
      if (item.type === "approval" && item.reviewingSession) continue;
      const prompt = line(item.prompt);
      need(byChild(sessionId), {
        id: `${sessionId}/${item.id}`, updatedAt: item.startedAt, ...session(sessionId, undefined, item.id),
        title: item.type === "question" ? prompt || pendingText("question") : { zh: "是否批准：" + prompt, en: "Approve: " + prompt },
      });
    }
  }
  for (const { delegation: d, pending = [] } of queue.cards.values()) {
    if (unreachable(d)) continue;
    for (const ref of pending) {
      if (queue.dialogs.get(ref.sessionId)?.has(ref.itemId)) continue;
      const prompt = ref.approval && line(ref.approval.prompt);
      need(d, {
        id: `${ref.sessionId}/${ref.itemId}`, ...session(ref.sessionId, peerOf(d), ref.itemId),
        title: prompt ? { zh: "是否批准：" + prompt, en: "Approve: " + prompt } : pendingText(ref.kind),
      });
    }
  }

  const direct = delegations.filter(d => d.parentSessionId === root);
  if (ledger) for (const d of direct) {
    const card = queue.card(d);
    const decision = card?.receipt?.summary?.decision;
    if (!decision || !["reported", "completed"].includes(d.state)) continue;
    if (ledger.handled(d.id, card.endedAt)) continue;
    // 用户在总管对话里答复。
    const owner = ledger.owner(d.id);
    const id = "decision/" + d.id;
    need(d, { ...(owner ? { id: "task/" + owner.taskId + "/" + id, actions: ["cancel"] } : { id }),
      title: decision, updatedAt: card.endedAt, ...session(root) });
  }

  const tasks: PluginViewItem[] = [];
  const handoff = busy ? "domo" : "returned";
  const row = (d: Delegation, title: LocalizedText, version?: { closed: boolean; cancelled?: boolean; at: number; decision?: string }) => {
    const card = queue.card(d);
    const receipt = card?.receipt;
    const offline = unreachable(d) && !["completed", "reported", "cancelled", "failed"].includes(d.state);
    const state = d.state === "cancelled" || version?.cancelled ? "cancelled" : version?.closed ? "done"
      : waiting.has(d.id) || version?.decision ? "you"
        : d.state === "failed" || offline ? "error"
          : d.state === "completed" || d.state === "reported" ? version ? handoff : "done"
            : d.state === "awaiting_input" ? "agent" : "running";
    const item = {
      id: ledger ? "delegation/" + d.id : `topic/${root}/delegation/${d.id}`,
      title, ...status[state],
      updatedAt: Math.max(version?.at ?? 0, card?.startedAt ?? 0, card?.endedAt ?? 0) || undefined,
    };
    if (state === "domo") {
      tasks.push({ ...item, group: "tasks", ...session(root) });
      return;
    }
    const quota = d.childSessionId && queue.failures.get(d.childSessionId)?.kind === "quota_exhausted";
    const detail = state !== "error" ? receipt?.summary && line(receipt.summary.text)
      : offline ? { zh: "连不上这台电脑，重连后再核实是否需要你处理", en: "Can't reach this computer. Reconnect to check whether anything needs you." }
        : quota ? { zh: "额度用完了", en: "Usage limit reached" } : receipt?.reason ?? card?.reason;
    tasks.push({
      ...item, detail: detail || undefined, ...place(d),
      group: state === "done" || state === "cancelled" || state === "returned" ? "finished" : "tasks",
      ...(d.childSessionId ? session(d.childSessionId, d.targetPeerId) : session(root)),
    });
  };
  if (ledger) for (const version of ledger.latest().values()) {
    const { taskId, title, request, closed, cancelled, decision, at } = version;
    if (decision && !closed) {
      needs.push({ id: "task/" + taskId, title: decision, detail: title, updatedAt: at, group: "needs", tone: "waiting", actions: ["cancel"], ...session(root) });
    }
    // 返工后只看新派出的，旧的还在进行时才保留。
    const versions = ledger.versions.filter(v => v.taskId === taskId);
    const current = versions.findLast(v => v.delegationIds.length)?.delegationIds;
    const shown = direct.filter(d => current?.includes(d.id) || (versions.some(v => v.delegationIds.includes(d.id)) &&
      (waiting.has(d.id) || ["queued", "accepted", "running", "awaiting_input"].includes(d.state))));
    for (const d of shown) row(d, shown.length > 1 ? [title, name(d)].filter(Boolean).join(" · ") : title, version);
    if (!shown.length) {
      // 派过但读不到委派的不算未开始。
      const state = cancelled ? "cancelled" : closed ? "done" : decision ? "you" : current ? handoff : "todo";
      tasks.push({ id: "task/" + taskId, title, ...status[state], ...(state === "todo" && { detail: request && line(request) }), ...(!closed && { actions: ["cancel"] }),
        group: state === "todo" ? state : closed || state === "returned" ? "finished" : "tasks", updatedAt: at, ...session(root) });
    }
  }
  for (const d of direct) if (!ledger?.owner(d.id)) row(d, name(d) ?? { zh: "未命名任务", en: "Untitled task" });
  return { needs, tasks };
}

export function board({ binding, queue, ledger, topics, busy }: Root): PluginListView {
  const { needs, tasks } = rows(binding.sessionId, queue, ledger, busy);
  for (const [id, topic] of topics) {
    const items = rows(id, topic);
    needs.push(...items.needs);
    tasks.push(...items.tasks);
  }
  tasks.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const finished = tasks.filter(item => item.group === "finished").slice(0, FINISHED_LIMIT);
  return {
    type: "list",
    groups: [
      { id: "needs", title: { zh: "等你决定", en: "Needs your decision" }, empty: { zh: "没有需要你决定的事", en: "Nothing needs your decision" } },
      { id: "todo", title: { zh: "未开始", en: "Not started" } },
      { id: "tasks", title: { zh: "进行中", en: "In progress" }, empty: { zh: "没有正在进行的任务", en: "No tasks in progress" } },
      { id: "finished", title: { zh: "已结束", en: "Finished" }, collapsed: true },
    ],
    items: [...needs, ...tasks.filter(item => item.group === "todo"), ...tasks.filter(item => item.group === "tasks"), ...finished],
    badge: needs.length ? String(needs.length) : undefined,
  };
}
