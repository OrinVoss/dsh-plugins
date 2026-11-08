/**
 * 跨实例任务投递桥 · 编程助手侧（desktop 实例）宿主插件。
 *
 * ## 它做什么（协议 v2）
 *
 * 每 3 秒扫一次共享 `inbox/`：发现**已批准**的新任务，就为它**新建一个独立 DSH 会话**
 * （`create({ cwd: <workspaceRoot>/<taskId>, agentPreset })` → `resolveAgent`，标题 `handoff-<taskId>`），
 * 把任务当成一条用户消息投进去；同时把这个任务的进度/状态/结果分别写进
 * `任务目录/progress.jsonl`、`status.json`、`结果.md`，outbox 只留摘要（兼容旧读法）。
 *
 * 并发上限默认 2（`maxConcurrentTasks`）：最多两个任务会话同时跑，第 3 个保持 `queued`，
 * **用户的会话完全不参与**（一任务一会话，需求书 #50）。
 *
 * ## 为什么必须在这里做
 *
 * 「另一个进程新建会话并叫醒它」只能靠宿主服务：
 *
 * ```js
 * const { sessionId } = await ctx.sessionController.create({ cwd, agentPreset })
 * const { agent } = await ctx.sessionController.resolveAgent(sessionId)
 * agent.followup(createUserMessage({ content, source: { kind: 'handoff' } }))
 * await ctx.sessions.flush(agent.session)
 * ```
 *
 * 抄的是手机通道 / 看门狗的写法（`catch` 里的失败一律只记日志，
 * **不让一次投递失败把插件带崩** —— 桥崩了没人知道，比投失败更糟）。
 *
 * ## 权限 preset（需求书 §3.4）
 *
 * 新会话的**权限 preset 必须显式设置**并写进交付说明：
 *   · L1/L2（低/中风险）：`taskPermissionPreset`（默认 `danger-full-access`）——
 *     任务级审批已经做过，工具级不再逐个弹批，避免双重审批疲劳；
 *   · L3（高风险）：`highRiskPermissionPreset`（默认 `workspace-write`）——
 *     **保留工具级审批（双保险）**，执行时遇到越界会弹批/被拒。
 * 设置走 `ctx.get('permissionPresets').set(session, name)`（DSH 官方权限预设服务；
 * 桌面实例默认 preset 是 `standard` 的 agentPreset，与权限 preset 是两件事）。
 *
 * ## 回滚
 *
 * `sessionPerTask: false` → 退回旧行为（固定 `sessionId`、单任务串行、只写 outbox），
 * 代码路径就是原来的 `createRunner`，见 bridge-core 文件头。
 *
 * ## ⚠️ 装完要重启 desktop 实例才生效
 *
 * 宿主半边不随客户端热更（见 `~/.dsh/AGENTS.md` 的插件坑）。本插件**不会**
 * 自己重启任何实例。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { createUserMessage } from '@deepseek-ai/dsh-llm'

import {
  agentSessionIdOf,
  composeHandoffTitle,
  composeTaskMessage,
  createRunner,
  createTaskRunner,
  ensureDirs,
  pathsOf,
  PROTOCOL_VERSION,
  writeJsonAtomic,
  readJsonFile,
} from './bridge-core.js'

export const name = 'xiaoxing-bridge'

/**
 * 需要的服务。
 *
 * ⚠️ 函数式插件的 `inject` 是**模块级导出**，不是 `apply.inject`。
 * 写错时插件照样加载、定时器照跑，但一碰 `ctx.sessionController` 就抛
 * `cannot get property "sessionController" without inject`。
 */
export const inject = ['sessionController', 'sessions', 'workspaceRegistry']

/** 默认配置。**路径不给默认值**，全部由 cordis.patch.yml 给。 */
const DEFAULTS = {
  /** 共享总线目录。空 = 插件不启动（宁可什么都不做，也别往猜出来的路径写） */
  bridgeDir: '',
  /** v1 兜底模式的目标会话（`sessionPerTask: false` 时必填；v2 只用于心跳展示） */
  sessionId: '',
  /** 扫 inbox 的间隔（规格：3 秒） */
  pollIntervalMs: 3_000,
  /** outbox / status.json 写盘节流（规格：最多每 3 秒一次）。progress.jsonl 不节流。 */
  throttleMs: 3_000,
  /** 没有批准记录就不投（默认 true，和"批准前不投递"的规格一致） */
  requireApproval: true,
  /** 回传正文上限（字符）：只作用于 outbox 摘要；`结果.md` 不截断 */
  maxResultChars: 8_000,
  /** 一条任务卡多久算超时（0 = 不判） */
  staleActiveMs: 30 * 60_000,
  /** 建会话/投递失败重试几次（刚重启时服务可能还没就绪） */
  maxDispatchAttempts: 3,
  /** 日志。空 = 不写文件 */
  logFile: '',
  /** 心跳文件（写"我还活着 + 当前在跑哪几条"，排障第一现场） */
  heartbeatFile: '',
  /** 心跳间隔 */
  heartbeatIntervalMs: 30_000,
  /** 停开关：文件存在就不再投递（删掉即恢复，不用重启） */
  killSwitchFile: '',

  // ── 协议 v2（需求书 #50） ─────────────────────────────────────
  /** true = 一任务一会话（v2）；false = 旧行为（固定会话、单任务串行，秒回滚） */
  sessionPerTask: true,
  /** 任务目录父目录（任务目录 = <workspaceRoot>/<taskId>）。空 = bridgeDir 的上一级 */
  workspaceRoot: '',
  /** 同时最多跑几个任务会话（默认 2）；多出来的保持 queued，不报错 */
  maxConcurrentTasks: 2,
  /** 新会话用的 agent preset（工具面）。桌面实例默认 = standard（读 asar 核实，2026-11-08） */
  agentPreset: 'standard',
  /** L1/L2 任务会话的**权限 preset**（沙箱+审批一起设）。L1/L2 已做过任务级审批，工具级不再弹批 */
  taskPermissionPreset: 'danger-full-access',
  /** L3 高风险任务会话的权限 preset：保留工具级审批（双保险） */
  highRiskPermissionPreset: 'workspace-write',
  /** 权限 preset 服务不可用时，退回只设 approval 策略（'never' / 'ask' / '' = 不动） */
  lowRiskApprovalPolicy: 'never',
  highRiskApprovalPolicy: '',
  /** 会话标题模板里的前缀（标题 = <prefix><taskId>） */
  sessionTitlePrefix: 'handoff-',
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }

  /**
   * 取数字配置。
   *
   * ⚠️ 不能用 `Number(x) || 默认值`：`0` 是合法值（`throttleMs: 0` = 关节流，
   * `staleActiveMs: 0` = 不判超时），用 `||` 会把 0 悄悄换成默认值，
   * 现场表现是"配了关不掉"。这个坑联调测试直接踩到了。
   */
  function numberOr(value, fallback) {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }

  function log(message) {
    const line = `[${new Date().toISOString()}] ${message}`
    if (config.logFile) {
      try {
        mkdirSync(dirname(config.logFile), { recursive: true })
        appendFileSync(config.logFile, `${line}\n`, 'utf8')
      } catch {
        /* 日志写不了不能把桥搞崩 */
      }
    }
    try {
      ctx.logger?.info?.(`xiaoxing-bridge: ${message}`)
    } catch {
      /* 没有 logger 就算了 */
    }
  }

  /** 拿可选服务（Cordis 的 ctx.get：没挂载返回 undefined，不会抛）。 */
  function getService(serviceName) {
    try {
      return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
    } catch {
      return undefined
    }
  }

  const bridgeDir = String(config.bridgeDir ?? '').trim()
  const sessionPerTask = config.sessionPerTask !== false
  const legacySessionId = String(config.sessionId ?? '').trim()
  if (!bridgeDir) {
    log(`配置不全（bridgeDir=${JSON.stringify(bridgeDir)}）—— 跨实例桥不启动`)
    return
  }
  if (!sessionPerTask && !legacySessionId) {
    log('sessionPerTask=false 但没有 sessionId —— 旧模式不知道投给谁，跨实例桥不启动')
    return
  }

  const dirs = pathsOf(bridgeDir)
  try {
    ensureDirs(dirs)
  } catch (error) {
    log(`建不出共享目录（${bridgeDir}）：${error?.message} —— 跨实例桥不启动`)
    return
  }

  /**
   * 任务目录父目录。必须和小星侧配成同一个；没配时按 `bridgeDir` 的上一级推算
   * （现有布局就是 `...\自主工作空间\_bridge`），并打一行日志。
   */
  const workspaceRoot = String(config.workspaceRoot ?? '').trim() || dirname(bridgeDir)
  if (!String(config.workspaceRoot ?? '').trim()) log(`没配 workspaceRoot —— 按 bridgeDir 的上一级推算：${workspaceRoot}`)

  const killed = () => Boolean(config.killSwitchFile) && existsSync(config.killSwitchFile)

  let stopped = false
  let tickTimer = null
  let heartbeatTimer = null
  let ticking = false

  /** 设置新会话标题（`handoff-<taskId>`，GUI 里好找）。失败只记日志，不影响任务。 */
  function applySessionTitle(agent, taskId) {
    const title = `${String(config.sessionTitlePrefix ?? 'handoff-')}${taskId}`
    const titles = getService('sessionTitle')
    if (titles?.rename) {
      try {
        titles.rename(agent.session, title)
        return true
      } catch (error) {
        log(`设置会话标题失败（${title}）：${error?.message}`)
      }
    } else {
      log(`没有 sessionTitle 服务 —— 新会话标题没设成 ${title}（不影响任务）`)
    }
    return false
  }

  /**
   * 显式设置新会话的**权限 preset**（需求书 §3.4：必须显式传，并写进交付说明）。
   *
   * L1/L2 → `taskPermissionPreset`（默认 danger-full-access，approval=never，不逐个弹批）；
   * L3    → `highRiskPermissionPreset`（默认 workspace-write，approval=ask，保留工具级审批）。
   */
  function applyTaskPermission(agent, risk, permission = '') {
    // 2026-11-08 用户可随时二选一：full = danger-full-access / workspace = workspace-write
    const override = String(permission ?? '').trim()
    const presetName = override === 'full'
      ? String(config.taskPermissionPreset).trim()
      : override === 'workspace'
        ? String(config.highRiskPermissionPreset).trim()
        : String(risk === 'high' ? config.highRiskPermissionPreset : config.taskPermissionPreset).trim()
    const presets = getService('permissionPresets')
    if (presets?.set && presetName) {
      try {
        presets.set(agent.session, presetName)
        log(`任务会话权限 preset → ${presetName}（risk=${risk ?? 'unknown'}）`)
        return true
      } catch (error) {
        log(`设置权限 preset 失败（${presetName}）：${error?.message} —— 退回 approval 策略`)
      }
    }
    const policy = String(risk === 'high' ? config.highRiskApprovalPolicy : config.lowRiskApprovalPolicy).trim()
    const approval = getService('approval')
    if (approval?.setPolicy && policy) {
      try {
        approval.setPolicy(agent, policy)
        log(`任务会话 approval 策略 → ${policy}（risk=${risk ?? 'unknown'}）`)
        return true
      } catch (error) {
        log(`设置 approval 策略失败（${policy}）：${error?.message}`)
      }
    }
    return false
  }

  /**
   * 任务用哪个模型（2026-11-08 用户选 B+C）。
   *
   * B 按风险路由：`lowRiskModel` / `highRiskModel`（别名，见 `modelPresets`）；
   * C 任务级覆盖：inbox 的 `model` 可以是别名（fast/best）或 `provider/model`，
   *   `effort` 覆盖思考档位（low/medium/high）。
   * 都没配就返回 null → 用实例默认模型（旧行为）。
   */
  function resolveModelChoice(task) {
    const presets = config.modelPresets && typeof config.modelPresets === 'object' ? config.modelPresets : {}
    const raw = String(task?.model ?? '').trim()
    let choice = null
    if (raw) {
      const alias = presets[raw]
      if (alias && typeof alias === 'object') choice = { ...alias }
      else if (raw.includes('/')) {
        const [provider, model] = raw.split('/', 2)
        choice = { provider: provider.trim(), model: model.trim() }
      } else choice = { model: raw }
    } else {
      const riskKey = task?.risk === 'high' ? 'highRiskModel' : 'lowRiskModel'
      const aliasName = String(config[riskKey] ?? '').trim()
      if (aliasName && presets[aliasName]) choice = { ...presets[aliasName] }
    }
    const effort = String(task?.effort ?? '').trim()
    if (choice && effort) choice.reasoningEffort = effort
    return choice
  }

  /** 把模型选择应用到新会话上（失败只记日志，任务仍用默认模型跑）。 */
  async function applyTaskModel(sessionId, task) {
    const choice = resolveModelChoice(task)
    if (!choice) return false
    const controller = ctx.sessionController
    if (typeof controller?.selectModel !== 'function') {
      log(`没有 sessionController.selectModel —— ${task.taskId} 用默认模型（不影响任务）`)
      return false
    }
    const request = {
      sessionId,
      ...(choice.provider ? { provider: choice.provider } : {}),
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
    }
    try {
      await controller.selectModel(request)
      log(`任务模型 → ${request.provider ?? '（实例默认 provider）'}/${request.model ?? '（实例默认）'}${request.reasoningEffort ? ` effort=${request.reasoningEffort}` : ''}`)
      return true
    } catch (error) {
      log(`设置任务模型失败（${task.taskId}）：${error?.message} —— 用默认模型继续`)
      return false
    }
  }

  /**
   * 给一个任务新建独立会话（v2 的 dispatchTask）。
   *
   * **只建会话、不 followup**：运行器会先登记 active 再发正文，
   * 否则 turn/start、tool/call 可能在 flush 期间早到，被当成"别人的事件"丢掉。
   */
  async function dispatchTaskV2(task, workdir) {
    const createRequest = { cwd: workdir }
    const agentPreset = String(config.agentPreset ?? '').trim()
    if (agentPreset) createRequest.agentPreset = agentPreset

    // ⚠️ 2026-11-08 真机踩坑（交付后的第一次重启验收）：`ctx.sessionController` 是
    //    `SessionController` 服务，**没有 createSession**（那个方法在内部的
    //    `ApiSessionAgentController` 上，插件拿不到）。插件可见的是 Remote 方法
    //    `create({ cwd, agentPreset })` → `{ sessionId }`，然后 `resolveAgent(sessionId)` 拿 agent。
    //    保留 createSession 兜底：离线 e2e 的假 ctx / 未来版本若换回旧形状都能跑。
    const controller = ctx.sessionController
    let sessionId = ''
    let agent = null
    if (typeof controller.create === 'function') {
      const created = await controller.create(createRequest)
      sessionId = String(created?.sessionId ?? '')
      if (!sessionId) throw new Error('sessionController.create 没返回 sessionId')
      const resolved = await controller.resolveAgent(sessionId)
      agent = resolved?.agent ?? null
      if (!agent) throw new Error(`create 之后 resolveAgent 没给出 agent（${sessionId}）`)
    } else if (typeof controller.createSession === 'function') {
      const created = await controller.createSession(createRequest)
      agent = created?.agent ?? null
      if (!agent) throw new Error('createSession 没返回 agent')
      sessionId = agentSessionIdOf(agent)
      if (!sessionId) throw new Error('createSession 返回的会话没有 id')
    } else {
      throw new Error('sessionController 既没有 create 也没有 createSession —— DSH 接口变了')
    }
    applySessionTitle(agent, task.taskId)
    applyTaskPermission(agent, task.risk, task.permission)
    await applyTaskModel(sessionId, task)
    taskSessions.set(sessionId, { taskId: task.taskId, workdir })
    // 方案 3 真机修正（2026-11-08）：approval/request 是**按 agent 作用域**路由的 waterfall，
    // 插件级 ctx.on 收不到；必须挂在 agent.ctx 上。
    try {
      if (agent?.ctx?.on) {
        const disposeApproval = agent.ctx.on('approval/request', (req, next) => {
          try {
            return handleApprovalRequest(req)
          } catch (error) {
            log(`处理工具审批请求出错：${error?.message}`)
            return 'unavailable'
          }
        })
        taskApprovalDisposers.set(sessionId, disposeApproval)
      } else {
        log(`agent 没有 ctx.on —— ${task.taskId} 的审批不会被转告（退回弹窗行为）`)
      }
    } catch (error) {
      log(`挂审批监听失败（${task.taskId}）：${error?.message}`)
    }
    log(`为 ${task.taskId} 新建会话 ${sessionId}（cwd=${workdir}，agentPreset=${agentPreset || '（实例默认）'}）`)
    return {
      sessionId,
      agent,
      followup: (text) =>
        agent.followup(
          createUserMessage({
            content: [{ type: 'text', text }],
            // 自定义 source.kind：会话日志里能分清"用户打的"和"另一个实例投的"
            source: { kind: 'handoff' },
          }),
        ),
      flush: () => ctx.sessions.flush(agent.session),
      cancel: (cause) => agent.cancel?.(cause),
      whenIdle: () => agent.whenIdle?.(),
    }
  }

  /**
   * 任务终结后归档任务会话（2026-11-08 用户决定）。
   *
   * 背景：DSH 的硬约束是「一个工作区只能接收 cwd 恰好等于该目录的会话」
   * （`dsh-workspace`：`if (cwd !== this.record.path) throw`），所以
   * 「一任务一子目录 cwd」和「都归入共享分组」天生冲突（真机日志已证实）。
   * 用户改选：**任务结束就归档** —— 会话从「未分组」消失，结果都在任务目录里。
   *
   * 归档失败只记日志、不影响任务（体验问题，不是投递正确性）。
   */
  const archivedSessions = new Set()
  async function archiveTaskSession(sessionId, taskId) {
    if (!sessionId || config.archiveSessionOnDone === false) return false
    if (archivedSessions.has(sessionId)) return false
    const registry = ctx.workspaceRegistry
    if (typeof registry?.archiveSession !== 'function') {
      log(`没有 workspaceRegistry.archiveSession —— ${taskId} 的会话没归档（不影响任务）`)
      return false
    }
    try {
      await registry.archiveSession(sessionId)
      archivedSessions.add(sessionId)
      log(`任务会话已归档：${taskId}（${sessionId}）`)
      return true
    } catch (error) {
      log(`归档任务会话失败（${taskId}）：${error?.message} —— 不影响任务`)
      return false
    }
  }

  // ── 方案 3：工具级审批转告（2026-11-08 用户选）────────────────────────
  //
  // 任务会话里 DSH 弹审批时（workspace-write + approval=ask），桥不直接答：
  //   ① 挂起这个审批（返回一个 promise，DSH 会等它）
  //   ② 写 progress.jsonl + outbox.pendingApproval，小星轮询到后推给用户
  //   ③ 用户在 `_bridge/decisions/<approvalId>.json` 里给决定（小星写）
  //   ④ tick 扫到决定 → resolve('allowed-once' | 'rejected')
  // 超时（默认 10 分钟）按拒绝处理，避免任务永远挂着。
  const taskSessions = new Map() // sessionId → { taskId, workdir }
  const taskApprovalDisposers = new Map() // sessionId → dispose
  const pendingApprovals = new Map() // approvalId → { resolve, taskId, workdir, timer }
  let approvalSeq = 0
  const decisionsDir = join(dirs.root, 'decisions')

  function outboxFileOf(taskId) {
    return join(dirs.outboxDir, `${taskId}.json`)
  }

  function appendBridgeProgress(workdir, event) {
    try {
      mkdirSync(workdir, { recursive: true })
      appendFileSync(join(workdir, 'progress.jsonl'), `${JSON.stringify({ ts: Date.now(), ...event })}\n`, 'utf8')
    } catch (error) {
      log(`写 progress 失败（${workdir}）：${error?.message}`)
    }
  }

  async function setPendingApprovalInOutbox(taskId, pending) {
    try {
      const read = readJsonFile(outboxFileOf(taskId))
      const outbox = read.ok && read.value ? read.value : {}
      outbox.pendingApproval = pending
      outbox.updatedAt = Date.now()
      writeJsonAtomic(outboxFileOf(taskId), outbox)
    } catch (error) {
      log(`写 pendingApproval 失败（${taskId}）：${error?.message}`)
    }
  }

  function decidePendingApproval(approvalId, approved, note = '') {
    const pending = pendingApprovals.get(approvalId)
    if (!pending) return false
    pendingApprovals.delete(approvalId)
    clearTimeout(pending.timer)
    const outcome = approved ? 'allowed-once' : 'rejected'
    appendBridgeProgress(pending.workdir, {
      type: approved ? 'approval_allowed' : 'approval_rejected',
      text: note || (approved ? '用户批准了这个工具操作' : '用户拒绝了这个工具操作'),
      data: { approvalId, outcome },
    })
    pending.resolve(outcome)
    log(`工具审批 ${approvalId} → ${outcome}（task=${pending.taskId}）`)
    return true
  }

  async function handleApprovalRequest(req) {
    // 只看自己任务的会话；别的（用户自己的会话）交给下游处理
    const sessionId = req?.agent?.session?.id
    const info = sessionId ? taskSessions.get(sessionId) : undefined
    if (!info) return null // 返回 null 表示"不是我该答的"
    const approvalId = `apv_${Date.now()}_${++approvalSeq}`
    const toolName = String(req?.toolName ?? req?.tool ?? '（未知工具）')
    const reason = String(req?.reason ?? '')
    appendBridgeProgress(info.workdir, {
      type: 'approval_requested',
      tool: toolName,
      text: `需要审批：${toolName}${reason ? `（${reason}）` : ''} —— 等你点头（approvalId=${approvalId}）`,
      data: { approvalId, toolName, reason },
    })
    await setPendingApprovalInOutbox(info.taskId, { approvalId, toolName, reason, at: Date.now() })
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingApprovals.delete(approvalId)
        log(`工具审批 ${approvalId} 超时 → 按拒绝处理`)
        appendBridgeProgress(info.workdir, { type: 'approval_timeout', text: '审批超时，按拒绝处理', data: { approvalId } })
        resolve('rejected')
      }, Math.max(10_000, numberOr(config.toolApprovalTimeoutMs, 600_000)))
      pendingApprovals.set(approvalId, { resolve, taskId: info.taskId, workdir: info.workdir, timer })
    })
    await setPendingApprovalInOutbox(info.taskId, null)
    return outcome
  }

  /** tick 里扫决定文件（小星写入 `_bridge/decisions/<approvalId>.json`）。 */
  function drainApprovalDecisions() {
    if (pendingApprovals.size === 0) return
    let entries = []
    try {
      mkdirSync(decisionsDir, { recursive: true })
      entries = readdirSync(decisionsDir)
    } catch {
      return
    }
    for (const name of entries) {
      if (!name.endsWith('.json')) continue
      const approvalId = name.slice(0, -5)
      if (!pendingApprovals.has(approvalId)) continue
      try {
        const read = readJsonFile(join(decisionsDir, name))
        if (!read.ok || !read.value) continue
        const approved = read.value.approved === true || read.value.decision === 'approved'
        decidePendingApproval(approvalId, approved, String(read.value.note ?? ''))
        unlinkSync(join(decisionsDir, name))
      } catch (error) {
        log(`处理审批决定失败（${name}）：${error?.message}`)
      }
    }
  }

  /**
   * 旧模式（v1）的投递：固定会话、单任务串行。行为与旧版完全一致 —— 回滚用。
   */
  async function dispatchLegacy(task) {
    const resolved = await ctx.sessionController.resolveAgent(legacySessionId)
    if (!resolved?.agent) throw new Error(`resolveAgent 没给出 agent（${legacySessionId}）`)
    const message = createUserMessage({
      content: [{ type: 'text', text: composeTaskMessage(task) }],
      source: { kind: 'handoff' },
    })
    resolved.agent.followup(message)
    await ctx.sessions.flush(resolved.agent.session)
  }

  const runner = (() => {
    try {
      if (sessionPerTask) {
        return createTaskRunner({
          dirs,
          workspaceRoot,
          dispatchTask: dispatchTaskV2,
          sessionId: legacySessionId,
          requireApproval: config.requireApproval !== false,
          throttleMs: numberOr(config.throttleMs, DEFAULTS.throttleMs),
          maxResultChars: Math.max(200, numberOr(config.maxResultChars, DEFAULTS.maxResultChars)),
          staleActiveMs: numberOr(config.staleActiveMs, 0),
          maxDispatchAttempts: Math.max(1, numberOr(config.maxDispatchAttempts, DEFAULTS.maxDispatchAttempts)),
          maxConcurrentTasks: Math.max(1, numberOr(config.maxConcurrentTasks, DEFAULTS.maxConcurrentTasks)),
          log,
          isKilled: killed,
        })
      }
      return createRunner({
        dirs,
        sessionId: legacySessionId,
        dispatch: dispatchLegacy,
        requireApproval: config.requireApproval !== false,
        throttleMs: numberOr(config.throttleMs, DEFAULTS.throttleMs),
        maxResultChars: Math.max(200, numberOr(config.maxResultChars, DEFAULTS.maxResultChars)),
        staleActiveMs: numberOr(config.staleActiveMs, 0),
        maxDispatchAttempts: Math.max(1, numberOr(config.maxDispatchAttempts, DEFAULTS.maxDispatchAttempts)),
        log,
        isKilled: killed,
      })
    } catch (error) {
      // 构造失败只让这条桥不工作，**不能让整个 profile 加载失败**
      // —— 用户的会话在里面，插件崩了会把界面带下去
      log(`运行器建不起来：${error?.message} —— 跨实例桥不启动`)
      return null
    }
  })()
  if (!runner) return

  function beat() {
    if (!config.heartbeatFile) return
    try {
      mkdirSync(dirname(config.heartbeatFile), { recursive: true })
      writeFileSync(
        config.heartbeatFile,
        `${JSON.stringify(
          {
            at: new Date().toISOString(),
            protocolVersion: PROTOCOL_VERSION,
            bridgeDir,
            workspaceRoot,
            sessionPerTask,
            killed: killed(),
            requireApproval: config.requireApproval !== false,
            ...runner.status(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      )
    } catch (error) {
      log(`写心跳失败：${error?.message}`)
    }
  }

  async function tick() {
    if (stopped || ticking) return
    ticking = true
    try {
      const outcome = await runner.tick()
      drainApprovalDecisions()
      if (outcome?.dispatched) beat()
    } catch (error) {
      log(`tick 出错：${error?.stack ?? error}`)
    } finally {
      ticking = false
    }
  }

  // 会话事件：进度 / 终态的唯一来源（v2 按 sessionId 路由到对应任务）
  const disposeEvents = ctx.on('session/event', (session, event) => {
    try {
      const snapshot = runner.onEvent(session?.id, event)
      if (snapshot) {
        beat()
        // 结算快照 = 任务终态 → 归档任务会话（2026-11-08 用户决定）
        // ⚠️ 结算 outbox 快照里可能没 sessionId（outbox 字段不含它）→ 用事件自带的 session.id
        const settledSessionId = snapshot.sessionId ?? session?.id
        if (settledSessionId) archiveTaskSession(settledSessionId, snapshot.taskId ?? '').catch(() => {})
      }
    } catch (error) {
      log(`处理会话事件出错（${event?.type}）：${error?.message}`)
    }
  })
  ctx.effect(() => disposeEvents, 'xiaoxing-bridge: session/event')

  // 方案 3：任务会话的工具审批 → 转告小星 → 用户点头（见 handleApprovalRequest）
  // ⚠️ 2026-11-08 真机：GUI 客户端是应答者，会先接走审批；插件级 + agent 级两处都挂，
  //    谁的顺序靠前谁先答（waterfall 返回结果即短路）。
  const disposeApprovals = ctx.on('approval/request', (req, next) => {
    try {
      const sessionId = req?.agent?.session?.id
      const info = sessionId ? taskSessions.get(sessionId) : undefined
      if (!info) return next() // 不是任务会话的审批 → 交给下游（用户自己的会话照旧弹窗）
      log(`收到任务审批请求：${req?.toolName ?? '?'}（task=${info.taskId}, session=${sessionId}）`)
      return handleApprovalRequest(req)
    } catch (error) {
      log(`处理工具审批请求出错：${error?.message}`)
      return 'unavailable'
    }
  })
  ctx.effect(() => disposeApprovals, 'xiaoxing-bridge: approval/request')

  tickTimer = setInterval(() => {
    tick().catch((error) => log(`tick 抛了：${error?.message}`))
  }, Math.max(500, numberOr(config.pollIntervalMs, DEFAULTS.pollIntervalMs)))
  tickTimer.unref?.()

  heartbeatTimer = setInterval(beat, Math.max(5_000, numberOr(config.heartbeatIntervalMs, DEFAULTS.heartbeatIntervalMs)))
  heartbeatTimer.unref?.()

  // 启动先跑一次：把上次没跑完的 running 标成 failed(bridge_restart)，并接手已排队的任务
  tick().catch((error) => log(`首轮 tick 抛了：${error?.message}`))
  beat()

  log(
    `跨实例桥起来了：共享目录 ${bridgeDir}，` +
      (sessionPerTask
        ? `**一任务一会话**（最多同时 ${Math.max(1, numberOr(config.maxConcurrentTasks, DEFAULTS.maxConcurrentTasks))} 条），` +
          `任务根目录 ${workspaceRoot}，agentPreset=${String(config.agentPreset ?? '').trim() || '（实例默认）'}，` +
          `权限 preset：普通=${String(config.taskPermissionPreset ?? '').trim() || '（不改）'} / 高风险=${String(config.highRiskPermissionPreset ?? '').trim() || '（不改）'}，`
        : `旧模式（固定会话 ${legacySessionId}、串行），`) +
      `每 ${Math.round(numberOr(config.pollIntervalMs, DEFAULTS.pollIntervalMs) / 1000)} 秒扫一次，` +
      `${config.requireApproval !== false ? '要求批准' : '⚠️ 不要求批准（requireApproval=false）'}`,
  )
  if (killed()) log(`⚠️ 停开关已存在（${config.killSwitchFile}）—— 不投递`)

  ctx.effect(() => () => {
    stopped = true
    if (tickTimer) clearInterval(tickTimer)
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    runner.dispose()
    // 主动停止时删心跳（"没有心跳"和"心跳很旧"含义不同）
    try {
      if (config.heartbeatFile && existsSync(config.heartbeatFile)) unlinkSync(config.heartbeatFile)
    } catch {
      /* 删不掉无所谓 */
    }
    log('跨实例桥停了')
  })
}
