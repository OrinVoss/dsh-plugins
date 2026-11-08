# dsh-xiaoxing-bridge —— 跨实例任务投递桥（编程助手侧 / desktop 实例）

小星把干不了的活投过来，这个插件**为每个任务新开一个独立 DSH 会话**（cwd = 任务目录、
标题 `handoff-<taskId>`），在里面干活；进度/状态/结果写进任务目录，outbox 只留摘要。
协议 **v2**（需求书 #50，2026-11-08）。

```
desktop 实例（本插件）                                      study 实例（小星）
inbox\<taskId>.json ──读── 建会话(cwd=任务目录) ──写──▶ <taskId>\progress.jsonl
approvals\<taskId>.json ──读── 只投 approved               <taskId>\status.json
outbox\<taskId>.json ◀──写（摘要，兼容旧读法）              <taskId>\结果.md
controls\<taskId>-<ts>.json ◀──读（pause/continue/note）  ← 小星写
```

小星侧插件在 `D:\桌面\编程作品\study-kit\plugins\dsh-xiaoxing-handoff\`（见那边的 README）。
**两个插件必须配同一个 `bridgeDir` 和同一个 `workspaceRoot`。**

## 模型与权限（2026-11-08）

**模型**（用户选 B+C）：
- B 按风险路由：`lowRiskModel` / `highRiskModel` → 指向 `modelPresets` 里的别名（默认 fast/best）
- C 任务级覆盖：inbox 的 `model` 可传别名（fast/best）或 `provider/model`，`effort` 传 low/medium/high
- 建会话后调 `sessionController.selectModel({sessionId, provider, model, reasoningEffort})`；
  失败只记日志、退回实例默认模型（任务不受影响）

**权限**（2026-11-08 用户决定：**任务级批过就全授权**）：
- 所有任务会话统一 `danger-full-access`，**工具级审批整体关闭**（不再按风险/`permission` 切 workspace-write）
- 理由：任务会话里的审批弹窗在 GUI 客户端，桥截不到（真机验证）；权限把关放在**任务级审批**（L1/L2/L3）
- inbox 的 `permission` / `highRiskPermissionPreset` 保留兼容，但不再生效

## 任务会话归档（2026-11-08；#86 收窄为只 done）

程序化新建的会话没绑工作区，会落在 GUI 侧栏「**未分组**」里 —— 几条任务跑完就把用户主列表挤乱。

最初想归入专用分组「跨实例任务」，但真机验证发现 DSH 硬约束：
**一个工作区只能接收 cwd 恰好等于它的会话**（`dsh-workspace`：`if (cwd !== this.record.path) throw`），
和「一任务一子目录」冲突（报错：`its cwd resolves to …\task_xxx`）。用户改选：

> **只有 `done` 才把任务会话归档。**

`paused` / `failed` **不归档**：这两种状态恰恰是"要接着做"的，归档后用户在「已归档」里
找不到会话，`continue` 也就没有落点（2026-11-08 #86）。

实现：`archiveSessionOnDone: true`（默认开）；桥收到结算事件、且 `status === 'done'` 时才调
`workspaceRegistry.archiveSession(sessionId)`，会话从「未分组」消失，去「已归档」可回看。
归档失败只记日志，不影响任务。会话 cwd 仍严格等于任务目录（保留硬隔离）；
结果看的入口是任务目录的 `结果.md` + 产物文件。

## 一任务一会话怎么工作

```
每 3 秒 tick：
  ① 撤销检查：approvals 里 rejected 的 active 任务 → agent.cancel + failed(user_cancel)
  ② 超时检查：跑太久 → 中止 + failed
  ③ 排队标记：已批准但没轮上的任务 → outbox/status.json = queued
  ④ 补投：while (在跑的数量 < maxConcurrentTasks) 挑一条已批准任务：
       createSession({ cwd: <workspaceRoot>/<taskId>, agentPreset })   ← 新会话
       设标题 handoff-<taskId>、设权限 preset（L1/L2 与 L3 不同）
       先登记 active，再 followup(任务正文) + flush                    ← 防止事件早到被丢
  ⑤ 会话事件（按 sessionId 路由到对应任务）：
       turn/start → phase=thinking
       tool/call  → steps++、progress.jsonl 追加一行、status.json 节流覆盖写
       assistant/message → 记最终正文
       turn/end   → 写 结果.md（全文）→ status.json 终态 → outbox（摘要）
  ⑥ 控制指令（#86）：扫 controls\<taskId>-<ts>.json → pause / continue / note
       （见下面「任务控制」；每条指令都有下落，执行完删文件）
```

**并发上限默认 2**：第 3 个任务保持 `queued`，有空位自动接手，**不报错**。
用户自己的会话完全不参与 —— 不会收到任何任务消息，也不会被注入打断。

> ⚠️ 只捡 `outbox.status === 'queued'` 的任务开工（#86 修）：原来只跳过终态，
> 于是 `paused` 的任务下一轮会被当成"还没跑"重新开一个会话从头做 ——
> 用户按了暂停却看到又多一个 `handoff-xxx`。`paused` / `failed` 只能靠 `continue` 续上。

## 任务控制：暂停 / 继续 / 补充消息（#86）

小星写 `_bridge/controls/<taskId>-<timestamp>.json`，本插件每轮 tick 执行：

| 指令 | 桥侧动作 | 结果 |
|---|---|---|
| `pause` | `agent.cancel({ kind: "user" })` → 结算 | `status=paused`、`error=null`、**不归档**、会话保留 |
| `continue` | `resolveAgent(原 sessionId)` → **重新登记 active** → `followup("继续：<message>")` | 回到 `running`、`attempt` +1、**同一个会话** |
| `note`（running） | `agent.steer(消息)`（当轮下一步生效，不打断） | 不新开回合 |
| `note`（paused/failed） | 重新登记 active + `followup` 排队 | 回到 `running` |
| 任何指令落到 done 任务 | 拒绝（`task_done`），写 `control_failed` | done 不重开（用户搁置项，未实现） |

**三条纪律**：

1. **每条指令都有下落**：执行了写 `progress.jsonl`（`paused` / `continued` / `note_injected`），
   没执行也写 `control_ignored` / `control_retry` / `control_failed` —— 静默丢弃等于"按了暂停没人知道没生效"。
2. **暂时性失败重试 3 次**（会话还在启动 / `resolveAgent` 拿不到），永久性失败立刻放弃；
   无论哪种，控制文件最终都会被删掉，不会每 3 秒重放。
3. **`continue` 是"续上"不是"重投"**：复用原会话、`attempt` 递增；
   重新登记 active 是关键 —— 不登记的话 `onEvent` 认不出这个会话，后续进度/终态会被**静默丢弃**。

## 权限 preset（需求书 §3.4：必须显式设置）

| 任务风险 | 权限 preset | 效果 |
|---|---|---|
| L1/L2 | `taskPermissionPreset`（默认 `danger-full-access`） | 沙箱全开 + approval=never。任务级审批已经做过，工具级不再逐个弹批（避免双重审批疲劳） |
| L3 | `highRiskPermissionPreset`（默认 `workspace-write`） | 沙箱收窄 + approval=ask。**保留工具级审批（双保险）** |

- 设的是 DSH 官方**权限预设**（`permissionPresets.set(session, name)`），不是 agent preset；
- **agent preset** 是另一件事（工具面），由 `agentPreset` 显式传（默认 `standard` ——
  读 `app.asar` 核实桌面实例默认值，2026-11-08）；
- 权限 preset 服务不可用时退回只设 approval 策略（`lowRiskApprovalPolicy` / `highRiskApprovalPolicy`）；
- 设置失败只记日志，继续用实例默认 —— 不让任务因为预设名写错而卡死。

## 进度 / 状态 / 结果三件套

| 文件 | 写法 | 内容 |
|---|---|---|
| `progress.jsonl` | **append-only**，不节流 | `{ts,type,tool?,text?,data?}`；`type ∈ {session_created,task_start,tool/call,phase,paused,continued,note_injected,error,done}` |
| `status.json` | 覆盖写，节流 `throttleMs` | `{taskId,status,phase,steps,lastTool,updatedAt,error,attempt,artifactsCount,sessionId}`；`status` 多了 `paused`（不是终态） |
| `结果.md` | 覆盖写，**不截断** | turn/end 时的最终助手正文（失败也保留已产出的正文；**paused 不写** —— 没做完的不冒充最终结论） |

`outbox\<taskId>.json` 继续写（v1 的 8 个字段不变 + `protocolVersion/workdir/artifactsCount`），
`result` 是**摘要**（`maxResultChars`），真正的全文在 `结果.md`。

**交付物** = 任务目录里除 `任务.md / progress.jsonl / status.json / 结果.md` 之外的所有文件；
`status.json.artifactsCount` 给数量。小星侧会列出清单（不必读 result 字段）。

## 撤销 / 超时 / 重启（不许静默失踪）

| 场景 | 行为 |
|---|---|
| 用户撤销（小星调 `request_help_approve({approved:false})`） | 下一轮 tick 发现 `approvals.state=rejected` → `agent.cancel({kind:'user'})` → `status=failed`、`error` 里带 `user_cancel`；排队中的不投 |
| 任务卡太久（`staleActiveMs`，默认 30 分钟） | 中止 + `failed`，把并发位让出来 |
| **桥在任务进行中重启/退出** | 启动时扫任务目录，`status.json.status=running` 的任务 → `failed`、`error` 带 `bridge_restart`，并追加 progress 错误行、outbox 同步 failed（验收 G7：**不许静默失踪**） |
| 建会话/投递失败 | 退回 `queued` 重试（`maxDispatchAttempts`，默认 3 次），连续失败才判 failed |

## 回滚：`sessionPerTask: false`

改一个开关就回到旧行为（固定 `sessionId`、单任务串行、只写 outbox）——
代码路径就是原来的 `createRunner`，与 v1 完全一致（`test-e2e.mjs` 第五段实测）。

```yaml
sessionPerTask: false
sessionId: 'session-331d9500-d50b-489c-8fec-e367cd210377'
```

旧任务（inbox 没有 `workdir`、没有任务目录）在 v2 模式下也会被接手：按
`<workspaceRoot>/<taskId>` 推出任务目录再跑；已经做完的 v1 任务继续走 outbox 读结果（不迁移）。

## 配置（`cordis.patch.yml`）

| 键 | 说明 |
|---|---|
| `bridgeDir` | 共享目录。**必须和小星侧配成同一个**。空 = 插件不启动 |
| `sessionPerTask` | `true` = 一任务一会话（默认）；`false` = 旧行为（回滚开关） |
| `workspaceRoot` | 任务目录父目录。**必须和小星侧配成同一个**。空 = 取 `bridgeDir` 上一级并打日志 |
| `maxConcurrentTasks` | 同时最多跑几个任务会话（默认 2）；多出来的 `queued` |
| `agentPreset` | 新会话的 agent preset（工具面），默认 `standard` |
| `taskPermissionPreset` | L1/L2 的权限 preset（默认 `danger-full-access`） |
| `highRiskPermissionPreset` | L3 的权限 preset（默认 `workspace-write`，保留工具级审批） |
| `lowRiskApprovalPolicy` / `highRiskApprovalPolicy` | 权限 preset 服务不可用时的兜底（`never`/`ask`/空=不动） |
| `sessionTitlePrefix` | 会话标题前缀（默认 `handoff-`） |
| `sessionId` | **仅 v1 回滚模式**用：投给哪个固定会话 |
| `pollIntervalMs` | 扫 inbox 的间隔（默认 3000） |
| `throttleMs` | outbox / status.json 写盘节流（默认 3000）；progress.jsonl 不节流 |
| `requireApproval` | 没有 `approved` 批准记录就不投（默认 true，**别关**） |
| `maxResultChars` | outbox 摘要上限（默认 8000）；`结果.md` 不受限 |
| `staleActiveMs` | 卡多久算超时（默认 1800000；`0` = 不判） |
| `maxDispatchAttempts` | 建会话失败重试次数（默认 3） |
| `logFile` / `heartbeatFile` / `heartbeatIntervalMs` / `killSwitchFile` | 日志 / 心跳 / 停开关（文件存在 = 不投递） |

## 心跳里能看到什么

`heartbeatFile` 每 30 秒写一次：协议版本、是否一任务一会话、**当前在跑的任务列表**
（taskId/title/sessionId/turn/steps/workdir/startedAt）、并发上限、统计（dispatched/done/failed/cancelled）。
排障第一现场就是它。

## 已知边界（诚实清单）

1. **需要重启 desktop 实例才生效**：宿主插件不热更；重启会把用户从当前会话踢下去，
   所以时机由用户决定（交付说明里写重启窗口）。
2. **L3 的 `workspace-write` 沙箱**以 DSH 进程的 cwd 为 workspace 根；任务目录若不在该根下，
   写文件可能被沙箱拦住 → 需要用户批准提权。这正是"双保险"的本意，但会让 L3 任务多一步人工确认。
3. **`agent.cancel()` 本身没有"继续"语义**：撤销 = 这一轮作废，要重试只能重投。
   （#86 起 `paused` 可以用 `continue` 续上：桥重新登记 active + followup，但那是"同一会话再开一轮"，
   不是把被打断的那一轮接回去。）
4. **会话不删除**：`done` 会话归档、`paused` / `failed` 留在「未分组」（要能继续/补充），
   GUI 里会逐步堆积 —— 清理脚本按配置另做（默认手动）。
5. **`结果.md` 只来自"最终助手正文"**：如果模型最后一条消息只有工具调用没有正文，任务会标 failed
   （而不是谎报完成）。
6. **未在本机真实例上做最终联调**：本次交付包含代码 + 离线测试（纯逻辑 138 项 + 端到端 120 项），
   两个实例都需要重启后才加载新代码（`test-e2e.mjs` 用假 ctx 跑的是真 `host.js` 接线）。
7. **`note` 走 `agent.steer` 的时机由 DSH 决定**：steer 是"下一步生效"，如果模型已经跑完这一步，
   它可能表现为下一轮才看到 —— 不是丢消息。老版本没有 `steer` 时退回 `followup`（慢一轮，不丢）。
8. **控制指令最多 3 秒后才生效**：工具返回只代表"文件写下去了"；真机判效果看
   `status.json` / `progress.jsonl`，别在同一个回合里立刻断言失败。

## 停用 / 回滚

```powershell
# 秒级停投递（任务仍可登记）
New-Item C:\Users\17040\.dsh\logs\handoff-bridge.off
Remove-Item C:\Users\17040\.dsh\logs\handoff-bridge.off

# 回滚到旧行为：cordis.patch.yml 里 sessionPerTask: false + sessionId 填好，重启 desktop 实例
```
