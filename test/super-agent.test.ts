import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Delegation, DelegationItem, SessionEvent, SessionItem, Snapshot } from "@tenonade/protocol";
import { decodePluginManifest } from "@tenonade/protocol/plugin-manifest";
import { Ledger } from "../src/ledger.ts";
import { Root } from "../src/root.ts";
import type { Command, Host } from "../src/rpc.ts";

test("清单只注入协调说明和 task，按宿主算法估算", () => {
  const manifest = decodePluginManifest(JSON.parse(readFileSync("tenon-plugin.json", "utf8")));
  const { instructions, tools } = manifest.contributes.session!;
  assert.deepEqual(tools!.map(t => t.name), ["task"]);
  assert.equal(manifest.contributes.coordinator, true);
  assert.equal(manifest.contributes.sessionMessages, true);
  assert.doesNotMatch(JSON.stringify(manifest.contributes.session), /\p{Script=Han}/u);
  const estimate = (s: string) => Math.ceil([...s].length / 4);
  assert.equal(estimate(instructions!), 344);
  assert.equal(estimate(JSON.stringify(tools![0])), 137);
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
  const first = ledger.revise({ op: "upsert", title: "开发", delegationIds: ["d1"] });
  const taskId = first.taskId;
  assert.equal(first.version, 1);
  assert.throws(() => ledger.revise({ op: "upsert", taskId }), /Version conflict/);
  assert.throws(() => ledger.revise({ op: "close", taskId, expectedVersion: 2 }), /Version conflict/);
  assert.throws(() => ledger.revise({ op: "upsert", taskId, expectedVersion: 1, delegationIds: ["d1"] }), /already linked/);
  const second = ledger.revise({ op: "upsert", taskId, expectedVersion: 1, request: "核对" });
  assert.equal(second.version, 2);
  assert.throws(() => ledger.revise({ op: "upsert", taskId, expectedVersion: 1 }), /Version conflict/);
  ledger.revise({ op: "close", taskId, expectedVersion: 2 });
  assert.equal(new Ledger(path, "root").closed(taskId), true);
  assert.equal(new Ledger(path, "other").versions.length, 0);
});

async function setup(t: TestContext, items: SessionItem[] = []) {
  const path = dir(t);
  const messages: (string | undefined)[][] = [];
  const snapshots = new Map<string, SessionItem[]>([["root", items]]);
  const streams = new Map<string, (event: SessionEvent) => void>();
  const commands: Command[] = [];
  const host: Host = {
    changed() {},
    async wake(...args) { messages.push(args); },
    read: (async (cmd: Command) => {
      commands.push(cmd);
      const { sessionId } = cmd;
      if (cmd.type === "GetSnapshot") return {
        type: "Snapshot", sessionId, cursor: 1, entities: [], items: snapshots.get(sessionId) ?? [],
      } satisfies Snapshot;
      if (cmd.type === "GetDelegationTree") return {
        type: "DelegationTree", rootSessionId: sessionId, rootDeviceId: "local", rootRuntimeId: "r",
        delegations: [...root.queue.cards.values()].map(c => c.delegation),
      };
      return new Promise<unknown>(resolve => streams.set(sessionId, event => resolve({ type: "StreamData", event })));
    }) as Host["read"],
  };
  const root = new Root(host, path, { sessionId: "root" });
  t.after(() => root.close());
  await setImmediate();
  async function emit(event: SessionEvent) {
    const next = streams.get(event.sessionId);
    assert.ok(next, "未订阅 " + event.sessionId);
    streams.delete(event.sessionId);
    next(event);
    await setImmediate();
  }
  return { root, messages, snapshots, commands, emit, path };
}

test("迟到、分帧和重复回执归旧版本，下级同名委派不串账", async t => {
  const a = card("a", "running"), b = card("b", "running");
  const { root, emit, messages, path } = await setup(t, [a, b]);
  await root.task({ op: "upsert", taskId: "t", title: "旧版", delegationIds: ["a"] });
  await root.task({ op: "upsert", taskId: "t", title: "新版", expectedVersion: 1, delegationIds: ["b"] });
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
  assert.deepEqual(JSON.parse(await root.task({ op: "list", taskId: "t" })).versions, versions);
  assert.deepEqual(JSON.parse(await root.task({ op: "list" })).tasks, [{ taskId: "t", version: 2, title: "新版", delegations: [
    { delegationId: "a", state: "completed", childSessionId: "child-a", revision: 1, result: { submitted: false, text: "旧版" } },
    { delegationId: "b", state: "running", childSessionId: "child-b" },
  ] }]);
});

test("快照先到的回执在记账时补挂，任务结束移出待核对", async t => {
  const item = card("a", "completed");
  item.receipt = { turnId: "t", revision: 1, status: "completed", text: "完成" };
  const { root } = await setup(t, [item]);
  const saved = JSON.parse(await root.task({ op: "upsert", taskId: "x", title: "测试", delegationIds: ["a"] }));
  assert.equal(saved.receipts[0].summary.text, "完成");
  await root.task({ op: "close", taskId: "x", expectedVersion: 1 });
  assert.deepEqual(JSON.parse(await root.task({ op: "list" })), {
    tasks: [{ taskId: "x", version: 2, title: "测试", closed: true }], attention: [] });
});

test("列表只带最新摘要，账本不存回复全文，历史按任务另取", async t => {
  const { root, emit, path } = await setup(t, [card("a", "running")]);
  await root.task({ op: "upsert", taskId: "x", title: "测试", request: "要求原文", delegationIds: ["a"] });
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
  const [version] = JSON.parse(await root.task({ op: "list", taskId: "x" })).versions;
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
  await root.task({ op: "upsert", title: "测试", request, delegationIds: ["a"] });
  const { tasks: [{ taskId }] } = JSON.parse(await root.task({ op: "list" }));
  assert.equal(JSON.parse(await root.task({ op: "list", taskId })).versions[0].request, request);
});

test("创建高权限子会话要等人授权，各自的队列只列出本会话的任务", async t => {
  const pending = card("pi", "queued");
  delete pending.delegation.childSessionId;
  pending.delegation.permissionRequest = { parentMode: "auto", requestedMode: "full-access", harness: "pi" };
  const { root } = await setup(t, [pending]);
  const second = await setup(t);
  const rows = root.queue.rows("root", root.ledger, true);
  assert.equal(rows[0].rank, 0);
  assert.match(rows[0].detail!, /等待用户授权 pi auto → full-access/);
  assert.equal(second.root.queue.rows("other", second.root.ledger).length, 0);
  pending.delegation.permissionRequest.decision = "allowOnce";
  assert.equal(root.queue.rows("root", root.ledger)[0].rank, 2);
});

test("换上下文时只带未完成的任务，最近改动在前，附委派状态和最新摘要", async t => {
  const done = { ...card("d1", "completed"), receipt: { revision: 1, status: "completed", text: "full",
    summary: { submitted: true, outcome: "partial", text: "half done", openIssues: ["no tests"], decision: "Ship it?" } } } as DelegationItem;
  const { root } = await setup(t, [done, card("d2", "running")]);
  assert.deepEqual((await root.context(4000)).entries, []);
  await root.task({ op: "upsert", taskId: "a", title: "First", delegationIds: ["d1", "d2"] });
  await root.task({ op: "upsert", taskId: "closed", title: "Closed" });
  await root.task({ op: "close", taskId: "closed", expectedVersion: 1 });
  await root.task({ op: "upsert", taskId: "b", title: "Second" });
  const { title, entries, omitted } = await root.context(4000);
  assert.deepEqual([title, omitted], ["Open tasks", 0]);
  assert.equal(entries.length, 2);
  assert.match(entries[0], /^Second \(taskId b, version 1\)$/);
  assert.match(entries[1], /^First \(taskId a, version 1\)\ndelegation d1: completed, session child-d1\npartial: half done\nopen issue: no tests\nuser decision needed: Ship it\?\ndelegation d2: running/);
});

test("换上下文时带最新一版的要求，过长时截断并注明怎么查，不挤掉其他任务", async t => {
  const { root } = await setup(t);
  await root.task({ op: "upsert", taskId: "a", title: "Login", request: "old limits" });
  await root.task({ op: "upsert", taskId: "a", expectedVersion: 1, request: "Keep the API stable.\nTests must pass." });
  await root.task({ op: "upsert", taskId: "a", expectedVersion: 2, delegationIds: ["d1"] });
  await root.task({ op: "upsert", taskId: "long", request: "限".repeat(5000), title: "Long" });
  await root.task({ op: "upsert", taskId: "bare", request: "Only a request" });
  const { entries, more } = await root.context(3000);
  assert.equal(entries[0], "Only a request (taskId bare, version 1)");
  assert.equal(entries[1], "Long (taskId long, version 1)\nrequest: " + "限".repeat(500) + " [truncated, use task list with taskId long]");
  assert.match(entries[2], /^Login \(taskId a, version 3\)\nrequest: Keep the API stable\.\nTests must pass\.\ndelegation d1: unknown$/);
  assert.match(more, /taskId/);
});
