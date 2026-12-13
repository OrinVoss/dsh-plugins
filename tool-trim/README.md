# dsh-tool-trim

按 Agent 预设裁剪宿主层工具（当前只配给 asic）。

- 宿主层插件 = agent 作用域的祖先，才能在 gent.ctx.tools.restrict() 上挂住（预设树与 agent 作用域并列，预设插件挂不上）。
- config.presets 里列出的预设才裁；其它预设不受影响。
- 裁掉：memory_* / skill / MCP 资源工具 / worktree / 对等通道 / report_progress / blender_*。
