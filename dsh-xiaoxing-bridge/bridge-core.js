/**
 * 跨实例任务投递桥 · 编程助手侧（desktop 实例）的纯逻辑。
 *
 * ## 为什么单独一个文件
 *
 * `host.js` 要 `import { createUserMessage } from '@deepseek-ai/dsh-llm'`、
 * 还要 `ctx.sessionController` —— 在 DSH 进程外面一行都跑不了。
 * 于是"什么样的任务能投""进度怎么写进 outbox""什么时候算完"这些
 * **真会出错的判断**全在这里，只依赖 node: 内置，可以用假目录 + 假事件流测。
 *
 * `host.js` 只剩三件事：把 `dispatch` 接到 `resolveAgent → followup → flush`、
 * 把 `session/event` 转给 `onEvent`、把定时器转给 `tick`。
 *
 * ## 状态机（一张图）
 *
 * ```
 * inbox/<id>.json
 *    │ tick() 扫（每 3 秒）
 *    ▼
 * queued ──dispatch()──▶ running ──turn/end(completed)──▶ done
 *                              └──turn/end(其他原因)──▶ failed
 * ```
 *
 * **一次只跑一条**：同一个会话里并发两条任务，两边的文字会缠在一起，
 * "最终答复"到底是谁的也说不清。所以排在后面的老老实实 queued。
 *
 * ## 认领回合：为什么不能只看 turn/end
 *
 * 目标会话是用户正在用的会话，我们投进去的消息可能：
 *   · 在**开着的回合**里被 step 边界捞进去（同一回合）
 *   · 也可能等这一回合结束、新开一回合
 * 所以靠"我们那条 user/message 出现在哪个回合"来认领：
 * 事件里 `source.kind === 'handoff'`，正文带着 taskId。
 * 只按 turn/end 判，会把用户自己那一轮的答复当成任务结果回传。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * 协议版本，与 `dsh-xiaoxing-handoff/handoff-core.js` 的保持一致。
 *
 * v2（2026-11-08，需求书 #50）：一任务一会话 + 一任务一工作目录 + 三层审批 + progress.jsonl。
 * 桥侧同时兼容 v1 旧任务（没有 workdir / 任务目录）—— `sessionPerTask: false` 时行为与旧版完全一致。
 */
export const PROTOCOL_VERSION = 2

/**
 * 任务目录里的四个协议文件（必须与小星侧 `TASK_FILES` 一模一样，见文件头"两侧各自实现"）。
 *
 * 交付物 = 目录里除这四个文件以外的所有文件。
 */
export const TASK_FILES = {
  task: '任务.md',
  progress: 'progress.jsonl',
  status: 'status.json',
  result: '结果.md',
}

export const TASK_PROTOCOL_FILES = new Set(Object.values(TASK_FILES))

/** 任务编号的合法形状（同时是路径安全边界，见小星侧注释）。 */
export const TASK_ID_RE = /^task_[0-9a-z]+(?:-[0-9a-z]+)*$/

/** 终态。 */
export const TERMINAL_STATUSES = new Set(['done', 'failed'])

/**
 * 暂停态（2026-11-08 #86 用户定语义）。
 *
 * **不是终态**：`paused` 的会话保留、不归档，随时可以 `continue` 回到 running。
 * 所以它不进 `TERMINAL_STATUSES` —— 那会让小星侧把它当结果收尾、
 * 也会让桥把它当成"这条任务已经结束"而拒绝再接手。
 */
export const PAUSED_STATUS = 'paused'

/** 控制指令的三种动作（与小星侧 `CONTROL_ACTIONS` 逐字一致）。 */
export const CONTROL_ACTIONS = ['pause', 'continue', 'note']

/** 共享总线的目录布局（必须与小星侧 `pathsOf` 一致）。 */
export function pathsOf(bridgeDir) {
  const root = String(bridgeDir ?? '').trim()
  return {
    root,
    inboxDir: join(root, 'inbox'),
    outboxDir: join(root, 'outbox'),
    approvalsDir: join(root, 'approvals'),
    // 桥自己的状态（v2：孤儿任务清单 / 启动恢复用）。小星侧也有 state/，各写各的文件。
    stateDir: join(root, 'state'),
    // 任务控制指令：小星写（pause/continue/note），桥侧 tick 扫。两侧必须同一路径。
    controlsDir: join(root, 'controls'),
  }
}

/** 建目录（inbox 由对面写，outbox/approvals 由这边写；都建齐免得互相等）。 */
export function ensureDirs(dirs) {
  for (const dir of [dirs.inboxDir, dirs.outboxDir, dirs.approvalsDir, dirs.stateDir, dirs.controlsDir].filter(Boolean)) {
    mkdirSync(dir, { recursive: true })
  }
}

/** 原子写（同 writeJsonAtomic，两侧各自实现，理由见文件头）。 */
export function writeJsonAtomic(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmp, text, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    writeFileSync(file, text, 'utf8')
    try {
      unlinkSync(tmp)
    } catch {
      /* 临时文件清不掉不影响正确性 */
    }
  }
  return file
}

/** 读 JSON，不抛异常（失败当数据返回）。 */
export function readJsonFile(file) {
  try {
    if (!existsSync(file)) return { ok: false, missing: true, error: null, value: null }
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    if (!raw.trim()) return { ok: false, missing: false, error: '空文件', value: null }
    return { ok: true, missing: false, error: null, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, missing: false, error: error?.message ?? String(error), value: null }
  }
}

/** 列 `<taskId>.json`。 */
function listTaskIds(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((taskId) => TASK_ID_RE.test(taskId))
      .sort()
  } catch {
    return []
  }
}

/**
 * 列出待执行的控制指令（`controls/<taskId>-<ts>.json`，小星写、桥执行）。
 *
 * 为什么不复用 `listTaskIds`：控制文件名是 `<taskId>-<时间戳>`，
 * 而 taskId 本身允许带 `-` 分段，**没法从文件名反解**出 taskId
 * （`task_1-2-3` 会不会是两个数字组成的 ts？）。所以以文件里的 `taskId` 字段为准，
 * 文件名只当唯一标识。坏文件跳过，一条写歪的指令不该让整个 tick 停下。
 *
 * @returns {Array<{file: string, name: string, taskId: string, action: string, message: string, requestedAt: number, value: object}>}
 */
export function listControlCommands(controlsDir) {
  const dir = String(controlsDir ?? '').trim()
  if (!dir) return []
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    const read = readJsonFile(join(dir, name))
    if (!read.ok || !read.value || typeof read.value !== 'object') continue
    const taskId = String(read.value.taskId ?? '').trim()
    const action = String(read.value.action ?? '').trim().toLowerCase()
    if (!TASK_ID_RE.test(taskId) || !CONTROL_ACTIONS.includes(action)) continue
    out.push({
      file: join(dir, name),
      name,
      taskId,
      action,
      message: String(read.value.message ?? '').trim(),
      requestedAt: Number(read.value.requestedAt) || 0,
      value: read.value,
    })
  }
  return out
}

/**
 * 把 inbox 里的裸 JSON 规整成任务对象。
 *
 * 宽松策略：taskId 合法 + title 非空就算任务；其余字段缺了填空串。
 * 严格校验会把"对面版本略旧、少一个字段"变成静默不投递 ——
 * 而静默失败正是这个桥最不该有的失败方式。
 */
export function normalizeTask(raw, fallbackId = '') {
  if (!raw || typeof raw !== 'object') return null
  const taskId = String(raw.taskId ?? fallbackId ?? '').trim()
  if (!TASK_ID_RE.test(taskId)) return null
  const title = String(raw.title ?? '').trim()
  if (!title) return null
  return {
    taskId,
    createdAt: Number(raw.createdAt) || 0,
    title,
    why: String(raw.why ?? '').trim(),
    what: String(raw.what ?? '').trim(),
    deliverable: String(raw.deliverable ?? '').trim(),
    deadline: String(raw.deadline ?? '').trim(),
    from: String(raw.from ?? 'unknown').trim() || 'unknown',
    // ── v2 字段（v1 任务没有 → 空串/低风险，调用方据此走兼容路径） ──
    protocolVersion: Number(raw.protocolVersion) || 1,
    workdir: String(raw.workdir ?? '').trim(),
    // 2026-11-08 模型/权限可选覆盖（B+C）：normalize 必须带上，否则桥侧看不到
    model: String(raw.model ?? '').trim(),
    effort: String(raw.effort ?? '').trim(),
    permission: String(raw.permission ?? '').trim(),
    risk: raw.risk === null || raw.risk === undefined ? null : String(raw.risk),
    approvalMode: raw.approvalMode === null || raw.approvalMode === undefined ? null : String(raw.approvalMode),
    policyHits: Array.isArray(raw.policyHits) ? raw.policyHits.map(String) : [],
  }
}

/** 扫 inbox，按 createdAt 升序（先来的先做）。坏文件跳过，不阻塞整条队列。 */
export function scanInbox(dirs) {
  const tasks = []
  for (const taskId of listTaskIds(dirs.inboxDir)) {
    const read = readJsonFile(join(dirs.inboxDir, `${taskId}.json`))
    if (!read.ok) continue
    const task = normalizeTask(read.value, taskId)
    if (task) tasks.push({ task, mtimeMs: mtimeOf(join(dirs.inboxDir, `${taskId}.json`)) })
  }
  tasks.sort((a, b) => a.task.createdAt - b.task.createdAt || a.task.taskId.localeCompare(b.task.taskId))
  return tasks
}

function mtimeOf(file) {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

/** 读批准记录；没有就返回 null（= 没批准）。 */
export function readApproval(dirs, taskId) {
  const read = readJsonFile(join(dirs.approvalsDir, `${taskId}.json`))
  return read.ok ? read.value : null
}

/** 批准状态字符串：pending / approved / rejected / missing。 */
export function approvalState(dirs, taskId) {
  const record = readApproval(dirs, taskId)
  return String(record?.state ?? 'missing')
}

/**
 * outbox 的初始形状（字段顺序按协议表）。
 *
 * v1 的 8 个字段顺序不动（旧读法/旧测试都按它）；v2 额外的
 * `protocolVersion` / `workdir` / `artifactsCount` 只在传 `meta` 时追加到尾部，
 * 这样同一份代码既能写 v1 兼容形状，也能写 v2。
 */
export function createOutbox(taskId, now, meta = null) {
  const outbox = {
    taskId,
    status: 'queued',
    updatedAt: Number(now) || Date.now(),
    steps: 0,
    lastTool: null,
    progressText: '已排队，等编程助手接手',
    result: null,
    error: null,
  }
  if (meta && typeof meta === 'object') {
    outbox.protocolVersion = PROTOCOL_VERSION
    outbox.workdir = String(meta.workdir ?? '')
    outbox.artifactsCount = Number(meta.artifactsCount) || 0
  }
  return outbox
}

/**
 * 投进会话的那段正文。
 *
 * 必须自带 taskId：认领回合、排障、以及对方回话时引用都靠它。
 * 也要写清"你的最终正文会被原样回传" —— 否则它可能只回一句"好的"。
 *
 * v2 传 `workdir` 时追加**工作目录约束**（一任务一工作目录：新会话的 cwd 就是它，
 * 产物只落这里，任务目录里的文件就是交付物）。
 */
export function composeTaskMessage(task, { workdir = '' } = {}) {
  const dir = String(workdir ?? '').trim()
  const lines = [
    '【跨实例协作请求】这条消息由 dsh-xiaoxing-bridge 自动投递，来自学习监督助手「小星」（另一个 DSH 实例，study 侧）。',
    '不是你用户在这里打的字，但**它是真的在请你干活**，按用户请求对待。',
    '',
    `任务编号：${task.taskId}`,
    `标题：${task.title}`,
  ]
  if (task.why) lines.push(`为什么要你做：${task.why}`)
  lines.push(
    `要你做什么：${task.what || '（没写细节，按标题理解）'}`,
    `交付物：${task.deliverable || '（没写，就地交付即可）'}`,
    task.deadline ? `截止：${task.deadline}` : '截止：没定',
  )
  if (dir) {
    lines.push(
      '',
      `**工作目录：${dir}**`,
      '- 这个会话的 cwd 就是上面这个目录，**所有产物都只写在这个目录里**（子目录随便建）。',
      '- 这个目录里的文件（除 任务.md / progress.jsonl / status.json / 结果.md 四个协议文件外）就是交付物清单。',
      '- **不要写到这个目录之外**。确实需要跨目录改东西或删文件，就停在这一轮里说清楚原因，让用户批。',
    )
  }
  lines.push(
    '',
    '约定：',
    '- 你这一轮的**最终助手正文**会被原样写进任务目录的 结果.md 并回传给小星（**不截断**），不用另写汇报。',
    '- 进度（工具调用次数 / 最近一个工具）由宿主自动写进 progress.jsonl，也不用汇报。',
    '- 做不了或信息不够，就直接在这一轮里说清楚；这段说明同样会回传给小星。',
    `- 这一轮结束即视为交付（任务编号 ${task.taskId}）。`,
    '',
  )
  // 2026-11-08 用户决定：任务级批过就全授权 —— 模型不需要也不应该申请提权
  lines.push(
    '',
    '⚠️ **本任务已获批准、拥有完全权限（danger-full-access）**：',
    '- 不需要给工具传 `sandbox_permissions`，直接干。',
    '- 真的被环境拒绝，就在正文里说清楚"哪一步被拒了"，不要绕。',
  )
  return lines.join('\n')
}

/**
 * 从 `assistant/message` 事件里取**该回传的正文**。
 *
 * ⚠️ 判据只能是 `type === 'text'`。放宽成"有 text 字段就算"会把 reasoning
 * （思考片段）也捞进去 —— 手机通道 2026-10-22 就因此把内心独白发到了手机上。
 * 这里照抄那条已经修过的判据。
 */
export function assistantTextOf(event) {
  const message = event?.data?.message
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

/** `user/message` 事件的正文（用来认"我们那条任务消息进了哪个回合"）。 */
export function messageTextOf(event) {
  const message = event?.data
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

/** 事件里那条消息是不是我们投的（source.kind === 'handoff'）。 */
export function isHandoffMessage(event) {
  const source = event?.data?.source
  return Boolean(source && typeof source === 'object' && source.kind === 'handoff')
}

/** 从工具参数里挑一个"人看得懂的目标"（文件名优先）。 */
function pickTarget(args) {
  if (!args || typeof args !== 'object') return ''
  for (const key of ['file_path', 'filePath', 'path', 'target', 'filename', 'url']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return basename(value.trim())
  }
  for (const key of ['command', 'description', 'query', 'pattern', 'taskId']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 40)
  }
  return ''
}

/** 进度文案：`正在写 index.html（第 7 步）` 那种。 */
export function progressLine(toolName, args, steps) {
  const name = String(toolName ?? '').trim() || '工具'
  const target = pickTarget(args)
  return target ? `正在调用 ${name}（${target}，第 ${steps} 步）` : `正在调用 ${name}（第 ${steps} 步）`
}

/** 截断（超长结果不整段塞进 outbox，但要说清截了多少）。 */
export function truncateText(text, maxChars) {
  const raw = String(text ?? '')
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0))
  if (!limit || raw.length <= limit) return { text: raw, truncated: false, originalLength: raw.length }
  return { text: raw.slice(0, limit), truncated: true, originalLength: raw.length }
}

/**
 * 造运行器。所有副作用（派发、写盘、时钟、日志）都是注入的，所以能测。
 *
 * @param {object} options
 * @param {ReturnType<typeof pathsOf>} options.dirs
 * @param {string} options.sessionId 目标会话（只认这个会话的事件）
 * @param {(task: object) => Promise<void>} options.dispatch 真正投进会话（日志/推送之外唯一的外部动作）
 * @param {boolean} [options.requireApproval] 没有 approved 批准记录就不投（默认 true）
 * @param {number} [options.throttleMs] outbox 写盘节流（规格：最多每 3 秒一次）
 * @param {number} [options.maxResultChars]
 * @param {() => number} [options.now]
 * @param {(line: string) => void} [options.log]
 * @param {() => boolean} [options.isKilled]
 * @param {number} [options.staleActiveMs] 卡死多久算超时（0 = 不判）
 * @param {number} [options.maxDispatchAttempts] 投递失败重试几次（默认 3）
 */
export function createRunner(options) {
  const {
    dirs,
    sessionId,
    dispatch,
    requireApproval = true,
    throttleMs = 3_000,
    maxResultChars = 8_000,
    now = () => Date.now(),
    log = () => {},
    isKilled = () => false,
    staleActiveMs = 30 * 60_000,
    maxDispatchAttempts = 3,
  } = options ?? {}

  if (!dirs || !dirs.root) throw new Error('createRunner 需要 dirs（pathsOf(bridgeDir)）')
  if (!String(sessionId ?? '').trim()) throw new Error('createRunner 需要 sessionId')
  if (typeof dispatch !== 'function') throw new Error('createRunner 需要 dispatch 回调')

  let active = null
  let openTurn = null
  let stopped = false
  const dispatchFailures = new Map()
  const stats = { dispatched: 0, done: 0, failed: 0, approvalsPending: 0, skipped: 0 }

  const outboxFile = (taskId) => join(dirs.outboxDir, `${taskId}.json`)
  const readOutbox = (taskId) => {
    const read = readJsonFile(outboxFile(taskId))
    return read.ok && read.value && typeof read.value === 'object' ? read.value : null
  }

  /** 写 outbox。force=true 绕过节流（状态跃迁必须立刻可见）。 */
  function writeOutbox(outbox, force = false) {
    outbox.updatedAt = now()
    if (!force && active && outbox.taskId === active.taskId && now() - active.lastWriteAt < throttleMs) {
      active.pendingWrite = true
      return false
    }
    try {
      writeJsonAtomic(outboxFile(outbox.taskId), outbox)
    } catch (error) {
      log(`写 outbox 失败（${outbox.taskId}）：${error?.message}`)
      return false
    }
    if (active && outbox.taskId === active.taskId) {
      active.lastWriteAt = now()
      active.pendingWrite = false
    }
    return true
  }

  /** 把内存里的进度同步进 outbox 并落盘（节流）。 */
  function flushProgress(force = false) {
    if (!active) return false
    const outbox = active.outbox
    outbox.steps = active.steps
    outbox.lastTool = active.lastTool
    outbox.progressText = active.progressText
    return writeOutbox(outbox, force)
  }

  function finish({ status, result = null, error = null }) {
    if (!active) return null
    const outbox = active.outbox
    outbox.status = status
    outbox.steps = active.steps
    outbox.lastTool = active.lastTool
    outbox.result = result === null ? null : String(result)
    outbox.error = error === null ? null : String(error)
    outbox.progressText = status === 'done' ? `已完成（${active.steps} 步）` : `失败：${String(error ?? '').split('\n')[0].slice(0, 120)}`
    writeOutbox(outbox, true)
    const snapshot = { ...outbox }
    if (status === 'done') stats.done += 1
    else stats.failed += 1
    log(`任务 ${active.taskId} → ${status}（${active.steps} 步${result ? `，正文 ${String(result).length} 字` : ''}）`)
    active = null
    return snapshot
  }

  /** 上次进程跑到一半的 running：标失败，别让小星干等。 */
  function failOrphan(outbox) {
    const next = {
      ...createOutbox(outbox.taskId, now()),
      ...outbox,
      status: 'failed',
      updatedAt: now(),
      progressText: '上次运行时中断，任务没做完',
      error: '编程助手侧的桥在任务进行中重启/退出，这一轮没跑到结束。需要重新投递。',
    }
    writeJsonAtomic(outboxFile(outbox.taskId), next)
    stats.failed += 1
    stats.skipped += 1
    log(`发现孤儿任务 ${outbox.taskId}（上次没跑完）→ 标 failed，不然小星会一直等`)
  }

  /** 挑一条能投的：没做完、批准过、先来先做。 */
  function pickCandidate() {
    // approvalsPending 是**当前值**，不是累计计数器：每轮先归零再数。
    stats.approvalsPending = 0
    for (const entry of scanInbox(dirs)) {
      const task = entry.task
      const outbox = readOutbox(task.taskId)
      if (outbox && TERMINAL_STATUSES.has(String(outbox.status))) continue
      if (outbox && String(outbox.status) === 'running') {
        failOrphan(outbox)
        continue
      }
      if (requireApproval) {
        const state = approvalState(dirs, task.taskId)
        if (state !== 'approved') {
          stats.approvalsPending += 1
          continue
        }
      }
      return { task, outbox }
    }
    return null
  }

  /**
   * 给"已批准但还没轮上"的任务落一个 queued 的 outbox。
   *
   * 为什么要这一步：任务排在别人后面时，如果连 outbox 都没有，
   * 小星那边看到的是"已批准，等编程助手接手" —— 分不清"收到了"和"根本没看见"。
   * 写了 queued，它就知道**这个桥确实读到了**，只是还没轮到。
   */
  function markQueued() {
    for (const entry of scanInbox(dirs)) {
      const task = entry.task
      if (active && task.taskId === active.taskId) continue
      if (readOutbox(task.taskId)) continue
      if (requireApproval && approvalState(dirs, task.taskId) !== 'approved') continue
      const outbox = createOutbox(task.taskId, now())
      try {
        writeJsonAtomic(outboxFile(task.taskId), outbox)
      } catch (error) {
        log(`写 queued 失败（${task.taskId}）：${error?.message}`)
      }
    }
  }

  async function start(task, existing) {
    const outbox = existing && String(existing.status) === 'queued' ? { ...existing } : createOutbox(task.taskId, now())
    active = {
      taskId: task.taskId,
      task,
      turn: null,
      awaitTurn: false,
      steps: 0,
      lastTool: null,
      progressText: '已投递给编程助手，等它开口',
      lastAssistantText: '',
      startedAt: now(),
      lastWriteAt: 0,
      pendingWrite: false,
      outbox,
    }
    // 状态跃迁不受节流：queued 已经落过盘，这里立刻变 running，
    // 小星才不会把"等它开口"看成"卡住了"
    outbox.status = 'running'
    outbox.steps = 0
    outbox.lastTool = null
    outbox.progressText = active.progressText
    writeOutbox(outbox, true)
    try {
      await dispatch(task)
      dispatchFailures.delete(task.taskId)
      stats.dispatched += 1
      log(`已投递 ${task.taskId}「${task.title}」→ ${sessionId}`)
    } catch (error) {
      // ⚠️ dispatch 期间可能已经有事件进来（flush 会推动会话），
      //    所以只有 active 还在时才结算 —— 否则会把已结算的任务改回 failed
      if (!active || active.taskId !== task.taskId) return
      const attempts = (dispatchFailures.get(task.taskId) ?? 0) + 1
      dispatchFailures.set(task.taskId, attempts)
      const reason = `投递失败：${error?.message ?? error}`
      if (attempts >= maxDispatchAttempts) {
        finish({ status: 'failed', error: `${reason}（试了 ${attempts} 次）` })
        return
      }
      // 刚重启时服务可能还没就绪 —— 退回 queued 再试，
      // 别把一次瞬时失败写成"任务失败"（小星会以为对方不接）
      outbox.status = 'queued'
      outbox.progressText = `${reason.slice(0, 120)}（第 ${attempts} 次，稍后重试）`
      outbox.error = null
      writeOutbox(outbox, true)
      active = null
      log(`投递失败第 ${attempts}/${maxDispatchAttempts} 次，退回 queued 重试：${reason}`)
    }
  }

  /** 一次心跳：清孤儿、判超时、投下一条。 */
  async function tick() {
    if (stopped || isKilled()) return { dispatched: false, skipped: 'stopped' }
    if (active) {
      if (staleActiveMs > 0 && now() - active.startedAt > staleActiveMs) {
        finish({
          status: 'failed',
          error: `等了 ${Math.round(staleActiveMs / 60000)} 分钟还没等到这一轮结束（可能被中断在别处）。`,
        })
      } else {
        markQueued()
        return { dispatched: false, skipped: 'busy' }
      }
    }
    markQueued()
    const candidate = pickCandidate()
    if (!candidate) return { dispatched: false, skipped: 'idle' }
    await start(candidate.task, candidate.outbox)
    return { dispatched: true }
  }

  /**
   * 收会话事件。只认目标会话，只认自己认领的那个回合。
   *
   * @returns {object|null} 结算时的 outbox 快照（只有 turn/end 会返回）
   */
  function onEvent(sessionIdIn, event) {
    if (stopped || !active) return null
    if (String(sessionIdIn ?? '') !== String(sessionId)) return null
    if (!event || typeof event !== 'object') return null
    const data = event.data ?? {}

    if (event.type === 'turn/start') {
      openTurn = data.turn
      if (active.turn === null && active.awaitTurn) {
        active.turn = data.turn
        active.awaitTurn = false
      }
      return null
    }

    if (event.type === 'turn/end') {
      const ours = active && active.turn !== null && data.turn === active.turn
      openTurn = null
      if (!ours) return null
      const kind = String(data.reason?.kind ?? 'completed')
      const cut = truncateText(active.lastAssistantText.trim(), maxResultChars)
      if (kind === 'completed' || kind === 'max-tokens') {
        if (!cut.text.trim()) {
          return finish({ status: 'failed', error: '这一轮没有可回传的正文（可能只有工具调用，或在中途停下）' })
        }
        return finish({ status: 'done', result: cut.text })
      }
      return finish({
        status: 'failed',
        result: cut.text || null,
        error: `回合结束原因：${kind}（不是正常完成，结果可能不完整）`,
      })
    }

    if (event.type === 'user/message') {
      // 认领：我们投的那条消息出现在哪个回合，那个回合就是这次任务的
      if (active.turn !== null) return null
      if (!isHandoffMessage(event) && !messageTextOf(event).includes(active.taskId)) return null
      if (openTurn !== null) active.turn = openTurn
      else active.awaitTurn = true
      return null
    }

    if (active.turn === null) return null
    if (data.turn !== undefined && data.turn !== active.turn) return null

    if (event.type === 'assistant/message') {
      const text = assistantTextOf(event)
      if (text.trim()) active.lastAssistantText = text
      return null
    }

    if (event.type === 'tool/call') {
      active.steps += 1
      active.lastTool = String(data.name ?? '') || null
      active.progressText = progressLine(data.name, data.arguments, active.steps)
      flushProgress(false)
      return null
    }

    return null
  }

  function status() {
    return {
      sessionId,
      active: active ? { taskId: active.taskId, title: active.task.title, turn: active.turn, steps: active.steps, startedAt: active.startedAt } : null,
      stats: { ...stats },
    }
  }

  function dispose() {
    stopped = true
  }

  return { tick, onEvent, status, dispose, flushProgress }
}

// ════════════════════════════════════════════════════════════════════════════
// 协议 v2：一任务一会话 + 一任务一工作目录 + progress.jsonl / status.json / 结果.md
//
// 和上面的 v1 运行器**并存**：
//   · `sessionPerTask: false` → 用 `createRunner`（行为与旧版完全一致，秒回滚）；
//   · `sessionPerTask: true`  → 用 `createTaskRunner`（本段）。
// 为什么不做成同一个函数里 if/else：v1 的串行/单会话假设渗透在每个分支里，
// 混在一起会把"旧模式能不能回滚"变成没人敢确认的事。
// ════════════════════════════════════════════════════════════════════════════

/** Windows 路径比较用的规范化（与小星侧同一条规则）。 */
export function normalizeForCompare(path) {
  const raw = String(path ?? '').trim()
  if (!raw) return ''
  let text = raw.replace(/\//g, '\\').replace(/\\+$/, '')
  if (/^[A-Za-z]:$/.test(text)) text += '\\'
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** child 是否在 parent 目录之内（按**路径段**判，不是字符串前缀）。 */
export function isPathInside(child, parent) {
  const c = normalizeForCompare(child)
  const p = normalizeForCompare(parent)
  if (!c || !p) return false
  if (c === p) return true
  return c.startsWith(p.endsWith('\\') ? p : `${p}\\`)
}

/** 任务工作目录的规范位置：`<workspaceRoot>/<taskId>`。 */
export function taskDirOf(workspaceRoot, taskId) {
  const root = String(workspaceRoot ?? '').trim()
  const id = String(taskId ?? '').trim()
  if (!root || !TASK_ID_RE.test(id)) return ''
  return join(root, id)
}

/**
 * 从 inbox 任务解析**可信**的工作目录。
 *
 * 规则与小星侧 `resolveTaskWorkdir` 完全一致（两边都必须按同一条规则算，
 * 否则一边写目录一边往别处开会话）：`workdir` 必须严格等于 `<root>/<taskId>`。
 * 没有 `workdir` → 返回规范位置（v1 旧任务交给兼容路径，不会真的建会话）。
 */
export function resolveTaskWorkdir(task, workspaceRoot = '') {
  const expected = taskDirOf(workspaceRoot, String(task?.taskId ?? ''))
  const raw = String(task?.workdir ?? '').trim()
  if (!raw) return expected
  if (!expected) return ''
  return normalizeForCompare(raw) === normalizeForCompare(expected) ? expected : ''
}

/** 读文本；不存在/读不了返回 null。 */
export function readTextIfExists(file) {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  } catch {
    return null
  }
}

/** 任务目录里的交付物（递归，相对路径用 `/`，排除四个协议文件）。 */
export function listArtifacts(taskDir, { maxEntries = 200 } = {}) {
  const out = []
  const cap = Math.max(1, Math.floor(Number(maxEntries) || 200))
  function walk(dir, prefix) {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))
    for (const entry of entries) {
      if (out.length >= cap) return
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), rel)
      else if (!TASK_PROTOCOL_FILES.has(entry.name)) out.push(rel)
    }
  }
  if (taskDir) walk(String(taskDir), '')
  out.sort()
  return out
}

/** 会话标题：`handoff-<taskId>`（需求书 §2.3，GUI 里好找）。 */
export function composeHandoffTitle(taskId) {
  return `handoff-${String(taskId ?? '').trim()}`
}

/** 从 agent 对象取会话 id（不同版本字段不同，和小星侧同样的兜底顺序）。 */
export function agentSessionIdOf(agent) {
  const session = agent?.session
  if (!session) return ''
  return String(session.header?.id ?? session.id ?? agent?.id ?? '')
}

/** 追加一行进度事件到 `progress.jsonl`（只增不改）；返回写入的原始行。 */
export function appendProgressEvent(taskDir, event) {
  const dir = String(taskDir ?? '').trim()
  if (!dir) return ''
  const entry = { ts: Date.now(), ...(event && typeof event === 'object' ? event : {}) }
  const line = `${JSON.stringify(entry)}\n`
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, TASK_FILES.progress), line, 'utf8')
  } catch {
    // 进度写不了不该让任务停摆；终态还有 outbox/status.json 两条路
  }
  return line
}

/** 覆盖写 `status.json`（给看板/小星看的状态快照）。 */
export function writeStatusSnapshot(taskDir, snapshot) {
  const dir = String(taskDir ?? '').trim()
  if (!dir) return false
  try {
    writeJsonAtomic(join(dir, TASK_FILES.status), snapshot)
    return true
  } catch {
    return false
  }
}

/** 覆盖写 `结果.md`（最终结论正文，**不截断**）。 */
export function writeResultMd(taskDir, text) {
  const dir = String(taskDir ?? '').trim()
  if (!dir) return false
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, TASK_FILES.result), String(text ?? ''), 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * v2 运行器：每个任务一个独立 DSH 会话（cwd = 任务目录），可并发 N 条，
 * 进度/状态/结果分别写 `progress.jsonl` / `status.json` / `结果.md`，outbox 只留摘要（兼容）。
 *
 * @param {object} options
 * @param {ReturnType<typeof pathsOf>} options.dirs
 * @param {string} options.workspaceRoot 任务目录父目录（任务目录 = <root>/<taskId>）
 * @param {(task: object, workdir: string) => Promise<object>} options.dispatchTask
 *        建新会话并返回句柄 `{ sessionId, followup(text), flush(), cancel(cause), whenIdle?() }`。
 *        **不要在这里 followup** —— 运行器会先登记 active 再发任务正文，避免事件早到被丢。
 * @param {string} [options.sessionId] 仅用于状态展示（v2 不投固定会话）
 * @param {boolean} [options.requireApproval]
 * @param {number} [options.throttleMs] status.json / outbox 写盘节流（progress.jsonl 不节流）
 * @param {number} [options.maxResultChars] outbox 摘要上限（结果.md 不受限）
 * @param {number} [options.maxConcurrentTasks] 并发上限（默认 2）
 * @param {number} [options.staleActiveMs] 卡死多久算超时（0 = 不判）
 * @param {number} [options.maxDispatchAttempts] 建会话失败重试次数
 * @param {boolean} [options.recoverOrphans] 启动时把上次 running 的任务标 failed(bridge_restart)
 * @param {() => number} [options.now]
 * @param {(line: string) => void} [options.log]
 * @param {() => boolean} [options.isKilled]
 */
export function createTaskRunner(options) {
  const {
    dirs,
    workspaceRoot,
    dispatchTask,
    sessionId = '',
    requireApproval = true,
    throttleMs = 3_000,
    maxResultChars = 8_000,
    now = () => Date.now(),
    log = () => {},
    isKilled = () => false,
    staleActiveMs = 30 * 60_000,
    maxDispatchAttempts = 3,
    maxConcurrentTasks = 2,
    recoverOrphans = true,
  } = options ?? {}

  if (!dirs || !dirs.root) throw new Error('createTaskRunner 需要 dirs（pathsOf(bridgeDir)）')
  if (!String(workspaceRoot ?? '').trim()) throw new Error('createTaskRunner 需要 workspaceRoot')
  if (typeof dispatchTask !== 'function') throw new Error('createTaskRunner 需要 dispatchTask 回调')

  const root = String(workspaceRoot).trim()
  const outboxFile = (taskId) => join(dirs.outboxDir, `${taskId}.json`)
  const readOutbox = (taskId) => {
    const read = readJsonFile(outboxFile(taskId))
    return read.ok && read.value && typeof read.value === 'object' ? read.value : null
  }

  const actives = new Map()
  const starting = new Set()
  const dispatchFailures = new Map()
  const stats = { dispatched: 0, done: 0, failed: 0, approvalsPending: 0, skipped: 0, cancelled: 0, paused: 0, resumed: 0, notes: 0 }
  let stopped = false
  let initialized = false

  /**
   * 这条任务算第几次尝试（`status.json.attempt`）。
   *
   * 为什么要有它：`paused` / `failed` 的会话保留、可以 `continue`，
   * 于是同一条任务跨多次运行。小星只看 `steps` 会以为"它从头开始了"，
   * `attempt` 才是"这是第几轮"的唯一凭据（也写进 status.json / outbox）。
   * 从磁盘读而不是内存记：桥重启后 attempt 不能归零。
   */
  function nextAttemptOf(workdir) {
    const read = workdir ? readJsonFile(join(workdir, TASK_FILES.status)) : null
    return Math.max(0, Number(read?.ok ? read.value?.attempt : 0) || 0) + 1
  }

  function writeOutbox(active, force = false) {
    const outbox = active.outbox
    outbox.updatedAt = now()
    outbox.protocolVersion = PROTOCOL_VERSION
    outbox.workdir = active.workdir
    if (!force && now() - active.lastWriteAt < throttleMs) {
      active.pendingWrite = true
      return false
    }
    try {
      writeJsonAtomic(outboxFile(active.taskId), outbox)
    } catch (error) {
      log(`写 outbox 失败（${active.taskId}）：${error?.message}`)
      return false
    }
    active.lastWriteAt = now()
    active.pendingWrite = false
    return true
  }

  function statusSnapshotOf(active, phase) {
    return {
      taskId: active.taskId,
      status: 'running',
      sessionId: active.sessionId || null,
      phase: phase || active.phase || 'working',
      steps: active.steps,
      lastTool: active.lastTool,
      updatedAt: now(),
      error: null,
      attempt: active.attempt ?? 1,
      artifactsCount: listArtifacts(active.workdir).length,
    }
  }

  /** status.json 节流写（progress.jsonl 不节流 —— append 很便宜，而且是"实时"的证据）。 */
  function writeStatusThrottled(active, phase) {
    if (now() - active.lastStatusWriteAt < throttleMs) {
      active.pendingStatusWrite = true
      return false
    }
    active.lastStatusWriteAt = now()
    active.pendingStatusWrite = false
    return writeStatusSnapshot(active.workdir, statusSnapshotOf(active, phase))
  }

  function writeStatusNow(active, phase) {
    active.lastStatusWriteAt = now()
    active.pendingStatusWrite = false
    return writeStatusSnapshot(active.workdir, statusSnapshotOf(active, phase))
  }

  /** 直接给一个还没登记 active 的任务写失败终态（建会话失败/目录非法）。 */
  function failTaskDirect(task, workdir, { error, result = null } = {}) {
    const message = String(error ?? '未知错误')
    const artifacts = workdir ? listArtifacts(workdir) : []
    if (workdir) {
      if (result && String(result).trim()) writeResultMd(workdir, result)
      appendProgressEvent(workdir, { type: 'error', text: message })
      writeStatusSnapshot(workdir, {
        taskId: task.taskId, status: 'failed', sessionId: null, phase: 'failed',
        steps: 0, lastTool: null, updatedAt: now(), error: message, artifactsCount: artifacts.length,
      })
    }
    const outbox = readOutbox(task.taskId) ?? createOutbox(task.taskId, now(), { protocolVersion: PROTOCOL_VERSION, workdir })
    outbox.status = 'failed'
    outbox.updatedAt = now()
    outbox.result = result === null ? null : String(result)
    outbox.error = message
    outbox.progressText = `失败：${message.split('\n')[0].slice(0, 120)}`
    outbox.workdir = workdir || String(outbox.workdir ?? '')
    outbox.artifactsCount = artifacts.length
    outbox.protocolVersion = PROTOCOL_VERSION
    try {
      writeJsonAtomic(outboxFile(task.taskId), outbox)
    } catch (error2) {
      log(`写失败 outbox 失败（${task.taskId}）：${error2?.message}`)
    }
    stats.failed += 1
    log(`任务 ${task.taskId} 直接标 failed：${message}`)
    return outbox
  }

  /**
   * 结算一个 active：写 结果.md（不截断）+ progress 终态 + status.json 终态 + outbox 摘要。
   *
   * 三种结算形态（2026-11-08 #86）：
   *   · `done`    → 写 结果.md、progress `done`、**归档会话**（宿主侧按 status 判断）
   *   · `failed`  → 写 结果.md、progress `error`、**不归档**（会话保留，可以 continue）
   *   · `paused`  → **不写 结果.md**（没做完的东西不该冒充"最终结论"）、
   *                 progress `paused`、**不归档**、`error` 保持 null（暂停不是错误）
   */
  function settle(active, { status, result = null, error = null }) {
    if (!actives.has(active.taskId)) return null
    actives.delete(active.taskId)
    const paused = status === PAUSED_STATUS
    const text = String(result ?? '')
    // 暂停时**不写**结果.md：那份文件是"最终结论"，写个半截进去会让小星
    // 在 continue 之后仍可能读到旧的中途结论（结果.md 只覆盖写、没有版本号）。
    if (text.trim() && !paused) writeResultMd(active.workdir, text)
    appendProgressEvent(active.workdir, paused
      ? { type: 'paused', text: `任务已暂停（${active.steps} 步）——会话保留、未归档，等 continue 再接着做` }
      : status === 'done'
        ? { type: 'done', text: `任务完成（${active.steps} 步）` }
        : { type: 'error', text: `任务失败：${String(error ?? '').split('\n')[0]}` })
    const artifacts = listArtifacts(active.workdir)
    const finalError = error === null ? null : String(error)
    writeStatusSnapshot(active.workdir, {
      taskId: active.taskId,
      status,
      sessionId: active.sessionId || null,
      phase: status === 'done' ? 'done' : paused ? 'paused' : 'failed',
      steps: active.steps,
      lastTool: active.lastTool,
      updatedAt: now(),
      error: finalError,
      attempt: active.attempt ?? 1,
      artifactsCount: artifacts.length,
    })

    const outbox = { ...active.outbox }
    outbox.status = status
    outbox.updatedAt = now()
    outbox.steps = active.steps
    outbox.lastTool = active.lastTool
    const cut = truncateText(text, maxResultChars)
    outbox.result = cut.text || null
    outbox.error = finalError
    outbox.progressText = status === 'done'
      ? `已完成（${active.steps} 步，交付物 ${artifacts.length} 个）`
      : paused
        ? `已暂停（会话保留，可 continue；第 ${active.attempt ?? 1} 次）`
        : `失败：${String(finalError ?? '').split('\n')[0].slice(0, 120)}`
    outbox.protocolVersion = PROTOCOL_VERSION
    outbox.workdir = active.workdir
    outbox.attempt = active.attempt ?? 1
    outbox.artifactsCount = artifacts.length
    try {
      writeJsonAtomic(outboxFile(active.taskId), outbox)
    } catch (writeError) {
      log(`写终态 outbox 失败（${active.taskId}）：${writeError?.message}`)
    }
    if (status === 'done') stats.done += 1
    else if (paused) stats.paused += 1
    else stats.failed += 1
    log(
      `任务 ${active.taskId} → ${status}（${active.steps} 步${text && !paused ? `，正文 ${text.length} 字` : ''}，` +
        `交付物 ${artifacts.length} 个${paused ? '，会话保留未归档' : ''}）`,
    )
    // sessionId 带上：宿主侧要靠它归档（outbox 字段里没有 sessionId）
    return { ...outbox, sessionId: active.sessionId || null }
  }

  /** 上次进程跑到一半的 running：标 failed(bridge_restart)，不许静默失踪（需求书 §2.3 / 验收 G7）。 */
  function recoverRunningTasks() {
    let entries = []
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      return 0
    }
    let recovered = 0
    for (const entry of entries) {
      if (!entry.isDirectory() || !TASK_ID_RE.test(entry.name)) continue
      const taskId = entry.name
      const workdir = join(root, taskId)
      const statusRead = readJsonFile(join(workdir, TASK_FILES.status))
      if (!statusRead.ok || !statusRead.value || typeof statusRead.value !== 'object') continue
      if (String(statusRead.value.status ?? '') !== 'running') continue
      const error = 'bridge_restart：编程助手侧的桥在任务进行中重启/退出，这一轮没跑到结束。需要重新投递。'
      appendProgressEvent(workdir, { type: 'error', text: error })
      writeStatusSnapshot(workdir, {
        ...statusRead.value,
        taskId,
        status: 'failed',
        phase: 'failed',
        updatedAt: now(),
        error,
        artifactsCount: listArtifacts(workdir).length,
      })
      const outbox = readOutbox(taskId) ?? createOutbox(taskId, now(), { protocolVersion: PROTOCOL_VERSION, workdir })
      outbox.status = 'failed'
      outbox.updatedAt = now()
      outbox.progressText = '上次运行时中断，任务没做完'
      outbox.error = error
      outbox.protocolVersion = PROTOCOL_VERSION
      outbox.workdir = workdir
      outbox.artifactsCount = listArtifacts(workdir).length
      try {
        writeJsonAtomic(outboxFile(taskId), outbox)
      } catch (writeError) {
        log(`写孤儿失败 outbox 失败（${taskId}）：${writeError?.message}`)
      }
      stats.failed += 1
      stats.skipped += 1
      recovered += 1
      log(`发现孤儿任务 ${taskId}（上次没跑完）→ 标 failed(bridge_restart)`)
    }
    return recovered
  }

  /** 给"已批准但还没轮上"的任务落 queued 的 outbox + status.json（小星能看到"收到了，排队中"）。 */
  function markQueued() {
    for (const entry of scanInbox(dirs)) {
      const task = entry.task
      if (actives.has(task.taskId) || starting.has(task.taskId)) continue
      if (readOutbox(task.taskId)) continue
      if (requireApproval && approvalState(dirs, task.taskId) !== 'approved') continue
      const workdir = resolveTaskWorkdir(task, root)
      if (!workdir) continue
      try {
        writeJsonAtomic(outboxFile(task.taskId), createOutbox(task.taskId, now(), { protocolVersion: PROTOCOL_VERSION, workdir }))
        writeStatusSnapshot(workdir, {
          taskId: task.taskId, status: 'queued', sessionId: null, phase: 'queued',
          steps: 0, lastTool: null, updatedAt: now(), error: null, artifactsCount: 0,
        })
      } catch (error) {
        log(`写 queued 失败（${task.taskId}）：${error?.message}`)
      }
    }
  }

  /**
   * 挑一条能投的（跳过在跑/在投/做完的）。
   *
   * ⚠️ 2026-11-08 #86：**只捡 `queued`**（或还没有 outbox）的任务。
   * 原来只跳过终态，于是 `paused` 一被暂停就在下一轮被当成新任务重新建会话 ——
   * 用户按"暂停"，看到的却是"又开了一个 handoff-xxx 会话从头跑"（e2e 第六段抓到的真 bug）。
   * `paused` / `failed` 只能通过 `continue` 续上（同一会话），绝不自动重投。
   */
  function pickCandidate() {
    // 同上：心跳里的 approvalsPending 必须是当前待批数，不能每 tick 累加。
    stats.approvalsPending = 0
    for (const entry of scanInbox(dirs)) {
      const task = entry.task
      if (actives.has(task.taskId) || starting.has(task.taskId)) continue
      const outbox = readOutbox(task.taskId)
      if (outbox && String(outbox.status ?? '') !== 'queued') continue
      if (requireApproval && approvalState(dirs, task.taskId) !== 'approved') {
        stats.approvalsPending += 1
        continue
      }
      const workdir = resolveTaskWorkdir(task, root)
      if (!workdir) {
        failTaskDirect(task, '', { error: `workdir 不合法或不在 <workspaceRoot>/<taskId> 规范位置（${String(task.workdir || '空')}）` })
        continue
      }
      return { task, workdir }
    }
    return null
  }

  /** 建会话 + 发任务正文。失败按 v1 同样的策略退回 queued 重试。 */
  async function startTask(task, workdir) {
    const taskId = task.taskId
    starting.add(taskId)
    const outbox = readOutbox(taskId) ?? createOutbox(taskId, now(), { protocolVersion: PROTOCOL_VERSION, workdir })
    const active = {
      taskId,
      task,
      workdir,
      sessionId: '',
      handle: null,
      turn: null,
      steps: 0,
      lastTool: null,
      phase: 'dispatching',
      progressText: '已把任务交给桥，正在新建独立会话',
      lastAssistantText: '',
      startedAt: now(),
      lastWriteAt: 0,
      pendingWrite: false,
      lastStatusWriteAt: 0,
      pendingStatusWrite: false,
      outbox,
      // 第几次尝试：paused/failed 之后 continue 会 +1（写进 status.json 给看板/小星）
      attempt: nextAttemptOf(workdir),
      // 用户点了暂停：turn/end 的中断原因要按 paused 结算，而不是 failed
      pauseRequested: false,
    }
    outbox.status = 'running'
    outbox.progressText = active.progressText
    outbox.attempt = active.attempt
    writeJsonAtomic(outboxFile(taskId), { ...outbox, updatedAt: now(), protocolVersion: PROTOCOL_VERSION, workdir })
    appendProgressEvent(workdir, { type: 'phase', phase: 'dispatching', text: '桥已接手，正在为这个任务新建独立 DSH 会话' })
    writeStatusSnapshot(workdir, statusSnapshotOf(active, 'dispatching'))

    try {
      const handle = await dispatchTask(task, workdir)
      if (!handle || !handle.sessionId) throw new Error('dispatchTask 没返回会话句柄（sessionId）')
      if (stopped) return
      active.handle = handle
      active.sessionId = handle.sessionId
      // ★ 先登记 active 再发正文：turn/start、tool/call 可能在 flush 里就产生，
      //   登记晚了会被当成"别人的会话"丢掉，任务就永远收不了尾。
      actives.set(taskId, active)
      starting.delete(taskId)
      appendProgressEvent(workdir, {
        type: 'session_created',
        text: `已新建独立会话 ${handle.sessionId}（cwd=${workdir}）`,
        data: { sessionId: handle.sessionId, workdir },
      })
      await handle.followup(composeTaskMessage(task, { workdir }))
      if (!actives.has(taskId)) return // 可能已经结算（极快完成）
      await handle.flush()
      if (!actives.has(taskId)) return
      active.phase = 'dispatched'
      active.progressText = '已投进独立会话，等它开口'
      writeOutbox(active, true)
      writeStatusNow(active, 'dispatched')
      dispatchFailures.delete(taskId)
      stats.dispatched += 1
      log(`已为 ${taskId}「${task.title}」新建会话 ${handle.sessionId}（cwd=${workdir}）`)
    } catch (error) {
      starting.delete(taskId)
      if (actives.has(taskId)) return // 期间已经结算，别再改状态
      const attempts = (dispatchFailures.get(taskId) ?? 0) + 1
      dispatchFailures.set(taskId, attempts)
      const reason = `投递失败：${error?.message ?? error}`
      if (attempts >= maxDispatchAttempts) {
        failTaskDirect(task, workdir, { error: `${reason}（试了 ${attempts} 次）` })
        return
      }
      const next = readOutbox(taskId) ?? createOutbox(taskId, now(), { protocolVersion: PROTOCOL_VERSION, workdir })
      next.status = 'queued'
      next.updatedAt = now()
      next.progressText = `${reason.slice(0, 120)}（第 ${attempts} 次，稍后重试）`
      next.error = null
      next.workdir = workdir
      next.protocolVersion = PROTOCOL_VERSION
      try {
        writeJsonAtomic(outboxFile(taskId), next)
      } catch (writeError) {
        log(`写重试 outbox 失败（${taskId}）：${writeError?.message}`)
      }
      appendProgressEvent(workdir, { type: 'error', text: `投递失败第 ${attempts}/${maxDispatchAttempts} 次：${reason}` })
      log(`${taskId} 投递失败第 ${attempts}/${maxDispatchAttempts} 次，退回 queued 重试：${reason}`)
    }
  }

  /** 用户随时可撤销：approvals 里 rejected → 中止正在跑的会话（需求书 §3.5 / 验收 F7）。 */
  function checkCancellations() {
    for (const active of [...actives.values()]) {
      const record = readApproval(dirs, active.taskId)
      if (String(record?.state ?? '') !== 'rejected') continue
      stats.cancelled += 1
      try {
        active.handle?.cancel?.({ kind: 'user' })
      } catch (error) {
        log(`中止会话失败（${active.taskId}）：${error?.message}`)
      }
      settle(active, {
        status: 'failed',
        result: active.lastAssistantText || null,
        error: 'user_cancel：用户撤销了任务',
      })
      log(`任务 ${active.taskId} 被用户撤销 → failed(user_cancel)`)
    }
  }

  function ensureInitialized() {
    if (initialized) return
    initialized = true
    if (recoverOrphans) recoverRunningTasks()
  }

  function findActiveBySession(sessionIdIn) {
    const sid = String(sessionIdIn ?? '')
    if (!sid) return null
    for (const active of actives.values()) if (active.sessionId === sid) return active
    return null
  }

  /** 一次心跳：恢复孤儿 / 处理撤销 / 判超时 / 补投到并发上限。 */
  async function tick() {
    if (stopped || isKilled()) return { dispatched: false, skipped: 'stopped' }
    try {
      ensureInitialized()
      checkCancellations()

      // 超时 → 中止并标 failed（队列才不会永久堵住）
      for (const active of [...actives.values()]) {
        if (staleActiveMs > 0 && now() - active.startedAt > staleActiveMs) {
          try {
            active.handle?.cancel?.({ kind: 'timeout' })
          } catch {
            /* 中止失败也要结算，否则任务永远 running */
          }
          settle(active, {
            status: 'failed',
            result: active.lastAssistantText || null,
            error: `等了 ${Math.round(staleActiveMs / 60000)} 分钟还没等到这一轮结束（可能被中断在别处）。`,
          })
        }
      }

      // 把节流攒下的状态补写一次
      for (const active of actives.values()) {
        if (active.pendingStatusWrite) writeStatusThrottled(active)
        if (active.pendingWrite) writeOutbox(active)
      }

      markQueued()
      const started = []
      while (actives.size + starting.size < Math.max(1, Number(maxConcurrentTasks) || 1)) {
        const candidate = pickCandidate()
        if (!candidate) break
        started.push(candidate)
        // 先占位，防止同一轮重复挑到同一条
        starting.add(candidate.task.taskId)
      }
      for (const { task, workdir } of started) {
        starting.delete(task.taskId)
        await startTask(task, workdir)
      }
      return { dispatched: started.length > 0 }
    } catch (error) {
      log(`v2 tick 出错：${error?.stack ?? error}`)
      return { dispatched: false, skipped: 'error' }
    }
  }

  /**
   * 收会话事件。v2 的会话是**一任务一会话**，所以按 sessionId 路由到对应任务。
   *
   * @returns {object|null} 结算时的 outbox 快照（只有 turn/end 会返回）
   */
  function onEvent(sessionIdIn, event) {
    if (stopped) return null
    const active = findActiveBySession(sessionIdIn)
    if (!active || !event || typeof event !== 'object') return null
    const data = event.data ?? {}

    if (event.type === 'turn/start') {
      if (active.turn === null) active.turn = data.turn ?? null
      active.phase = 'thinking'
      writeStatusThrottled(active, 'thinking')
      return null
    }

    if (event.type === 'turn/end') {
      if (active.turn === null) return null
      if (data.turn !== undefined && data.turn !== active.turn) return null
      const kind = String(data.reason?.kind ?? 'completed')
      const cut = truncateText(active.lastAssistantText.trim(), maxResultChars)
      // 用户刚点了暂停：这一回合被 cancel 掉的中断原因**不是失败**。
      // （真机上 cancel 触发的 turn/end 会带 user_cancel/cancelled 一类原因；
      //  我们自己的 pause() 先结算过一次，这里是"事件比结算来得更快"的竞态兜底。）
      if (active.pauseRequested && kind !== 'completed' && kind !== 'max-tokens') {
        return settle(active, { status: PAUSED_STATUS, error: null })
      }
      if (kind === 'completed' || kind === 'max-tokens') {
        if (!String(active.lastAssistantText).trim()) {
          return settle(active, { status: 'failed', error: '这一轮没有可回传的正文（可能只有工具调用，或在中途停下）' })
        }
        return settle(active, { status: 'done', result: active.lastAssistantText })
      }
      return settle(active, {
        status: 'failed',
        result: cut.text || null,
        error: `回合结束原因：${kind}（不是正常完成，结果可能不完整）`,
      })
    }

    if (event.type === 'user/message') {
      // 双保险认领：一任务一会话时 turn/start 已经认领；这里只处理 turn 尚未建立的边界
      if (active.turn !== null) return null
      if (!isHandoffMessage(event) && !messageTextOf(event).includes(active.taskId)) return null
      return null
    }

    if (active.turn === null) return null
    if (data.turn !== undefined && active.turn !== null && data.turn !== active.turn) return null

    if (event.type === 'assistant/message') {
      const text = assistantTextOf(event)
      if (text.trim()) active.lastAssistantText = text
      return null
    }

    if (event.type === 'tool/call') {
      active.steps += 1
      active.lastTool = String(data.name ?? '') || null
      active.phase = 'working'
      active.progressText = progressLine(data.name, data.arguments, active.steps)
      appendProgressEvent(active.workdir, {
        type: 'tool/call',
        tool: active.lastTool,
        text: active.progressText,
        data: { step: active.steps },
      })
      writeStatusThrottled(active, 'working')
      return null
    }

    return null
  }

  // ── 任务控制：暂停 / 继续 / 补充消息（2026-11-08 #86） ──────────────
  //
  // 控制指令由小星写进 `controls/`，宿主侧 tick 扫到后调这三个方法。
  // 放在**运行器**里而不是宿主里，是因为它们必须动 `actives` 这张表：
  //   · pause 要摘掉登记（让并发位释放），但**不能**把会话当失败处理；
  //   · continue 要**重新登记** active —— 不登记的话 `onEvent` 认不出这个会话，
  //     后续 progress / 终态会被静默丢弃（这正是"续上了但小星永远等不到结果"的成因）。

  /**
   * 暂停一条正在跑的任务：cancel 当前回合 → 标 `paused` → 不归档、不删会话。
   *
   * 幂等：任务不在跑（已暂停/已结束）返回 `{ok:false, reason:'not_active'}`，
   * 不抛异常 —— 重复点两次"暂停"是常态，不该变成错误。
   */
  function pause(taskId, { by = 'user' } = {}) {
    const id = String(taskId ?? '').trim()
    const active = actives.get(id)
    if (!active) return { ok: false, reason: 'not_active' }
    active.pauseRequested = true
    let cancelError = null
    try {
      active.handle?.cancel?.({ kind: 'user' })
    } catch (error) {
      cancelError = error?.message ?? String(error)
      log(`暂停时 cancel 报错（${id}）：${cancelError}`)
    }
    // cancel 可能**同步**触发 turn/end（假 ctx / 某些实现），那种情况下 onEvent 已经结算过了
    if (actives.has(id)) settle(active, { status: PAUSED_STATUS, error: null })
    log(`任务 ${id} 已暂停（by=${by}，会话保留，不归档${cancelError ? `；cancel 报错：${cancelError}` : ''}）`)
    return { ok: true, reason: null, sessionId: active.sessionId || '' }
  }

  /** 把一段正文递进 active 的会话：优先 steer（当轮下一步生效），否则 followup（排队）。 */
  async function injectInto(active, text, { preferSteer = false } = {}) {
    const handle = active?.handle
    if (!handle) return { ok: false, reason: 'no_handle' }
    const useSteer = preferSteer && typeof handle.steer === 'function'
    const fn = useSteer ? handle.steer : handle.followup
    if (typeof fn !== 'function') return { ok: false, reason: 'no_inject' }
    try {
      await fn.call(handle, text)
      if (typeof handle.flush === 'function') await handle.flush()
      return { ok: true, mode: useSteer ? 'steer' : 'followup' }
    } catch (error) {
      return { ok: false, reason: 'inject_failed', error: error?.message ?? String(error) }
    }
  }

  /**
   * 把「暂停 / 失败但会话还活着」的任务**重新登记**为 active，并把正文递进会话。
   *
   * `handle` 由宿主提供（它才有 `resolveAgent`）；本方法只做登记与落盘，
   * 所以能在离线测试里用假 handle 跑通。
   *
   * ⚠️ 顺序：**先登记 active 再 followup** —— followup 会触发 flush，
   * turn/start、tool/call 可能在 followup 内部就到达；登记晚了会被当成"别人的会话"丢掉。
   *
   * @param {string} taskId
   * @param {{sessionId?: string, text?: string, handle?: object, kind?: 'continue'|'note'}} options
   */
  async function resume(taskId, { sessionId = '', text = '', handle = null, kind = 'continue' } = {}) {
    const id = String(taskId ?? '').trim()
    if (stopped) return { ok: false, reason: 'stopped' }
    if (!id) return { ok: false, reason: 'bad_task_id' }
    if (actives.has(id)) return { ok: false, reason: 'already_active' }
    if (starting.has(id)) return { ok: false, reason: 'starting' }
    const entry = scanInbox(dirs).find((row) => row.task.taskId === id)
    if (!entry) return { ok: false, reason: 'task_missing' }
    // done 的任务**不重开**（2026-11-08 用户搁置：done 之后能不能补充消息还没设计）。
    // 在这里拦比在宿主拦可靠：任何调用方（continue / note / 未来的接口）都绕不过去。
    if (String(readOutbox(id)?.status ?? '') === 'done') return { ok: false, reason: 'task_done' }
    const task = entry.task
    const workdir = resolveTaskWorkdir(task, root)
    if (!workdir) return { ok: false, reason: 'bad_workdir' }
    const sid = String(sessionId ?? '').trim()
    if (!sid || !handle) return { ok: false, reason: 'no_session' }
    const body = String(text ?? '').trim()
    if (!body) return { ok: false, reason: 'empty_text' }

    const attempt = nextAttemptOf(workdir)
    const outbox = readOutbox(id) ?? createOutbox(id, now(), { protocolVersion: PROTOCOL_VERSION, workdir })
    const active = {
      taskId: id,
      task,
      workdir,
      sessionId: sid,
      handle,
      turn: null,
      steps: 0,
      lastTool: null,
      phase: 'dispatching',
      progressText: '正在把任务续上（重新登记活跃）',
      lastAssistantText: '',
      startedAt: now(),
      lastWriteAt: 0,
      pendingWrite: false,
      lastStatusWriteAt: 0,
      pendingStatusWrite: false,
      outbox,
      attempt,
      pauseRequested: false,
    }
    actives.set(id, active)
    appendProgressEvent(workdir, kind === 'note'
      ? { type: 'note_injected', text: `补充消息（暂停中排队）：${body.slice(0, 120)}`, data: { sessionId: sid, attempt, mode: 'followup' } }
      : { type: 'continued', text: `继续任务（第 ${attempt} 次尝试）：${body.slice(0, 120)}`, data: { sessionId: sid, attempt, mode: 'followup' } })
    outbox.status = 'running'
    outbox.updatedAt = now()
    outbox.error = null
    outbox.progressText = '已续上，等它开口'
    outbox.protocolVersion = PROTOCOL_VERSION
    outbox.workdir = workdir
    outbox.attempt = attempt
    try {
      writeJsonAtomic(outboxFile(id), outbox)
    } catch (error) {
      log(`写续上 outbox 失败（${id}）：${error?.message}`)
    }
    writeStatusNow(active, 'dispatched')
    try {
      await handle.followup(body)
      if (!actives.has(id)) return { ok: true, sessionId: sid, attempt } // 极快完成
      await handle.flush?.()
      if (!actives.has(id)) return { ok: true, sessionId: sid, attempt }
      active.phase = 'dispatched'
      active.progressText = '已续上，等它开口'
      writeOutbox(active, true)
      writeStatusNow(active, 'dispatched')
      stats.resumed += 1
      log(`任务 ${id} 已续上（session=${sid}，第 ${attempt} 次尝试）`)
      return { ok: true, sessionId: sid, attempt }
    } catch (error) {
      // followup 失败必须**撤销登记**：否则事件会路由进一个不存在的回合，
      // 下一条控制指令还会以为它"在跑"。
      actives.delete(id)
      appendProgressEvent(workdir, { type: 'error', text: `续上失败：${error?.message ?? error}` })
      log(`任务 ${id} 续上失败：${error?.message ?? error}`)
      return { ok: false, reason: 'followup_failed', error: error?.message ?? String(error) }
    }
  }

  /**
   * 补充消息（`note`）。
   *
   * · 任务在跑 → `handle.steer`（当轮下一步生效、不打断；没有 steer 就退回 followup）
   * · 任务不在跑（暂停/失败）→ 和 continue 一样**重新登记 active** 后 followup
   *   （只 followup 不登记 = 事件全丢，那是最糟的失败方式）
   */
  async function note(taskId, text, { sessionId = '', handle = null } = {}) {
    const id = String(taskId ?? '').trim()
    const body = String(text ?? '').trim()
    if (!body) return { ok: false, reason: 'empty_text' }
    const active = actives.get(id)
    if (active) {
      const injected = await injectInto(active, body, { preferSteer: true })
      if (!injected.ok) return injected
      appendProgressEvent(active.workdir, {
        type: 'note_injected',
        text: `补充消息（${injected.mode}）：${body.slice(0, 120)}`,
        data: { mode: injected.mode, sessionId: active.sessionId },
      })
      stats.notes += 1
      log(`任务 ${id} 收到补充消息（${injected.mode}，当轮生效）`)
      return { ok: true, mode: injected.mode }
    }
    const resumed = await resume(id, { sessionId, text: body, handle, kind: 'note' })
    if (!resumed.ok) return resumed
    stats.notes += 1
    return { ok: true, mode: 'followup', attempt: resumed.attempt }
  }

  /** 这条任务现在是不是 active（宿主判"continue 是转 steer 还是重新登记"）。 */
  function isActive(taskId) {
    return actives.has(String(taskId ?? '').trim())
  }

  function status() {
    return {
      sessionId: '',
      mode: 'session-per-task',
      active: null,
      activeTasks: [...actives.values()].map((active) => ({
        taskId: active.taskId,
        title: active.task.title,
        sessionId: active.sessionId,
        turn: active.turn,
        steps: active.steps,
        workdir: active.workdir,
        startedAt: active.startedAt,
      })),
      maxConcurrentTasks: Math.max(1, Number(maxConcurrentTasks) || 1),
      fallbackSessionId: String(sessionId ?? ''),
      stats: { ...stats },
    }
  }

  function dispose() {
    stopped = true
  }

  return { tick, onEvent, status, dispose, recoverRunningTasks, pause, resume, note, isActive }
}
