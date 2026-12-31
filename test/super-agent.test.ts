import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ApprovalItem, Delegation, DelegationItem, Session, SessionEvent, SessionItem, Snapshot, TopicResultItem, Turn } from "@tenonade/protocol";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";
import { board } from "../src/board.ts";
import { Ledger } from "../src/ledger.ts";
import { Root } from "../src/root.ts";
import type { Command, Host } from "../src/rpc.ts";

test("清单只注入协调说明和 task，按宿主算法估算", () => {
  const manifest = decodePluginManifest(JSON.parse(readFileSync("tenon-plugin.json", "utf8")));
  const { instructions, tools } = manifest.contributes.session!;
  assert.deepEqual(tools!.map(t => t.name), ["task"]);
  assert.equal(manifest.contributes.coordinator, true);
  assert.deepEqual(manifest.contributes.panels!.map(p => [p.id, p.requires]), [["board", "session"]]);
  assert.deepEqual(manifest.contributes.actions!.map(a => [a.id, a.item]), [["cancel", true]]);
  assert.equal(manifest.contributes.sessionMessages, true);
  assert.doesNotMatch(JSON.stringify(manifest.contributes.session), /\p{Script=Han}/u);
  const estimate = (s: string) => Math.ceil([...s].length / 4);
  assert.equal(estimate(instructions!), 764);
  assert.equal(estimate(JSON.stringify(tools![0])), 319);
});

function dir(t: TestContext) {
  const path = mkdtempSync(".test-");
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function card(id: string, state: Delegation["state"], parent = "root", child = "child-" + id): DelegationItem {
  return {
    type: "delegation", id: parent + "/" + id, status: "running", task: id, notification: "after_turn",
    delegation: { type: "Delegation", id, rootSessionId: "root", parentSessionId: parent,
      childSessionId: child, depth: parent === "root" ? 1 : 2, deviceId: "local", runtimeId: "r",
      projectId: "p", state, revision: 1 },
  };
}

test("修订和结束都要核对版本，历史委派不可改挂，重启后按根隔离", t => {
  const path = dir(t);
  const ledger = new Ledger(path, "root");
  const [first] = ledger.add([{ title: "开发", delegationIds: ["d1"] }]);
  const taskId = first.taskId;
  assert.equal(first.version, 1);
  assert.throws(() => ledger.revise({ op: "update", taskId }), /Version conflict/);
  assert.throws(() => ledger.revise({ op: "close", taskId, expectedVersion: 2 }), /Version conflict/);
  assert.throws(() => ledger.add([{ title: "其他任务", delegationIds: ["d1"] }]), /already linked/);
  // 重复关联到同一任务时忽略，仍归原来那一版。
  const second = ledger.revise({ op: "update", taskId, expectedVersion: 1, request: "核对", delegationIds: ["d1", "d2"] });
  assert.equal(second.version, 2);
  assert.deepEqual(second.delegationIds, ["d2"]);
  assert.equal(ledger.owner("d1"), first);
  assert.throws(() => ledger.revise({ op: "update", taskId, expectedVersion: 1 }), /Version conflict/);
  ledger.revise({ op: "close", taskId, expectedVersion: 2 });
  assert.equal(new Ledger(path, "root").closed(taskId), true);
  assert.equal(new Ledger(path, "other").versions.length, 0);
});

async function setup(t: TestContext, items: SessionItem[] = [], path = dir(t), id = "root", tooLong = false) {
  const messages: (string | undefined)[][] = [];
  const entities: Snapshot["entities"] = [];
  const snapshots = new Map<string, SessionItem[]>([[id, items]]);
  const streams = new Map<string, (event: SessionEvent) => void>();
  const failures = new Map<string, (error: Error) => void>();
  const commands: Command[] = [];
  const changed: string[] = [];
  const host: Host = {
    changed(sessionId) { changed.push(sessionId); },
    async wake(...args) { messages.push(args); },
    read: (async (cmd: Command) => {
      commands.push(cmd);
      const { sessionId } = cmd;
      if (cmd.type === "GetSnapshot" && tooLong) throw new Error("Snapshot exceeds 1 MiB");
      if (cmd.type === "GetSnapshot") return {
        type: "Snapshot", sessionId, cursor: 1, entities: sessionId === id ? entities : [], items: snapshots.get(sessionId) ?? [],
      } satisfies Snapshot;
      if (cmd.type === "GetDelegationTree") return {
        type: "DelegationTree", rootSessionId: sessionId, rootDeviceId: "local", rootRuntimeId: "r",
        delegations: [...(sessionId === id ? root.queue : root.topics.get(sessionId)!).cards.values()].map(c => c.delegation),
      };
      return new Promise<unknown>((resolve, reject) => {
        streams.set(sessionId, event => resolve({ type: "StreamData", event }));
        failures.set(sessionId, reject);
      });
    }) as Host["read"],
  };
  const root = new Root(host, path, { sessionId: id });
  t.after(() => root.close());
  await setImmediate();
  async function emit(event: SessionEvent) {
    const next = streams.get(event.sessionId);
    assert.ok(next, "未订阅 " + event.sessionId);
    streams.delete(event.sessionId);
    next(event);
    await setImmediate();
  }
  async function fail(sessionId: string, message: string) {
    failures.get(sessionId)!(new Error(message));
    await setImmediate();
  }
  return { root, messages, snapshots, entities, commands, changed, emit, fail, path };
}

test("迟到、分帧和重复回执归旧版本，下级同名委派不串账", async t => {
  const a = card("a", "running"), b = card("b", "running");
  const { root, emit, messages, path } = await setup(t, [a, b]);
  const taskId = await add(root, { title: "旧版", delegationIds: ["a"] });
  await root.task({ op: "update", taskId, title: "新版", expectedVersion: 1, delegationIds: ["b"] });
  const nested = card("b", "completed", "child-a", "leaf");
  nested.receipt = { turnId: "turn", revision: 1, status: "completed", text: "下级" };
  await emit({ type: "ItemAdded", sessionId: "child-a", seq: 2, item: nested });
  const late = card("a", "completed");
  late.receipt = { turnId: "old", revision: 1, status: "completed", text: "", partial: true };
  await emit({ type: "ItemUpdated", sessionId: "root", seq: 2, item: late });
  await emit({ type: "ItemDelta", sessionId: "root", seq: 3, itemId: late.id, field: "result", delta: "旧版", endStatus: "completed" });
  await emit({ type: "ItemUpdated", sessionId: "root", seq: 4, item: { ...late, receipt: {
    turnId: "old", revision: 1, status: "completed", text: "旧版", deliveredToTurnId: "follow",
  } } });
  const versions = new Ledger(path, "root").versions;
  assert.deepEqual(versions[0].receipts.map(r => r.summary.text), ["下级", "旧版"]);
  assert.equal(versions[0].receipts[1].deliveredToTurnId, "follow");
  assert.deepEqual(versions[1].receipts, []);
  assert.deepEqual(messages, []);
  assert.deepEqual(JSON.parse(await root.task({ op: "list", taskId })).versions, versions);
  // 话题只读，改不动清单。
  assert.deepEqual(JSON.parse(await root.task({ op: "list", taskId }, true)).versions, versions);
  for (const op of ["add", "update", "close", "cancel"]) {
    await assert.rejects(root.task({ op, taskId, title: "话题", expectedVersion: 2 }, true), /only list tasks/);
  }
  assert.deepEqual(JSON.parse(await root.task({ op: "list", taskId })).versions, versions);
  assert.deepEqual(JSON.parse(await root.task({ op: "list" })).tasks, [{ taskId, version: 2, title: "新版", delegations: [
    { delegationId: "a", state: "completed", childSessionId: "child-a", revision: 1, result: { submitted: false, text: "旧版" } },
    { delegationId: "b", state: "running", childSessionId: "child-b" },
  ] }]);
});

test("快照先到的回执在记账时补挂，任务结束移出待核对", async t => {
  const item = card("a", "completed");
  item.receipt = { turnId: "t", revision: 1, status: "completed", text: "完成" };
  const { root } = await setup(t, [item]);
  const [saved] = JSON.parse(await root.task({ op: "add", tasks: [{ title: "测试", delegationIds: ["a"] }] }));
  assert.equal(saved.receipts[0].summary.text, "完成");
  await root.task({ op: "close", taskId: saved.taskId, expectedVersion: 1 });
  assert.deepEqual(JSON.parse(await root.task({ op: "list" })), {
    tasks: [{ taskId: saved.taskId, version: 2, title: "测试", closed: true }], attention: [] });
});

test("列表只带最新摘要，账本不存回复全文，历史按任务另取", async t => {
  const { root, emit, path } = await setup(t, [card("a", "running")]);
  const taskId = await add(root, { title: "测试", request: "要求原文", delegationIds: ["a"] });
  for (const revision of [1, 2]) {
    const item = card("a", "completed");
    item.receipt = { turnId: "t" + revision, revision, status: "completed", text: "全文".repeat(50_000),
      ...(revision === 2 && { summary: { submitted: true, outcome: "partial", text: "第二次", openIssues: ["缺测试"], decision: "是否继续" } }) };
    await emit({ type: "ItemUpdated", sessionId: "root", seq: revision + 1, item });
  }
  const text = await root.task({ op: "list" });
  assert.ok(text.length < 1000);
  assert.doesNotMatch(text, /要求原文/);
  assert.deepEqual(JSON.parse(text).tasks[0].delegations, [{ delegationId: "a", state: "completed", childSessionId: "child-a", revision: 2,
    result: { submitted: true, outcome: "partial", text: "第二次", openIssues: ["缺测试"], decision: "是否继续" } }]);
  const [version] = JSON.parse(await root.task({ op: "list", taskId })).versions;
  assert.equal(version.request, "要求原文");
  assert.deepEqual(version.receipts.map((r: { revision: number }) => r.revision), [1, 2]);
  assert.equal(version.receipts[0].summary.text.length, 1200);
  assert.ok(readFileSync(new Ledger(path, "root").file, "utf8").length < 5000);
});

test("队列按等人、阻塞、等 agent、待核对排序，合并远端引用并展示额度错误", async t => {
  const remote = card("remote", "awaiting_input");
  Object.assign(remote.delegation, { deviceId: "other", targetPeerId: "peer" });
  remote.pending = [{ deviceId: "other", sessionId: "remote", itemId: "q", turnId: "t", kind: "question", status: "pending" }];
  const { root, commands, emit, messages } = await setup(t, [
    card("done", "completed"), card("active", "running"), card("failed", "failed"),
    card("input", "awaiting_input"), card("lost", "unknown"), remote,
  ]);
  await emit({ type: "TurnEnded", sessionId: "child-failed", seq: 2, status: "failed", turnId: "t",
    error: { kind: "quota_exhausted", retryAt: 123 } });
  await emit({ type: "ItemAdded", sessionId: "child-input", seq: 2, item: { type: "question", id: "q",
    turnId: "t", parentItemId: "p", status: "pending", prompt: "确认？", options: [], multiSelect: false,
    allowFreeText: true, secret: false } });
  const { attention } = JSON.parse(await root.task({ op: "list" }));
  assert.deepEqual(attention.map((i: { rank: number }) => i.rank), [0, 0, 1, 1, 2, 3]);
  assert.match(JSON.stringify(attention), /quota_exhausted.*123.*Ask the user/);
  assert.ok(!commands.some(c => c.sessionId === "child-remote"));
  assert.deepEqual(messages, []);
});

test("只提醒持续 unknown 的委派和间接委派服务故障，快照重建不重复唤醒", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { messages, emit, snapshots, commands } = await setup(t, [card("a", "running")]);
  const lost = card("a", "unknown");
  for (const seq of [2, 3]) await emit({ type: "ItemUpdated", sessionId: "root", seq, item: lost });
  snapshots.set("root", [lost]);
  await emit({ type: "SnapshotRequired", sessionId: "root", seq: 4 });
  t.mock.timers.tick(60_000);
  assert.deepEqual(messages.map(([, , id]) => id), ["a"]);
  assert.ok(commands.some(c => c.type === "Subscribe" && c.cursor === 3));
  await emit({ type: "ItemAdded", sessionId: "child-a", seq: 2, item: card("nested", "running", "child-a") });
  await emit({ type: "TurnEnded", sessionId: "child-nested", seq: 2, status: "failed", turnId: "t", error: { kind: "overloaded" } });
  assert.deepEqual(messages.map(([id]) => id), ["root", "root"]);
  assert.doesNotMatch(JSON.stringify(messages), /\p{Script=Han}/u);
  assert.match(messages[1][1]!, /overloaded.*Ask the user/);
});

test("宽限期内恢复联系就不提醒，重启后仍 unknown 的直属委派补提醒", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recovered = await setup(t, [card("a", "running")]);
  await recovered.emit({ type: "ItemUpdated", sessionId: "root", seq: 2, item: card("a", "unknown") });
  t.mock.timers.tick(59_000);
  await recovered.emit({ type: "ItemUpdated", sessionId: "root", seq: 3, item: card("a", "completed") });
  const quiet = card("quiet", "unknown");
  quiet.notification = "none";
  const restarted = await setup(t, [card("a", "unknown"), quiet]);
  t.mock.timers.tick(60_000);
  assert.deepEqual(recovered.messages, []);
  assert.deepEqual(restarted.messages.map(([, , id]) => id), ["a"]);
});

test("模型可见的待办使用英文，保留用户任务原文", async t => {
  const { root, emit } = await setup(t, [card("a", "running")]);
  await emit({ type: "TurnEnded", sessionId: "child-a", seq: 2, turnId: "t", status: "failed",
    error: { kind: "quota_exhausted" } });
  const before = await root.task({ op: "list" });
  assert.match(before, /Blocked or unknown.*Ask the user/);
  assert.doesNotMatch(before, /\p{Script=Han}/u);
  const request = "  用户原文\n请核对结果。\n";
  await add(root, { title: "测试", request, delegationIds: ["a"] });
  const { tasks: [{ taskId }] } = JSON.parse(await root.task({ op: "list" }));
  assert.equal(JSON.parse(await root.task({ op: "list", taskId })).versions[0].request, request);
});

test("创建高权限子会话要等人授权", async t => {
  const pending = card("pi", "queued");
  delete pending.delegation.childSessionId;
  pending.delegation.permissionRequest = { parentMode: "auto", requestedMode: "full-access", harness: "pi" };
  const { root } = await setup(t, [pending]);
  const rows = root.queue.rows("root", root.ledger);
  assert.equal(rows[0].rank, 0);
  assert.match(rows[0].detail!, /User authorization required pi auto → full-access/);
  pending.delegation.permissionRequest.decision = "allowOnce";
  assert.equal(root.queue.rows("root", root.ledger)[0].rank, 2);
});

test("换上下文时只带未完成的任务，最近改动在前，附委派状态和最新摘要", async t => {
  const done = { ...card("d1", "completed"), receipt: { revision: 1, status: "completed", text: "full",
    summary: { submitted: true, outcome: "partial", text: "half done", openIssues: ["no tests"], decision: "Ship it?" } } } as DelegationItem;
  const { root } = await setup(t, [done, card("d2", "running")]);
  assert.deepEqual((await root.context(4000)).entries, []);
  const a = await add(root, { title: "First", delegationIds: ["d1", "d2"] });
  const closed = await add(root, { title: "Closed" });
  await root.task({ op: "close", taskId: closed, expectedVersion: 1 });
  const b = await add(root, { title: "Second" });
  const { title, entries, omitted } = await root.context(4000);
  assert.deepEqual([title, omitted], ["Open tasks", 0]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0], `Second (taskId ${b}, version 1)\nnot started`);
  assert.match(entries[1].replace(a, "a"), /^First \(taskId a, version 1\)\ndelegation d1: completed, session child-d1\npartial: half done\nopen issue: no tests\nuser decision needed: Ship it\?\ndelegation d2: running/);
  // 用户答复后总管修订了任务，旧决定不再带上，新留的决定要带上。
  await root.task({ op: "update", taskId: a, expectedVersion: 1, decision: "Which channel?" });
  const [revised] = (await root.context(4000)).entries;
  assert.match(revised.replace(a, "a"), /^First \(taskId a, version 2\)\nuser decision needed: Which channel\?\n/);
  assert.doesNotMatch(revised, /Ship it/);
});

test("换上下文时带最新一版的要求，过长时截断并注明怎么查，不挤掉其他任务", async t => {
  const { root } = await setup(t);
  const a = await add(root, { title: "Login", request: "old limits" });
  await root.task({ op: "update", taskId: a, expectedVersion: 1, request: "Keep the API stable.\nTests must pass." });
  await root.task({ op: "update", taskId: a, expectedVersion: 2, delegationIds: ["d1"] });
  const long = await add(root, { request: "限".repeat(5000), title: "Long" });
  const bare = await add(root, { request: "Only a request" });
  const { entries, more } = await root.context(3000);
  assert.equal(entries[0], `Only a request (taskId ${bare}, version 1)\nnot started`);
  assert.equal(entries[1], `Long (taskId ${long}, version 1)\nrequest: ${"限".repeat(500)} [truncated, use task list with taskId ${long}]\nnot started`);
  assert.match(entries[2].replace(a, "a"), /^Login \(taskId a, version 3\)\nrequest: Keep the API stable\.\nTests must pass\.\ndelegation d1: unknown$/);
  assert.match(more, /taskId/);
});

/** 新建一个任务，返回编号。 */
async function add(root: Root, task: object): Promise<string> {
  return JSON.parse(await root.task({ op: "add", tasks: [task] } as never))[0].taskId;
}

const approval = (id: string, reviewingSession?: string): ApprovalItem => ({ type: "approval", id, turnId: "t", parentItemId: "p", status: "pending",
  prompt: "运行 `pnpm migrate`", options: ["allowOnce", "deny"], startedAt: 5, reviewingSession });

/** 面板里一段的各行：标题、状态、说明。 */
function section(root: Root, group: string) {
  return board(root).items.filter(item => item.group === group).map(({ title, status, detail }) =>
    [title, status, detail].map(text => typeof text === "object" ? text.zh : text));
}

const turn: Turn = { type: "Turn", id: "follow", runId: "run", text: "", config: {}, status: "running" };
const session: Session = { type: "Session", id: "root", projectId: "p", runtimeId: "r", kind: "main",
  readOnly: false, canDelegate: true, config: {} };

test("搭档交回后跟随 Domo 开工和停下，保留台账与模型待办", async t => {
  const review = card("review", "completed");
  review.receipt = { turnId: "check", revision: 1, status: "completed", text: "",
    summary: { submitted: true, text: "审查通过" } };
  Object.assign(review.delegation, { targetPeerId: "peer", deviceId: "other" });
  const { root, emit, changed } = await setup(t, [review]);
  const x = await add(root, { title: "登录", delegationIds: ["review"] });
  const list = await root.task({ op: "list" });
  assert.deepEqual(section(root, "tasks"), []);
  const [idle] = board(root).items;
  assert.equal(idle.group, "finished");
  assert.deepEqual(idle.status, { zh: "已交回", en: "Handed back" });
  assert.equal(idle.detail, "审查通过");
  assert.deepEqual(idle.link, { type: "session", sessionId: "child-review", peerId: "peer", itemId: undefined });
  assert.equal(idle.place?.runtimeId, "r");

  changed.length = 0;
  await emit({ type: "TurnStarted", sessionId: "root", seq: 2, turn });
  const [busy] = board(root).items;
  assert.equal(busy.group, "tasks");
  assert.deepEqual(busy.status, { zh: "Domo 在处理", en: "Domo is on it" });
  assert.equal(busy.tone, "running");
  assert.deepEqual(busy.link, { type: "session", sessionId: "root", peerId: undefined, itemId: undefined });
  assert.equal(busy.detail, undefined);
  assert.equal(busy.place, undefined);
  await emit({ type: "TurnEnded", sessionId: "root", seq: 3, turnId: turn.id, status: "completed" });
  assert.deepEqual(changed, ["root", "root"]);
  assert.deepEqual(board(root).items, [idle]);
  assert.equal(await root.task({ op: "list" }), list);
  await emit({ type: "ItemAdded", sessionId: "root", seq: 4, item: card("next", "running") });
  await root.task({ op: "update", taskId: x, expectedVersion: 1, delegationIds: ["next"] });
  await root.refresh();
  assert.deepEqual(section(root, "tasks"), [["登录", "进行中", undefined]]);
  assert.deepEqual(section(root, "finished"), []);
});

test("没派发的任务一直列在未开始，和 Domo 忙不忙无关，仍优先等用户决定", async t => {
  const { root, entities, emit } = await setup(t);
  await add(root, { title: "整理", request: "按项目归类\n先列清单" });
  await add(root, { title: "发布", decision: "发布吗？" });
  entities.push({ ...session, background: true });
  await emit({ type: "SnapshotRequired", sessionId: "root", seq: 2 });
  assert.deepEqual(section(root, "tasks"), [["发布", "等你", undefined]]);
  assert.deepEqual(section(root, "todo"), [["整理", "未开始", "按项目归类"]]);
  assert.equal(board(root).badge, "1");
  await emit({ type: "SessionUpdated", sessionId: "root", seq: 3, session });
  assert.deepEqual(section(root, "todo"), [["整理", "未开始", "按项目归类"]]);
  assert.deepEqual(section(root, "finished"), []);
});

test("从头重放时只跟踪主对话的轮次和后台工作", async t => {
  const { root, emit, changed } = await setup(t, [], dir(t), "root", true);
  await add(root, { title: "登录", delegationIds: ["review"] });
  await emit({ type: "ItemAdded", sessionId: "root", seq: 1, item: card("review", "reported") });
  await emit({ type: "TurnStarted", sessionId: "root", seq: 2, turn });
  assert.deepEqual(section(root, "tasks"), [["登录", "Domo 在处理", undefined]]);
  await emit({ type: "SessionUpdated", sessionId: "root", seq: 3, session: { ...session, background: true } });
  await emit({ type: "TurnEnded", sessionId: "root", seq: 4, turnId: turn.id, status: "completed" });
  assert.deepEqual(section(root, "tasks"), [["登录", "Domo 在处理", undefined]]);
  await emit({ type: "TurnStarted", sessionId: "child-review", seq: 1, turn });
  changed.length = 0;
  await emit({ type: "SessionUpdated", sessionId: "root", seq: 5, session });
  assert.deepEqual(changed, ["root"]);
  assert.deepEqual(section(root, "finished"), [["登录", "已交回", undefined]]);
});

test("话题或主对话开工时，已完成的话题委派和未记账的委派仍显示完成", async t => {
  const { root, snapshots, emit } = await setup(t, [card("loose", "completed")]);
  snapshots.set("topic", [card("review", "completed", "topic")]);
  root.addTopic("topic");
  await setImmediate();
  await root.refresh();
  await emit({ type: "TurnStarted", sessionId: "topic", seq: 2, turn });
  await emit({ type: "TurnStarted", sessionId: "root", seq: 2, turn });
  assert.deepEqual(section(root, "tasks"), []);
  assert.deepEqual(section(root, "finished"), [["loose", "完成", undefined], ["review", "完成", undefined]]);
});

test("两个总管共用数据目录，任务面板各看各的，状态变化只通知自己", async t => {
  const first = await setup(t, [card("a", "running")]);
  const other = card("b", "completed", "other");
  other.receipt = { turnId: "t", revision: 1, status: "completed", text: "", summary: { submitted: true, outcome: "partial", text: "写完了", decision: "要不要发布？" } };
  const second = await setup(t, [other], first.path, "other");
  await add(first.root, { title: "登录", delegationIds: ["a"] });
  await add(second.root, { title: "导出", delegationIds: ["b"] });
  await Promise.all([first.root.refresh(), second.root.refresh()]);
  assert.deepEqual(section(first.root, "tasks"), [["登录", "进行中", undefined]]);
  assert.deepEqual([section(first.root, "needs"), board(first.root).badge], [[], undefined]);
  assert.deepEqual(section(second.root, "needs"), [["要不要发布？", undefined, "导出"]]);
  assert.deepEqual(section(second.root, "tasks"), [["导出", "等你", "写完了"]]);
  assert.equal(board(second.root).badge, "1");
  first.changed.length = second.changed.length = 0;
  await first.emit({ type: "ItemUpdated", sessionId: "root", seq: 2, item: card("a", "failed") });
  assert.deepEqual([first.changed, second.changed], [["root"], []]);
  await first.root.refresh();
  assert.deepEqual(section(first.root, "tasks").map(row => row[1]), ["出错"]);
});

test("主对话和两个话题的同名委派各自显示，已归档话题的任务也能从快照恢复", async t => {
  const { root, snapshots, emit, changed } = await setup(t, [card("a", "running")]);
  await add(root, { title: "主任务", delegationIds: ["a"] });
  snapshots.set("archived", [{ ...card("a", "completed", "archived", "old"), task: "旧任务" }]);
  root.addTopic("archived");
  root.addTopic("topic");
  await setImmediate();
  await root.refresh();
  changed.length = 0;
  await emit({ type: "ItemAdded", sessionId: "topic", seq: 2,
    item: { ...card("a", "running", "topic", "new"), task: "新任务" } });
  assert.deepEqual([...new Set(changed)], ["root"]);
  await root.refresh();
  const { items } = board(root);
  assert.equal(new Set(items.map(i => i.id)).size, 3);
  assert.equal(items[0].id, "delegation/a");
  assert.deepEqual(items.map(i => [i.title, i.group, i.link?.type === "session" && i.link.sessionId]), [
    ["主任务", "tasks", "child-a"], ["新任务", "tasks", "new"], ["旧任务", "finished", "old"],
  ]);
});

test("话题任务的授权回到话题，提问和审批打开任务卡片，处理后移出等你决定", async t => {
  const { root, snapshots, emit } = await setup(t, [card("a", "running")]);
  const ask = card("a", "queued", "topic");
  delete ask.delegation.childSessionId;
  ask.delegation.permissionRequest = { parentMode: "auto", requestedMode: "full-access", harness: "pi" };
  snapshots.set("topic", [ask, approval("own"), {
    type: "subagent", id: "native", turnId: "t", status: "running", childSessionId: "explore", task: "话题内探索",
  }]);
  snapshots.set("explore", [approval("native-approval")]);
  root.addTopic("topic");
  await setImmediate();
  await root.refresh();
  assert.deepEqual(board(root).items.map(({ group, link }) => link?.type === "session" && [group, link.sessionId, link.itemId]), [
    ["needs", "topic", ask.id], ["tasks", "child-a", undefined], ["tasks", "topic", undefined],
  ]);
  assert.deepEqual(section(root, "tasks").map(row => row[1]), ["进行中", "等你"]);
  await emit({ type: "ItemUpdated", sessionId: "topic", seq: 2, item: card("a", "running", "topic", "work") });
  await root.refresh();
  assert.equal(board(root).badge, undefined);
  const question = { type: "question", id: "q", turnId: "t", parentItemId: "p", status: "pending",
    prompt: "确认？", options: [], multiSelect: false, allowFreeText: true, secret: false } satisfies SessionItem;
  const action = approval("ap");
  await emit({ type: "ItemAdded", sessionId: "work", seq: 2, item: question });
  await emit({ type: "ItemAdded", sessionId: "work", seq: 3, item: action });
  assert.equal(board(root).badge, "2");
  assert.deepEqual(board(root).items.filter(i => i.group === "needs").map(i => i.link), [
    { type: "session", sessionId: "work", peerId: undefined, itemId: "q" },
    { type: "session", sessionId: "work", peerId: undefined, itemId: "ap" },
  ]);
  await emit({ type: "ItemUpdated", sessionId: "work", seq: 4, item: { ...question, status: "answered" } });
  assert.equal(board(root).badge, "1");
  await emit({ type: "ItemUpdated", sessionId: "work", seq: 5, item: { ...action, status: "answered" } });
  assert.equal(board(root).badge, undefined);
});

test("话题任务失败、失联和交回结果只更新面板，不唤醒主对话或改变模型看到的任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { root, snapshots, emit, messages } = await setup(t, [card("a", "running")]);
  await add(root, { title: "主任务", delegationIds: ["a"] });
  const list = await root.task({ op: "list" });
  const context = await root.context(4000);
  snapshots.set("topic", [card("a", "unknown", "topic", "work")]);
  root.addTopic("topic");
  await setImmediate();
  t.mock.timers.tick(60_000);
  await emit({ type: "TurnEnded", sessionId: "work", seq: 2, status: "failed", turnId: "t", error: { kind: "overloaded" } });
  await emit({ type: "ItemUpdated", sessionId: "topic", seq: 2, item: card("a", "failed", "topic", "work") });
  await emit({ type: "ItemUpdated", sessionId: "topic", seq: 3, item: card("a", "unknown", "topic", "work") });
  t.mock.timers.tick(60_000);
  assert.equal(await root.task({ op: "list" }), list);
  const done = card("a", "completed", "topic", "work");
  done.receipt = { turnId: "t", revision: 1, status: "completed", text: "话题结果" };
  await emit({ type: "ItemUpdated", sessionId: "topic", seq: 4, item: done });
  await root.refresh();
  assert.equal(section(root, "finished").length, 1);
  assert.deepEqual(messages, []);
  assert.deepEqual(root.ledger.versions[0].receipts, []);
  assert.equal(await root.task({ op: "list" }), list);
  assert.deepEqual(await root.context(4000), context);
});

test("话题重复绑定和刷新只订阅一次，解绑后停止读取", async t => {
  const { root, snapshots, commands, fail, path } = await setup(t);
  snapshots.set("topic", [card("a", "running", "topic")]);
  root.addTopic("topic");
  root.addTopic("topic");
  await setImmediate();
  await root.refresh();
  await root.refresh();
  assert.deepEqual(commands.filter(c => c.type === "Subscribe").map(c => c.sessionId), ["root", "topic", "child-a"]);
  assert.equal(board(root).items.length, 1);
  await fail("topic", "Session outside plugin scope");
  assert.equal(root.stop.signal.aborted, true);

  const rebound = await setup(t, [], path);
  rebound.snapshots.set("topic", snapshots.get("topic")!);
  rebound.snapshots.set("child-a", [approval("ap")]);
  rebound.root.addTopic("topic");
  rebound.root.addTopic("topic");
  await setImmediate();
  await rebound.root.refresh();
  assert.deepEqual(rebound.commands.filter(c => c.type === "Subscribe").map(c => c.sessionId), ["root", "topic", "child-a"]);
  assert.deepEqual(board(rebound.root).items.map(i => i.group), ["needs", "tasks"]);
});

test("任务面板列出各种等用户的事，点开到能处理的会话，上级判断中的审批不算", async t => {
  const asking = card("ask", "queued");
  delete asking.delegation.childSessionId;
  asking.delegation.permissionRequest = { parentMode: "auto", requestedMode: "full-access", harness: "pi" };
  const remote = card("remote", "awaiting_input");
  Object.assign(remote.delegation, { deviceId: "other", targetPeerId: "peer" });
  remote.pending = [{ deviceId: "other", sessionId: "child-remote", itemId: "q", turnId: "t", kind: "question", status: "pending" }];
  const { root, emit } = await setup(t, [asking, remote, card("local", "awaiting_input"), card("lost", "unknown"), approval("own")]);
  await root.refresh();
  await emit({ type: "ItemAdded", sessionId: "child-local", seq: 2, item: approval("ap", "root") });
  assert.deepEqual(section(root, "tasks").find(row => row[0] === "local"), ["local", "等 Domo", undefined]);
  await emit({ type: "ItemUpdated", sessionId: "child-local", seq: 3, item: approval("ap") });
  const view = board(root);
  const needs = view.items.filter(item => item.group === "needs");
  assert.deepEqual(needs.map(item => item.link), [
    { type: "session", sessionId: "root", peerId: undefined, itemId: asking.id }, { type: "session", sessionId: "root", peerId: undefined, itemId: "own" },
    { type: "session", sessionId: "child-local", peerId: undefined, itemId: "ap" }, { type: "session", sessionId: "child-remote", peerId: "peer", itemId: "q" },
  ]);
  assert.equal(view.badge, "4");
  assert.deepEqual(Object.fromEntries(section(root, "tasks").map(row => [row[0], row[1]])), { ask: "等你", remote: "等你", local: "等你", lost: "出错" });
  // 内部说法不出现在显示的文字里。
  for (const { title, detail, status } of view.items) assert.doesNotMatch(JSON.stringify([title, detail, status]), /child-|root|awaiting_input|unknown|\bpi\b/);
});

test("等你决定保留多行提问、审批和远端审批预览的完整文字", async t => {
  const prompt = "核对发布清单\n" + "检查升级步骤。".repeat(32) + "\n是否运行 `pnpm migrate`？";
  const remote = card("remote", "awaiting_input");
  Object.assign(remote.delegation, { deviceId: "other", targetPeerId: "peer" });
  remote.pending = [{ deviceId: "other", sessionId: "child-remote", itemId: "ap", turnId: "t", kind: "approval", status: "pending",
    approval: { prompt, options: ["allowOnce", "deny"], tool: { kind: "execute", title: "迁移", inputSummary: "pnpm migrate" } } }];
  const { root } = await setup(t, [
    { type: "question", id: "q", turnId: "t", parentItemId: "p", status: "pending", prompt, options: [], multiSelect: false, allowFreeText: true, secret: false },
    { ...approval("own"), prompt }, remote,
  ]);
  await root.refresh();
  assert.deepEqual(section(root, "needs").map(row => row[0]), [prompt, "是否批准：" + prompt, "是否批准：" + prompt]);
});

test("失联后缓存的审批和提问不算待办，重连后按当前状态计数", async t => {
  const remote = card("remote", "awaiting_input");
  Object.assign(remote.delegation, { deviceId: "other", targetPeerId: "peer" });
  remote.pending = (["approval", "question"] as const).map(kind => ({
    deviceId: "other", sessionId: "child-remote", itemId: kind, turnId: "t", kind, status: "pending",
  }));
  const { root } = await setup(t, [remote]);
  await root.refresh();
  assert.equal(board(root).badge, "2");
  root.queue.tree!.incompleteDevices = ["other"];
  assert.equal(board(root).badge, undefined);
  assert.match(String(section(root, "tasks")[0][2]), /连不上.*重连后再核实/);
  delete root.queue.tree!.incompleteDevices;
  remote.delegation.state = "unknown";
  assert.deepEqual(section(root, "needs"), []);
  remote.delegation.state = "awaiting_input";
  remote.pending.pop();
  assert.equal(board(root).badge, "1");
});

test("总管留给用户的决定在派出或清除后消失，结束的任务收到最后，返工只列新派出的", async t => {
  const old = card("a", "completed");
  const { root } = await setup(t, [old, card("b", "running"), card("c", "completed"), card("loose", "cancelled")]);
  const x = await add(root, { title: "登录", delegationIds: ["a"] });
  await root.task({ op: "update", taskId: x, title: "登录", expectedVersion: 1, delegationIds: ["b"], decision: "用短信还是邮箱？" });
  const y = await add(root, { title: "发布说明", delegationIds: ["c"] });
  await root.refresh();
  assert.deepEqual(section(root, "needs"), [["用短信还是邮箱？", undefined, "登录"]]);
  assert.match(await root.task({ op: "list" }), /用短信还是邮箱/);
  assert.deepEqual(section(root, "tasks"), [["登录", "等你", undefined]]);
  assert.deepEqual(section(root, "finished")[0], ["发布说明", "已交回", undefined]);
  await root.task({ op: "update", taskId: x, expectedVersion: 2, decision: "" });
  await root.task({ op: "close", taskId: y, expectedVersion: 1 });
  assert.deepEqual(section(root, "needs"), []);
  assert.deepEqual(section(root, "tasks"), [["登录", "进行中", undefined]]);
  assert.deepEqual(section(root, "finished"), [["发布说明", "完成", undefined], ["loose", "已取消", undefined]]);
});

test("历史太长没有快照时从头重放，仍能列出待办，旧失败不再提醒", async t => {
  const { root, commands, messages, emit } = await setup(t, [], dir(t), "root", true);
  assert.deepEqual(commands.at(-1), { type: "Subscribe", sessionId: "root", cursor: 0 });
  await emit({ type: "ItemAdded", sessionId: "root", seq: 1, item: card("a", "running") });
  await emit({ type: "ItemAdded", sessionId: "root", seq: 2, item: approval("own") });
  await emit({ type: "ItemAdded", sessionId: "child-a", seq: 1, item: card("nested", "running", "child-a") });
  const failed = { type: "TurnEnded", sessionId: "child-nested", turnId: "t", status: "failed", error: { kind: "overloaded" } } as const;
  await emit({ ...failed, seq: 1, endedAt: 1 });
  assert.deepEqual(messages, []);
  await emit({ ...failed, seq: 2, endedAt: Date.now() + 1000 });
  assert.equal(messages.length, 1);
  assert.equal(board(root).badge, "1");
});

test("其他电脑上的下级委派要授权时，用委派 ID 定位", async t => {
  const remote = card("remote", "running");
  Object.assign(remote.delegation, { deviceId: "other", targetPeerId: "peer" });
  const { root } = await setup(t, [remote]);
  await root.refresh();
  const { delegation } = card("inner", "queued", "child-remote");
  delete delegation.childSessionId;
  root.queue.tree!.delegations.push({ ...delegation, deviceId: "other",
    permissionRequest: { parentMode: "auto", requestedMode: "full-access", harness: "pi" } });
  assert.deepEqual(board(root).items[0].link, { type: "session", sessionId: "child-remote", peerId: "peer", itemId: "inner" });
});

test("读取中断后自动重新订阅，恢复时面板跟着更新", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { root, changed, fail } = await setup(t, [card("a", "running")]);
  changed.length = 0;
  await fail("child-a", "Store busy");
  assert.equal(root.queue.unavailable.get("child-a"), "Store busy");
  assert.deepEqual(changed, ["root"]);
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(root.queue.unavailable.size, 0);
  assert.deepEqual(changed, ["root", "root"]);
});

test("一次提的几件事都列出来，用户岔开话题、只改要求时待决定不丢", async t => {
  const { root } = await setup(t);
  const [update] = JSON.parse(await root.task({ op: "add", tasks: [
    { title: "自动更新", request: "从 GitHub 更新", decision: "方案可以开工吗？" }, { title: "用量缓存", request: "缓存" },
    { title: "相册花屏", request: "修复" }, { title: "顶部空白", request: "去掉" }] }));
  assert.deepEqual(section(root, "todo").map(([title]) => title).sort(), ["用量缓存", "相册花屏", "顶部空白"].sort());
  await root.task({ op: "update", taskId: update.taskId, expectedVersion: 1, request: "从 GitHub 更新，图标用新版" });
  assert.deepEqual(section(root, "needs"), [["方案可以开工吗？", undefined, "自动更新"]]);
  await root.task({ op: "update", taskId: update.taskId, expectedVersion: 2, delegationIds: ["d"] });
  assert.deepEqual(section(root, "needs"), []);
});

test("搭档交回的待决定，Domo 只改要求时接着留", async t => {
  const done = card("a", "completed");
  done.endedAt = 1;
  done.receipt = { turnId: "t", revision: 1, status: "completed", text: "", summary: { submitted: true, text: "做完了", decision: "要不要发布？" } };
  const { root } = await setup(t, [done]);
  const taskId = await add(root, { title: "登录", delegationIds: ["a"] });
  await root.refresh();
  assert.equal(board(root).badge, "1");
  await root.task({ op: "update", taskId, expectedVersion: 1, request: "补充说明" });
  assert.deepEqual(section(root, "needs"), [["要不要发布？", undefined, "登录"]]);
});

test("修订时只保留直属委派最新回执的待决定，不拿旧问题和下级的问题", t => {
  const ledger = new Ledger(dir(t), "root");
  const [{ taskId }] = ledger.add([{ title: "登录", delegationIds: ["a"] }]);
  const direct = card("a", "completed").delegation;
  const nested = card("a", "completed", "child-a").delegation;
  const submit = (d: Delegation, revision: number, decision?: string) => ledger.receive("a", d, {
    turnId: "t" + revision, revision, status: "completed", text: "",
    summary: { submitted: true, text: "已交回", decision },
  });
  submit(direct, 2);
  submit(direct, 1, "已解决的问题");
  submit(nested, 3, "下级的问题");
  const next = ledger.revise({ op: "update", taskId, expectedVersion: 1, request: "补充说明" });
  assert.equal(next.decision, undefined);
});

test("一批里有一项不合格就整批不记", async t => {
  const { root } = await setup(t);
  await assert.rejects(root.task({ op: "add", tasks: [{ title: "甲" }, { title: " " }] }), /title or request/);
  await assert.rejects(root.task({ op: "add", tasks: [{ title: "甲", delegationIds: ["d"] }, { title: "乙", delegationIds: ["d"] }] }), /already linked/);
  assert.deepEqual(root.ledger.versions, []);
});

test("用户在面板上取消后显示已取消，并告诉 Domo，重复点不再处理", async t => {
  const { root, messages } = await setup(t);
  const taskId = await add(root, { title: "相册花屏" });
  assert.deepEqual(board(root).items[0].actions, ["cancel"]);
  root.cancel(taskId);
  root.cancel(taskId);
  assert.deepEqual(section(root, "finished"), [["相册花屏", "已取消", undefined]]);
  assert.equal(messages.length, 1);
  assert.match(messages[0][1]!, /cancelled the task "相册花屏"/);
  await assert.rejects(root.task({ op: "update", taskId, expectedVersion: 2 }), /already cancelled/);
});

test("搭档交回待决定事项时，只有已关联到账本的任务可以在面板取消", async t => {
  const cards = ["a", "b"].map(id => {
    const item = card(id, "completed");
    item.receipt = { turnId: id, revision: 1, status: "completed", text: "",
      summary: { submitted: true, text: "写完了", decision: "要不要发布？" } };
    return item;
  });
  const { root, messages } = await setup(t, cards);
  const taskId = await add(root, { title: "登录", delegationIds: ["a"] });
  const [linked, loose] = board(root).items.filter(i => i.group === "needs");
  assert.deepEqual(linked.actions, ["cancel"]);
  assert.equal(loose.actions, undefined);
  assert.equal(linked.id.split("/")[1], taskId);
  root.cancel(taskId);
  assert.equal(messages.length, 1);
  assert.deepEqual(section(root, "finished"), [["登录", "已取消", "写完了"]]);
  assert.equal(board(root).badge, "1");
});

test("话题只补结论时不重开已取消的任务，同名的新要求仍然记账", t => {
  const path = dir(t);
  const ledger = new Ledger(path, "root");
  const result = (revision: number, requests: string[]) => ({ topicSessionId: "topic", revision,
    tasks: requests.map(request => ({ title: "登录", request })) }) as TopicResultItem;
  ledger.handBack(result(1, ["短信登录", "邮箱登录"]));
  const { taskId } = ledger.versions[0];
  ledger.revise({ op: "cancel", taskId, expectedVersion: 1 });
  ledger.handBack(result(2, ["短信登录", "指纹登录"]));
  const active = (book: Ledger) => [...book.latest().values()].filter(v => !v.closed).map(v => v.request);
  assert.deepEqual(active(ledger), ["指纹登录"]);
  const restarted = new Ledger(path, "root");
  restarted.handBack(result(3, ["短信登录", "邮箱登录"]));
  assert.deepEqual(active(restarted), ["邮箱登录"]);
  assert.equal(restarted.handBack(result(3, ["短信登录", "邮箱登录"])), false);
});

test("话题交回直接记下后续任务，重放不重复，再次交回只换掉没动过的", async t => {
  const result = (revision: number, tasks: { title: string; request: string; decision?: string }[]): SessionItem => ({ type: "topicResult", id: "r" + revision,
    status: "completed", topicSessionId: "topic", mainSessionId: "root", revision, conclusion: "结论", noEvidenceReason: "无", recordPath: "/r", tasks: tasks as TopicResultItem["tasks"] });
  const first = result(1, [{ title: "甲", request: "做甲" }, { title: "乙", request: "做乙" }, { title: "丙", request: "做丙", decision: "用哪种？" }]);
  const { root, emit, path } = await setup(t, [first]);
  assert.deepEqual(section(root, "todo").map(([title]) => title), ["甲", "乙"]);
  assert.deepEqual(section(root, "needs"), [["用哪种？", undefined, "丙"]]);
  await emit({ type: "ItemUpdated", sessionId: "root", seq: 2, item: first });
  assert.equal(new Ledger(path, "root").versions.length, 3);
  const started = root.ledger.versions[0];
  await root.task({ op: "update", taskId: started.taskId, expectedVersion: 1, delegationIds: ["d"] });
  await emit({ type: "ItemAdded", sessionId: "root", seq: 3, item: result(2, [
    { title: "甲", request: "做甲" }, { title: "丁", request: "做丁" },
  ]) });
  assert.deepEqual(section(root, "todo").map(([title]) => title), ["丁"]);
  assert.equal(root.ledger.latest().get(started.taskId)!.closed, false);
  await emit({ type: "ItemAdded", sessionId: "root", seq: 4, item: result(3, []) });
  assert.deepEqual(section(root, "todo"), []);
});
