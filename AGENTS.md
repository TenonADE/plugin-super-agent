# Super agent 插件

先读 Tenon 根仓的 AGENTS.md 和 docs/decisions.md。清单位于 tenon-plugin.json，src/ 下是 stdio RPC、会话订阅、账本、队列和任务面板，test/ 下是单测。协议类型从 @tenonade/protocol 引用。

模型可见的说明、工具、提醒和错误模板一律用英文。用户原文原样保留。审批由内核负责。

用 Node 24 和 pnpm。按 protocol/ 与 plugins/super-agent/ 布局，先在 protocol 跑 pnpm install && pnpm build。再到本仓运行 pnpm install、pnpm lint、pnpm typecheck、pnpm test、pnpm build。用 tenon plugin install ./package 安装。dist/ 和 package/ 为构建产物。
