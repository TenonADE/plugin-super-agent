# plugin-super-agent

Tenon 官方协调插件。根会话按用户授权派活并记账，结束本轮。委派回执唤醒它后，按任务版本核对结果并跟进。

## 构建与启用

用 Node 24 和 pnpm。在同一目录下检出 `protocol/` 和 `plugins/super-agent/`，先构建协议。

```sh
(cd protocol && pnpm install && pnpm build)
cd plugins/super-agent
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
tenon plugin install ./package
tenon plugin enable super-agent
```

安装目录只含清单和单文件入口 `dist/main.mjs`。在根会话设置中绑定插件并开启委派工具。可用 `tenon injections <sessionId>` 查看估算注入量。未启用或未绑定时无注入。插件给模型的说明、工具定义和提醒使用英文，用户任务原文照转。

## 任务与提醒

- 用 `task` 的 `upsert` 新建任务，提供标题或要求。可自定 `taskId`，省略时自动生成。用 `delegationIds` 关联本版派出的委派，和 `delegate` 使用相同 ID。
- 修订和 `close` 都要带 `taskId` 和当前 `expectedVersion`。新版本保留任务要求，旧版委派不能改挂。下级委派沿父链归到同一版本。回执按父会话、委派 ID 和 revision 去重，迟到也归原版。
- `list` 返回版本、回执、整棵委派树和注意力队列。可用 `taskId` 筛选版本。账本按根会话分文件保存在宿主分配的插件数据目录。
- 队列依次显示等人、阻塞或 unknown、等 agent、待核对。跨机只使用宿主提供的委派状态和待办引用。额度耗尽或服务故障时显示错误分类和可用的重试时间，先问用户，不自动换 provider 或 harness。
- 常规回执由内核唤醒直接父会话。委派新变为 unknown 或非直属委派发生服务故障时，插件提醒根会话查账。该委派选择 `notification: "none"` 时不提醒。刷新动作重新读取委派树并重试中断的订阅。
