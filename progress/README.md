# dsh-progress — 阶段进度卡

长任务里让模型**边做边报进度**：每完成一个可验证的阶段，调用一次 `report_progress`，
对话流里就在原位渲染一张卡片（状态点 / 标题 / 2–4 条要点 / 下一步 / 时间 / 可选进度条）。

```text
▌● 297 条公式核对完毕，0 结构错误                     20:17
  · 机械结构扫描：三份 TeX 全过一遍，0 处疑点
  · 297 条 display 公式逐条人工核对，仅 1 处缺句号
  接下来：处理 inline 公式，生成公式画廊逐页目检
  ▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁                      62%
```

左侧 2px 竖条是状态色：完成 = success 绿、进行中 = brand 蓝、阻塞 = warn 琥珀。要点**默认展开**。

## 为什么是「工具 + 卡片」

DSH 本来就会把模型在两次工具调用之间写的话渲染在对话流里，缺的不是 UI，而是**习惯**：
模型不会主动在每个阶段小结。所以：

- **工具**（`report_progress`）把小结变成结构化数据，卡片能画状态点和字段，而不是一段自由文字；
- **提示段**（`order 520`，紧跟 PLAN_POLICY）让这个习惯默认对所有会话生效；
- 卡片的全部数据来自这次 `tool/call` 的参数，**历史回放不需要额外存储**，也不会因为插件更新而丢。

## 安装

本包是组合包（`dsh.bundle.patch`），装进 profile 即可出现在侧栏「插件」页：

```text
plugin_manager install_bundle  target = C:\Users\17040\.dsh\plugins\progress
```

或手工两处：profile 的 `dependencies` 加 `"dsh-progress": "link:.../progress"`，
`dsh.profile.bundles` 加 `"dsh-progress"`。

**客户端半边只在页面重载 / 重启桌面端后 apply**；宿主半边首次加载即时生效，之后改代码走 hmr
（把 `progress` 加进 profile patch 里 `hmr.root`）。

## 配置（本包 patch 层）

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后既不注册工具也不注入提示段 |
| `prompt` | `true` | 是否注入「进度上报」提示段；关掉只留工具 |
| `sectionOrder` | `520` | 提示段在系统提示里的排序（PLAN_POLICY=500、TEAM_POLICY=600） |
| `maxItems` | `6` | 卡片最多渲染几条要点 |

在 profile 的 `cordis.patch.yml` 里按 `id: progress` 覆盖即可。

## 验证

- 静态：`node selfcheck.cjs`（包结构 / 工具契约 / 提示段 / 客户端注册 / 编码）。
- 运行时：任意长任务里让模型报一次进度，会话日志应出现 `tool/call` 名为 `report_progress`，
  UI 上该位置应渲染成卡片而不是灰色工具行。
- 客户端是否加载：控制台执行 `window.__dshProgress` 应返回 `{version, registered: true}`。
- 卡片没出现时先查 keyed slot：`cordis_inspect_query(platform='client', provider='Slots',
  method='listSubTree', root='tool.call.toolview')`，occupants 里应有 `key: 'report_progress'`。

## 已知边界

- 卡片是**追加**的：每个阶段一张，不会原地刷新同一张（原地更新要动会话表面，成本与风险都不值得）。
- 模型不调用工具就没有卡片——这是设计取舍：零模型配合的自动统计只有数字，没有「在做什么」。
- 精简预设若用 `ctx.tools.restrict()` 裁工具，需要把 `report_progress` 一起放行或裁掉；提示段不受 restrict 影响。
