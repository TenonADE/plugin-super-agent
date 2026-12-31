# plugin-super-agent

Tenon 官方协调插件，界面上叫 Domo。可创建多个 Super Agent，各自选择负责的项目。不同 Super Agent 可以负责相同项目。每个根会话独立记账、收取回执、核对结果。

## 使用

Domo 是随 daemon 提供的内置插件，始终开启，不能关闭。普通对话不增加注入。在桌面侧栏点 Domo 右侧的“+”或“新建你的第一个 Domo”，也可在命令面板选“新建 Domo”。填写名称，可选负责的项目，点“创建”后进入空对话。之后可以在 Domo 设置中增减项目。命令行示例：

```sh
tenon session create --runtime "$RUNTIME" --title "发布检查" --managed-project "$APP" --managed-project "$API"
tenon session plugins "$ROOT" --managed-project "$API" --managed-project "$DOCS"
```

只在另一台已连接电脑上的项目用 `--remote-project "$PEER:$PROJECT"` 添加，可重复，编号见 `tenon project list --remote`。这样的项目在 `list_projects` 里标明 `computer`，任务直接在那台电脑的独立工作树里做，默认从该项目当前 HEAD 开始。那里的已有会话只能读取。电脑离线、项目被移除或配对被撤销时标明 `unavailable`，不影响其他项目。

Super Agent 有自己的工作目录，不属于任何项目，可以直接改负责的本机项目。`list_projects` 列出可选项目，派任务必须写明项目。本机项目用 `projectId`，跨机选择来源仓库时用 `sourceProjectId`。负责本机项目不授予读取其他会话的权限，需要旧会话背景时由用户显式 `@` 引用。

Super Agent 默认在主对话里解决问题。需要和用户反复讨论、又会占用主对话大量上下文的事，才用 `propose_topics` 提议话题，一次一个，用户在桌面端点“开始”后才开出话题。话题默认只聊方案，用户在话题里 `@搭档` 后，话题也可以派任务给这位搭档。话题结论自动交回，由 Super Agent 判断是否调整、取消或派新任务。话题可以用 `task` 的 `list` 查看清单，不能修改。内置记忆启用后，默认读写此 Super Agent 自己的记忆，显式传 `projectId` 才使用项目记忆。长期偏好和约束只存进这里，不写 Agent 自带的记忆文件，话题结论已有记录，不再另存。

## 开发与构建

用 Node 24 和 pnpm。在同一目录下检出 `protocol/` 和 `plugins/super-agent/`，先构建协议。

```sh
(cd protocol && pnpm install && pnpm build)
cd plugins/super-agent
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

完整发行包由 daemon 的 `pnpm build:bundled` 组装。独立开发时，仅在未内置同名插件的 daemon 上用 `tenon plugin install ./package` 安装。安装目录只含清单和单文件入口 `dist/main.mjs`。独立安装后先执行 `tenon plugin enable super-agent`，再创建 Domo。可用 `tenon injections <sessionId>` 查看估算注入量。未启用或未绑定时无注入。清单里的说明约 645 tokens，`task` 工具约 319 tokens，由 daemon 放进系统提示，不支持的 harness 随首条消息发送。插件给模型的说明、工具定义和提醒使用英文，用户任务原文照转。

## 任务与提醒

- 账本记下所有没做完的事，不管派没派出去。用 `task` 的 `add` 一次记下一件或几件，每件写标题和要求，编号自动生成，有一件不合格就整批不记。用 `delegationIds` 关联本版派出的委派，和 `delegate` 使用相同 ID。已关联到同一任务的 ID 会忽略，关联到其他任务的报错。
- `update`、`close` 和 `cancel` 都要带 `taskId` 和当前 `expectedVersion`。`close` 是做完并核对过，`cancel` 是用户不要了，用户也可以在面板上取消，取消后唤醒 Domo 告诉它。新版本保留任务要求，旧版委派不能改挂。`decision` 写需要用户决定的事，修订时保留，传空字符串、关联新委派或任务结束时清除。下级委派沿父链归到同一版本。回执按父会话、委派 ID 和 revision 去重，迟到也归原版。
- `list` 返回各任务的最新版本、直属委派的当前状态和最近一次摘要，以及注意力队列。带 `taskId` 时返回该任务的全部版本、要求和历史回执。回执只存摘要，全文用 `read_session` 的 `delegationId` 和 `revision` 读取。账本按根会话分文件保存在宿主分配的插件数据目录。
- 队列依次显示等人、阻塞或 unknown、等 agent、待核对。委派创建更高权限的会话时，无论是否使用同一 harness，待授权的委派都列为等人，显示目标与新旧档位。只有用户能授权。跨机只使用宿主提供的委派状态和待办引用。队列随 `list` 交给模型，用户看任务面板。额度耗尽或服务故障时显示错误分类和可用的重试时间，先问用户，不自动换 provider 或 harness。
- 话题交回时带的 `tasks` 由程序直接记账，不经过模型，重放不重复。再次交回时，替换上次记下而没动过的任务。同一话题再次提交原始标题和要求都相同的任务时，保留主对话的修订、派发、完成和取消状态。搭档交回待决定事项时，用户可以在“等你决定”中取消已关联到账本的任务。
- 主对话直接派出的子任务用 `submit_result` 交结果，内核只用摘要唤醒 Super Agent。没有提交时截取最后回复并注明。
- 话题派出的任务没有 `submit_result`。回执、失败和 `unknown` 都由话题跟进，不唤醒主对话，不写入主对话的账本，也不改变 `task list` 或换上下文时交给模型的内容。
- 更换上下文时，插件提供未完成的任务、最新一版要求、各委派的状态和最新摘要。等用户决定的在前，其次是没派发的（注明 `not started`），其余按最近改动排。所有要求合计最多占分给插件的一半，过长时截断并注明任务 ID。已结束的任务不带，放不下的用 `task` 的 `list` 读取。
- 委派变为 unknown 后 60 秒仍未恢复，或非直属委派发生服务故障时，插件提醒根会话查账。直属委派的同一 revision 只提醒一次，重启后仍未恢复会补提醒。该委派选择 `notification: "none"` 时不提醒。读取某个会话中断时，每 5 秒重试一次。

## 任务面板

在桌面端打开一个 Domo，点标题栏的“任务面板”。只显示这个 Domo 的内容，状态变化时自动更新，其他对话里不出现。命令行用 `tenon plugin view super-agent board --session "$ROOT"` 查看。

主对话和各话题派出的任务按状态一起列出，话题归档后仍保留。点击任务打开任务自己的对话，子对话尚未创建时打开派出它的主对话或话题。点击权限授权会回到派出任务的对话。

- **等你决定** 列出待授权的委派、等用户处理的审批和提问，以及主对话的子任务摘要和 `task` 里的 `decision`。本机提问和审批显示完整提示，保留换行。跨机审批显示对方提供的预览，最多 600 字。点审批或提问会选中对应卡片，可查看原文并处理。话题只列派出任务的待办，话题自身的审批和提问留在话题里。上级正在判断的本机审批不列。摘要里的 `decision` 在这个任务之后有新版本或结束时消失。面板标签显示数量。连不上目标电脑时，缓存的请求不计入数量，重连后再核实。
- **未开始**：账本里从没派发过、也没有事要用户决定的任务，第二行显示要求。没派发的任务带“取消任务”按钮。
- **进行中**：账本里派发过、没结束的任务和没有记账的直属委派，写明状态、电脑、项目、Agent、最近一次摘要和更新时间。一个任务同时派出几件时各占一行，返工后只列新派出的和仍在进行的。
- **已结束**：完成和取消的，默认收起，最多列最近 50 件。

视图由 `src/board.ts` 生成，只填 ID，名称由客户端显示。
