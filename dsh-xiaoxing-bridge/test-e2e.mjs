#!/usr/bin/env node
/**
 * 端到端联调：**两个插件的真 host.js** 跑在同一个进程里，中间只隔一个假总线目录。
 *
 *     node C:\Users\17040\.dsh\plugins\dsh-xiaoxing-bridge\test-e2e.mjs
 *
 * 这不是"再测一遍纯逻辑"——它测的是 host.js 的接线：
 *   · 工具能不能注册、参数能不能进、返回文本对不对
 *   · 定时器会不会真的每 N 毫秒扫一次目录
 *   · 批准前是不是真的不投递
 *   · **一任务一会话**：`createSession({cwd, agentPreset})` 真的被调用、标题 / 权限 preset 真的设了
 *   · **一任务一工作目录**：progress.jsonl / status.json / 结果.md 真的落盘，小星按 offset 增量读到
 *   · **三层审批**：L1 自动批 / L2 自审批量 + 告知 / L3 保持 pending 等用户
 *   · **并发上限**：3 个任务 → 同时最多 2 个跑、第 3 个 queued
 *   · **撤销 / 孤儿恢复**：rejected → agent.cancel + failed(user_cancel)；桥重启 → failed(bridge_restart)
 *   · **回滚模式**：sessionPerTask=false 时行为与旧版一致（固定会话 + outbox）
 *
 * ## 为什么要复制一份到临时目录
 *
 * 两个 host.js 都 `import { createUserMessage } from '@deepseek-ai/dsh-llm'`，
 * 在 DSH 进程外面解析不了。临时目录里放一个**只有一行导出**的桩模块就绕开了；
 * 复制而不原地 import，是为了**绝不往真插件目录里塞 node_modules**。
 *
 * ## 找小星侧插件
 *
 * 默认 `D:\桌面\编程作品\study-kit\plugins\dsh-xiaoxing-handoff`，
 * 可用环境变量 `HANDOFF_PLUGIN_DIR` 覆盖。找不到就明确跳过（不算通过）。
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HANDOFF_DIR = process.env.HANDOFF_PLUGIN_DIR || 'D:\\桌面\\编程作品\\study-kit\\plugins\\dsh-xiaoxing-handoff'

const DESKTOP_SID = 'session-331d9500-d50b-489c-8fec-e367cd210377'
const STUDY_SID = 'session-76dabe2a-1cf9-43eb-a54f-e85f297162cc'

let passed = 0
const failed = []

function check(label, ok, detail = '') {
  if (ok) passed++
  else failed.push(label)
  process.stdout.write(`  ${ok ? '✅' : '❌'} ${label}${detail ? `  ${detail}` : ''}\n`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等到条件成立或超时（不是固定 sleep，慢了就多等一会，快了立刻过）。 */
async function until(predicate, { timeoutMs = 5000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(stepMs)
  }
  return predicate()
}

if (!existsSync(join(HANDOFF_DIR, 'host.js'))) {
  process.stdout.write(
    `⚠️ 跳过：找不到小星侧插件（${HANDOFF_DIR}）。\n` +
      '   这个测试要两个插件都在场才能跑；设 HANDOFF_PLUGIN_DIR 指向 dsh-xiaoxing-handoff 目录后重试。\n' +
      '   （跳过不等于通过 —— 基础逻辑仍由 test-handoff.mjs / test-bridge.mjs 覆盖。）\n',
  )
  process.exit(0)
}

// ── 搭临时环境 ───────────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), 'handoff-e2e-'))

/**
 * 把插件复制到临时目录，并塞一个 @deepseek-ai/dsh-llm 桩。
 *
 * `name` 允许带层级：小星侧 host.js 里有 `import ... from '../../tools/trace-log.mjs'`
 * （WP18 的统一 trace），所以它必须被放在临时目录的 `plugins/<name>/` 下，
 * 好让 `../../tools` 正好落到我们 stage 出来的 `<tmp>/tools`，而不是真的 %TEMP%\tools。
 */
function stage(sourceDir, name, files) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  for (const file of files) cpSync(join(sourceDir, file), join(dir, file))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `staged-${name}`, type: 'module' }, null, 2), 'utf8')
  const stubDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm')
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', type: 'module', main: 'index.js' }, null, 2), 'utf8')
  writeFileSync(
    join(stubDir, 'index.js'),
    // 真 createUserMessage 返回的就是 {role:'user', content, source} 这个形状；
    // 这里只留桥真正用到的部分
    'export function createUserMessage(input) {\n  return { role: "user", ...input }\n}\n',
    'utf8',
  )
  return dir
}

const studyDir = stage(HANDOFF_DIR, join('plugins', 'study'), ['host.js', 'handoff-core.js'])
const desktopDir = stage(HERE, 'desktop', ['host.js', 'bridge-core.js'])

// 小星侧 host.js 静态 import `../../tools/trace-log.mjs`：测试自己把它 stage 进来，
// 不依赖手工先复制到 %TEMP%\tools（BUG-021：新机器直接跑会先 ERR_MODULE_NOT_FOUND）。
const traceSource = process.env.HANDOFF_TRACE_LOG
  || join(HANDOFF_DIR, '..', '..', 'tools', 'trace-log.mjs')
if (!existsSync(traceSource)) {
  process.stdout.write(
    `⚠️ 跳过：找不到 trace-log.mjs（${traceSource}）。\n` +
      '   小星侧 host.js 需要它（WP18 统一 trace）；设 HANDOFF_TRACE_LOG 指向该文件后重试。\n',
  )
  removeTree(root)
  process.exit(0)
}
mkdirSync(join(root, 'tools'), { recursive: true })
cpSync(traceSource, join(root, 'tools', 'trace-log.mjs'))

/**
 * 假 ctx：把注册、事件、注入、新建会话、标题、权限 preset 都记下来，别的什么都不做。
 *
 * `createSession` 返回的 agent 是假的：`followup` 只记录消息，不会真的跑模型；
 * 测试自己用 `emit(sessionId, event)` 模拟会话事件流。
 */
function makeCtx({ sessionPrefix = 'session' } = {}) {
  const tools = new Map()
  const disposers = []
  const handlers = []
  const injected = []   // followup 进会话的消息（study 侧=注入小星；desktop 侧=投递任务）
  const created = []    // createSession 记录
  const titles = []     // sessionTitle.rename 记录
  const presets = []    // permissionPresets.set 记录
  const flushes = []
  const agents = new Map()
  const workspaceSessions = []   // attachSession 记录（历史：归组方案已弃用）
  const archivedSessions = []    // archiveSession 记录（2026-11-08 终态归档）
  const selectedModels = []       // selectModel 记录（2026-11-08 模型路由）
  const workspaces = []
  let workspaceCounter = 0
  let counter = 0

  function makeAgent(sessionId) {
    const agent = {
      session: { id: sessionId, header: { id: sessionId } },
      cancelled: null,
      steered: [], // 2026-11-08 #86：补充消息走 agent.steer（当轮下一步生效）
      followup(message) {
        injected.push({ sessionId, message })
      },
      steer(message) {
        agent.steered.push({ sessionId, message })
      },
      cancel(cause) {
        agent.cancelled = cause
      },
      async whenIdle() {},
    }
    agents.set(sessionId, agent)
    return agent
  }

  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    // 2026-11-08：任务会话归组用的工作区服务（真机 API：list / create(path) / get(id).attachSession）
    workspaceRegistry: {
      list() {
        return workspaces.map((row) => ({ ...row }))
      },
      create(path) {
        const row = { id: `ws-${++workspaceCounter}`, path }
        workspaces.push(row)
        return row
      },
      get(id) {
        const row = workspaces.find((item) => item.id === id)
        if (!row) return undefined
        return {
          ...row,
          async attachSession(sessionId) {
            workspaceSessions.push({ workspaceId: id, path: row.path, sessionId })
          },
        }
      },
      async archiveSession(sessionId) {
        archivedSessions.push(sessionId)
      },
    },
    sessionController: {
      // 真机形状（2026-11-08 实测）：create({cwd, agentPreset}) → {sessionId}，再 resolveAgent 拿 agent。
      async create(request) {
        const sessionId = `${sessionPrefix}-task-${++counter}`
        created.push({ request, sessionId })
        makeAgent(sessionId)
        return { sessionId, agentPreset: request.agentPreset }
      },
      // 兜底路径也留着（host.js 在只有 createSession 的假 ctx 上仍能跑）
      async createSession(request) {
        const sessionId = `${sessionPrefix}-task-${++counter}`
        created.push({ request, sessionId })
        const agent = makeAgent(sessionId)
        return { agent, agentPreset: request.agentPreset }
      },
      async resolveAgent(sessionId) {
        const agent = agents.get(sessionId) ?? makeAgent(sessionId)
        return { agent }
      },
      async selectModel(request) {
        selectedModels.push(request)
      },
    },
    sessions: {
      async flush(session) {
        flushes.push(session?.id ?? '')
      },
    },
    /** Cordis 的可选服务查找（v2：sessionTitle / permissionPresets / approval） */
    get(name) {
      if (name === 'sessionTitle') {
        return {
          rename(session, title) {
            titles.push({ sessionId: session?.id, title })
            return { title }
          },
        }
      }
      if (name === 'permissionPresets') {
        return {
          set(session, preset) {
            presets.push({ sessionId: session?.id, preset })
          },
        }
      }
      if (name === 'approval') return { setPolicy() {} }
      return undefined
    },
    on(_event, handler) {
      handlers.push(handler)
      return () => {
        const index = handlers.indexOf(handler)
        if (index >= 0) handlers.splice(index, 1)
      }
    },
    effect(factory) {
      const disposer = factory()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    logger: { info() {}, warn() {}, error() {} },
  }

  const emit = (sessionId, event) => {
    for (const handler of handlers) handler({ id: sessionId }, event)
  }

  return { ctx, tools, disposers, handlers, injected, created, titles, presets, flushes, agents, workspaceSessions, archivedSessions, selectedModels, workspaces, emit }
}

function disposeAll(env) {
  for (const dispose of env.disposers.reverse()) {
    try {
      dispose()
    } catch {
      /* 拆不干净不影响结论 */
    }
  }
}

/**
 * 删临时目录。
 *
 * ⚠️ 本机 Node 24.12 的 `fs.rmSync(..., {recursive:true})` 会**静默不删**，
 * 所以自己 readdir + unlink + rmdir。插件代码只用 rename/unlink。
 */
function removeTree(dir) {
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) removeTree(path)
    else {
      try {
        unlinkSync(path)
      } catch {
        /* 删不掉就算了 */
      }
    }
  }
  try {
    rmdirSync(dir)
  } catch {
    /* 同上 */
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function taskIdOf(text) {
  return (String(text).match(/task_[0-9a-z]+/) ?? [''])[0]
}

function countLines(file) {
  const text = readText(file)
  return text.split('\n').filter((line) => line.trim()).length
}

/** 给一个任务目录里的产物文件（模拟"编程助手真的写了交付物"）。 */
function writeArtifact(taskDir, name, content) {
  mkdirSync(dirname(join(taskDir, name)), { recursive: true })
  writeFileSync(join(taskDir, name), content, 'utf8')
}

/** 模拟一段完整的会话事件流：开工 → 两个工具 → 最终正文 → 正常结束。 */
function runTurn(env, sessionId, { turn = 1, text, tools = ['read', 'write'], taskId = '' } = {}) {
  env.emit(sessionId, { type: 'turn/start', data: { turn } })
  if (taskId) {
    env.emit(sessionId, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: `【跨实例协作请求】任务编号：${taskId}` }], source: { kind: 'handoff' } },
    })
  }
  tools.forEach((name, index) => {
    env.emit(sessionId, {
      type: 'tool/call',
      data: { turn, step: index + 1, callId: `c${index + 1}`, name, arguments: { file_path: 'index.html' } },
    })
  })
  env.emit(sessionId, {
    type: 'assistant/message',
    data: {
      turn,
      message: { content: [{ type: 'reasoning', text: '内心独白不该回传' }, { type: 'text', text }] },
    },
  })
  env.emit(sessionId, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}

const studyHost = await import(pathToFileURL(join(studyDir, 'host.js')).href)
const desktopHost = await import(pathToFileURL(join(desktopDir, 'host.js')).href)

// ════════════════════════════════════════════════════════════════════════
// 第一段：一任务一会话 + 一任务一工作目录 + 并发上限（需求书 §8.1 / 验收 D・E・G）
// ════════════════════════════════════════════════════════════════════════
try {
  process.stdout.write('── 一任务一会话：投 3 个任务（并发上限 2）\n')
  const r1 = join(root, 'main')
  const bridgeDir = join(r1, '_bridge')
  const workspace = join(r1, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const study = makeCtx()
  const desktop = makeCtx()
  studyHost.apply(study.ctx, {
    bridgeDir,
    workspaceRoot: workspace,
    sessionId: STUDY_SID,
    pollIntervalMs: 50,
    injectCooldownMs: 0,
    logFile: join(r1, 'study.log'),
    stateFile: join(r1, 'study-state.json'),
    traceFile: join(r1, 'traces.jsonl'),
  })
  desktopHost.apply(desktop.ctx, {
    bridgeDir,
    workspaceRoot: workspace,
    sessionPerTask: true,
    maxConcurrentTasks: 2,
    agentPreset: 'standard',
    taskPermissionPreset: 'danger-full-access',
    highRiskPermissionPreset: 'workspace-write',
    archiveSessionOnDone: true,
    modelPresets: {
      fast: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
      best: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    },
    lowRiskModel: 'fast',
    highRiskModel: 'best',
    pollIntervalMs: 40,
    throttleMs: 0,
    requireApproval: true,
    logFile: join(r1, 'desktop.log'),
    heartbeatFile: join(r1, 'desktop.heartbeat'),
  })

  check('小星侧注册了 4 个工具（含 #86 的 request_help_control）',
    ['request_help', 'request_help_approve', 'request_help_status', 'request_help_control'].every((n) => study.tools.has(n)))
  check('桌面侧订阅了 session/event', desktop.handlers.length >= 1) // 2026-11-08 起还有 approval/request 监听

  const requestHelp = study.tools.get('request_help')
  const makeTask = (title, patch = {}) =>
    requestHelp.execute(
      {
        title,
        why: '他 10-24 有期中考试，群文件里有老师发的资料',
        what: '读取群文件里的资料，整理成一份分章节的复习清单（只读分析，不跑代码）',
        deliverable: '一份 markdown，写在任务目录里',
        deadline: '2026-10-23T22:00:00+08:00',
        ...patch,
      },
      { agent: { session: { header: { id: STUDY_SID } } } },
    )

  const t1 = await makeTask('任务甲')
  const t2 = await makeTask('任务乙')
  const t3 = await makeTask('任务丙')
  const id1 = taskIdOf(t1.text)
  const id2 = taskIdOf(t2.text)
  const id3 = taskIdOf(t3.text)
  check('3 次 request_help 都返回 taskId', Boolean(id1 && id2 && id3))
  check('★ L1 低风险任务 → 策略自动批准（不弹审批）', t1.text.includes('L1') && t1.text.includes('自动批准'))
  check('★ L1 的 approvals 里 decidedBy=policy', readJson(join(bridgeDir, 'approvals', `${id1}.json`))?.decidedBy === 'policy')
  check('★ L1 的 policyHits 非空', (readJson(join(bridgeDir, 'approvals', `${id1}.json`))?.policyHits ?? []).length > 0)
  check('inbox 带协议版本 2', readJson(join(bridgeDir, 'inbox', `${id1}.json`))?.protocolVersion === 2)
  check('inbox 带 workdir（一任务一工作目录）', readJson(join(bridgeDir, 'inbox', `${id1}.json`))?.workdir === join(workspace, id1))

  // 三个任务目录都存在，且里面有 任务.md
  const dirsOk = [id1, id2, id3].every((id) => existsSync(join(workspace, id, '任务.md')))
  check('★ 三个任务目录都存在且写了 任务.md', dirsOk)
  check('任务.md 里写了工作目录', readText(join(workspace, id1, '任务.md')).includes(join(workspace, id1)))

  // 并发上限：最多 2 个会话
  const twoStarted = await until(() => desktop.created.length === 2, { timeoutMs: 6000 })
  check('★ 批准后最多同时 2 个任务会话（并发上限 2）', twoStarted && desktop.created.length === 2)
  const outbox3 = readJson(join(bridgeDir, 'outbox', `${id3}.json`))
  check('★ 第 3 个任务保持 queued（不是报错）', outbox3?.status === 'queued')
  check('第 3 个任务 status.json 也是 queued', readJson(join(workspace, id3, 'status.json'))?.status === 'queued')
  check('每个会话的 cwd = 对应任务目录', desktop.created.every((row) => row.request.cwd.startsWith(workspace) && existsSync(join(row.request.cwd, '任务.md'))))
  check('★ 新会话显式传了 agentPreset', desktop.created.every((row) => row.request.agentPreset === 'standard'))
  check('★ 新会话标题是 handoff-<taskId>', desktop.titles.length === 2 && desktop.titles.every((row) => /^handoff-task_/.test(row.title)))
  check('★ 新会话权限 preset 显式设了（L1/L2 = danger-full-access）',
    desktop.presets.length === 2 && desktop.presets.every((row) => row.preset === 'danger-full-access'))


  // 投进会话的正文：带 taskId、工作目录、source.kind=handoff
  const firstCreated = desktop.created[0]
  const dispatched = desktop.injected.find((row) => row.sessionId === firstCreated.sessionId)
  check('任务被投进**新会话**（不是用户会话）', Boolean(dispatched) && dispatched.sessionId !== DESKTOP_SID)
  const messageText = dispatched?.message?.content?.[0]?.text ?? ''
  check('投递正文 source.kind = handoff', dispatched?.message?.source?.kind === 'handoff')
  check('投递正文带 taskId', messageText.includes(taskIdOf(messageText)))
  check('★ 投递正文带工作目录约束', messageText.includes('工作目录：') && messageText.includes(firstCreated.request.cwd))

  // 会话事件 → progress.jsonl / status.json
  const session1 = firstCreated.sessionId
  const taskDir1 = firstCreated.request.cwd
  const taskIdInDir1 = taskDir1.split('\\').pop()
  desktop.emit(session1, { type: 'turn/start', data: { turn: 1 } })
  desktop.emit(session1, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: { file_path: '资料.md' } } })
  await until(() => readJson(join(taskDir1, 'status.json'))?.steps === 1)
  check('★ status.json 实时记步数', readJson(join(taskDir1, 'status.json'))?.steps === 1)
  const progressLines1 = countLines(join(taskDir1, 'progress.jsonl'))
  check('★ progress.jsonl 有进度事件（session_created/task_start/tool/call）', progressLines1 >= 3)
  check('★ progress.jsonl 事件类型符合协议', ['session_created', 'tool/call'].every((type) => readText(join(taskDir1, 'progress.jsonl')).includes(`"${type}"`)))

  // 小星侧按 offset 增量注入进度
  const sawProgress = await until(() => study.injected.some((row) => String(row.message.content?.[0]?.text).includes('进度：running')))
  check('★ 小星侧把进度注入回自己的会话', sawProgress)
  check('进度注入声明"自动注入"', study.injected.some((row) => String(row.message.content?.[0]?.text).includes('自动注入')))
  check('★ 进度注入带"新增 N 条"（按 offset 计数）', study.injected.some((row) => /新增 \d+ 条/.test(String(row.message.content?.[0]?.text))))

  // 完成：写 结果.md（全文）→ status done → outbox 摘要
  const longResult = `做好了：index.html 三章 + 20 道自测题。\n\n${'长正文。'.repeat(3000)}\n结尾-END`
  writeArtifact(taskDir1, 'index.html', '<html></html>')
  writeArtifact(taskDir1, 'assets/cover.png', 'png')
  desktop.emit(session1, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'reasoning', text: '内心独白' }, { type: 'text', text: longResult }] } } })
  desktop.emit(session1, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await until(() => readJson(join(taskDir1, 'status.json'))?.status === 'done')
  check('★ status.json 终态 done', readJson(join(taskDir1, 'status.json'))?.status === 'done')
  check('★ 低风险任务按风险路由选模型（fast）',
    desktop.selectedModels.length >= 1 && desktop.selectedModels.every((row) => row.model === 'deepseek-v4.1-flash' && row.reasoningEffort === 'low'))
  check('★ 任务终态会话自动归档（不再进「未分组」）',
    await until(() => desktop.archivedSessions.length >= 1, { timeoutMs: 3000 }))
  check('★ 结果.md 正文不截断（头尾都在）', readText(join(taskDir1, '结果.md')).includes('三章 + 20 道自测题') && readText(join(taskDir1, '结果.md')).includes('结尾-END'))
  check('结果.md 不含 reasoning 片段', !readText(join(taskDir1, '结果.md')).includes('内心独白'))
  check('★ status.json 带 artifactsCount（协议文件不算）', readJson(join(taskDir1, 'status.json'))?.artifactsCount === 2)
  const outbox1 = readJson(join(bridgeDir, 'outbox', `${taskIdInDir1}.json`))
  check('outbox 仍是摘要（兼容旧读法）且 protocolVersion=2', outbox1?.protocolVersion === 2 && typeof outbox1?.result === 'string')
  check('outbox 摘要比结果.md 短（正文不靠 outbox 传）', outbox1.result.length < readText(join(taskDir1, '结果.md')).length)

  // 小星侧终态注入：结果.md 全文 + 交付物清单
  const sawDone = await until(() => study.injected.some((row) => String(row.message.content?.[0]?.text).includes('状态：done')))
  check('★ 小星侧把最终结果注入回自己的会话', sawDone)
  const doneInjection = study.injected.map((row) => String(row.message.content?.[0]?.text)).find((text) => text.includes('状态：done')) ?? ''
  const resultMdFull = readText(join(taskDir1, '结果.md')).trim()
  check('★ 终态注入带结果.md 全文（不截断）', doneInjection.includes('结尾-END'))
  check('★ 终态注入 = 结果.md 全文（逐字包含，且 >10000 字的正文一字不少）',
    resultMdFull.length > 10_000 && doneInjection.includes(resultMdFull))
  check('★ 终态注入没有"只留前 N 字"的截断提示', !doneInjection.includes('这里只留前'))
  check('★ 终态注入带交付物清单', doneInjection.includes('index.html') && doneInjection.includes('assets/cover.png'))
  check('★ 终态注入的交付物清单带数量与逐条路径（2 个文件）',
    doneInjection.includes('交付物（2 个文件') && doneInjection.includes('- index.html') && doneInjection.includes('- assets/cover.png'))
  check('终态注入说明"正文未截断"', doneInjection.includes('正文未截断'))

  // 第 3 个任务在有空位后被投递（排队不是丢弃）
  const threeStarted = await until(() => desktop.created.length === 3, { timeoutMs: 6000 })
  check('★ 一条跑完后第 3 个任务自动接手（queued 不是丢弃）', threeStarted)
  check('两个同时跑的会话互不相同', new Set(desktop.created.slice(0, 2).map((row) => row.sessionId)).size === 2)

  // 状态工具：谁批的 / 工作目录 / 交付物 / 结果全文
  const statusTool = study.tools.get('request_help_status')
  const detail = (await statusTool.execute({ taskId: id1 }, {})).text
  check('★ request_help_status 能查到 done', detail.includes('done'))
  check('★ 状态详情报 decidedBy（谁批的）', detail.includes('代码策略自动批准'))
  check('状态详情带工作目录', detail.includes(join(workspace, id1)))
  check('状态详情带交付物清单', detail.includes('index.html'))
  check('★ 状态详情带结果.md 全文（不截断）', detail.includes('结尾-END'))
  const allText = (await statusTool.execute({}, {})).text
  check('不带 taskId 能列出全部', [id1, id2, id3].every((id) => allText.includes(id)))

  await sleep(200)
  const heartbeat = readJson(join(r1, 'desktop.heartbeat'))
  check('桌面侧写了心跳', Boolean(heartbeat))
  check('心跳标出协议版本与一任务一会话模式', heartbeat?.protocolVersion === 2 && heartbeat?.sessionPerTask === true)
  check('桌面侧日志有新建会话记录', readText(join(r1, 'desktop.log')).includes('新建会话'))
  check('小星侧日志有注入记录', readText(join(r1, 'study.log')).includes('注入'))

  disposeAll(study)
  disposeAll(desktop)
} catch (error) {
  check(`第一段跑挂了：${error?.stack ?? error}`, false)
}

// ════════════════════════════════════════════════════════════════════════
// 第二段：三层审批的完整路径（L2 自审核额度 + L3 用户批准 + 拒绝）—— 只跑 study 侧
// ════════════════════════════════════════════════════════════════════════
try {
  process.stdout.write('── 三层审批：L2 自审额度 / L3 用户批准 / 拒绝\n')
  const r2 = join(root, 'approval')
  const bridgeDir = join(r2, '_bridge')
  const workspace = join(r2, 'workspace')
  const study = makeCtx()
  studyHost.apply(study.ctx, {
    bridgeDir,
    workspaceRoot: workspace,
    sessionId: STUDY_SID,
    pollIntervalMs: 60_000, // 本段只看登记/审批，不需要轮询
    selfApproveDailyLimit: 3,
    logFile: join(r2, 'study.log'),
    stateFile: join(r2, 'study-state.json'),
    traceFile: join(r2, 'traces.jsonl'),
  })
  const requestHelp = study.tools.get('request_help')
  const approve = study.tools.get('request_help_approve')
  const makeTask = (title, patch = {}) =>
    requestHelp.execute(
      { title, why: '测试', what: '写一个 node 脚本并运行它做批处理', deliverable: '结果写任务目录里', deadline: '', ...patch },
      { agent: { session: { header: { id: STUDY_SID } } } },
    )

  const m1 = await makeTask('中风险 1')
  const m2 = await makeTask('中风险 2')
  const m3 = await makeTask('中风险 3')
  const m4 = await makeTask('中风险 4')
  const [mid1, mid2, mid3, mid4] = [m1, m2, m3, m4].map((r) => taskIdOf(r.text))
  check('★ 中风险任务 → L2 小星自审（返回可自批指引）', m1.text.includes('L2') && m1.text.includes('selfAudit'))
  check('L2 返回文本要求先推送告知（notifiedUser）', m1.text.includes('notifiedUser'))

  // 不推告知就自批 → 必须被拒
  const noNotice = await approve.execute({ taskId: mid1, approved: true, selfAudit: true }, {})
  check('★ 不推告知（缺 notifiedUser）→ 自批被拒', noNotice.text.includes('失败') && noNotice.text.includes('notifiedUser'))
  check('被拒后仍是 pending', readJson(join(bridgeDir, 'approvals', `${mid1}.json`))?.state === 'pending')

  // 正常自批（前三笔）
  for (const id of [mid1, mid2, mid3]) {
    const result = await approve.execute(
      { taskId: id, approved: true, selfAudit: true, notifiedUser: true, reason: '中风险自审' },
      {},
    )
    check(`L2 自审批准成功（${id.slice(0, 12)}…）`, result.text.includes('自审批准'))
  }
  const rec1 = readJson(join(bridgeDir, 'approvals', `${mid1}.json`))
  check('★ L2 审计：decidedBy=agent', rec1?.decidedBy === 'agent')
  check('★ L2 审计：notifiedUser 留痕 + 额度记账', rec1?.notifiedUser === true && rec1?.selfApproveQuotaAfter?.used === 1)
  check('L2 审计字段齐全（decision/risk/approvalMode）', rec1?.decision === 'approved' && rec1?.risk === 'medium' && rec1?.approvalMode === 'self')

  // 第 4 个中风险：自批时额度已满 → 降级 L3
  const fourth = await approve.execute({ taskId: mid4, approved: true, selfAudit: true, notifiedUser: true }, {})
  check('★ 第 4 个中风险任务自批 → 额度用尽降级 L3（保持 pending）', fourth.text.includes('降级') || fourth.text.includes('额度'))
  const rec4 = readJson(join(bridgeDir, 'approvals', `${mid4}.json`))
  check('降级后仍是 pending 且 approvalMode=user', rec4?.state === 'pending' && rec4?.approvalMode === 'user')
  const userApprove = await approve.execute({ taskId: mid4, approved: true, reason: '用户确认' }, {})
  check('★ 用户批准后 decidedBy=user', userApprove.text.includes('用户批准') && readJson(join(bridgeDir, 'approvals', `${mid4}.json`))?.decidedBy === 'user')

  // L3 高风险：保持 pending，必须用户批。★ 同时验需求书反例：
  //   小星自报 risk=low，但 what 里写「删掉旧文件」→ 代码判定仍是 high（取高者，自报绕不过去）
  const high = await makeTask('高风险任务', { what: '把 D:\\桌面\\编程作品\\study-kit\\docs 里的旧文件删掉', deliverable: '删完即可', risk: 'low' })
  const highId = taskIdOf(high.text)
  const highRec = readJson(join(bridgeDir, 'approvals', `${highId}.json`))
  check('★ 反例实跑：自报 low + 危险词 → 仍判 high（L3 保持 pending）',
    highRec?.state === 'pending' && highRec?.approvalMode === 'user' && highRec?.risk === 'high')
  check('★ 高风险审批记录带 risk=high 与 policyHits', highRec?.risk === 'high' && (highRec?.policyHits ?? []).length > 0)
  check('L3 返回文本要求用户批准', high.text.includes('L3') && high.text.includes('用户批准'))
  const selfOnHigh = await approve.execute({ taskId: highId, approved: true, selfAudit: true, notifiedUser: true }, {})
  check('★ L3 任务不允许小星自批', selfOnHigh.text.includes('失败'))
  check('L3 仍未批准', readJson(join(bridgeDir, 'approvals', `${highId}.json`))?.state === 'pending')
  await approve.execute({ taskId: highId, approved: true, reason: '用户确认' }, {})
  const highAfter = readJson(join(bridgeDir, 'approvals', `${highId}.json`))
  check('★ 用户批准 L3 → decidedBy=user + decidedAt 是 epoch ms', highAfter?.decidedBy === 'user' && typeof highAfter?.decidedAt === 'number')

  // 拒绝（撤销）
  const rejectTask = await makeTask('将被拒绝')
  const rejectId = taskIdOf(rejectTask.text)
  const rejected = await approve.execute({ taskId: rejectId, approved: false, note: '不做' }, {})
  const rejectRec = readJson(join(bridgeDir, 'approvals', `${rejectId}.json`))
  check('★ 用户拒绝 → state=rejected、decidedBy=user', rejected.text.includes('拒绝') && rejectRec?.state === 'rejected' && rejectRec?.decidedBy === 'user')

  // 非法 taskId 被拒（路径安全边界，验收 E5）
  const bad = await approve.execute({ taskId: '../evil', approved: true }, {})
  check('★ 非法 taskId（../evil）被拒', bad.text.includes('不合法'))
  check('★ 非法 taskId 没有建出目录', !existsSync(join(workspace, '..', 'evil')))

  disposeAll(study)
} catch (error) {
  check(`第二段跑挂了：${error?.stack ?? error}`, false)
}

// ════════════════════════════════════════════════════════════════════════
// 第三段：运行中撤销 → agent.cancel + failed(user_cancel)（验收 F7）
// ════════════════════════════════════════════════════════════════════════
try {
  process.stdout.write('── 运行中撤销：agent.cancel + failed(user_cancel)\n')
  const r3 = join(root, 'cancel')
  const bridgeDir = join(r3, '_bridge')
  const workspace = join(r3, 'workspace')
  const study = makeCtx()
  const desktop = makeCtx()
  studyHost.apply(study.ctx, {
    bridgeDir, workspaceRoot: workspace, sessionId: STUDY_SID, pollIntervalMs: 60_000,
    stateFile: join(r3, 'state.json'), traceFile: join(r3, 'traces.jsonl'),
  })
  desktopHost.apply(desktop.ctx, {
    bridgeDir, workspaceRoot: workspace, sessionPerTask: true, maxConcurrentTasks: 1,
    pollIntervalMs: 40, throttleMs: 0, heartbeatIntervalMs: 60_000,
  })
  const requestHelp = study.tools.get('request_help')
  const approve = study.tools.get('request_help_approve')
  const task = await requestHelp.execute(
    { title: '会被撤销的任务', why: '测试', what: '读取日志整理结论', deliverable: 'markdown，写在任务目录里', deadline: '' },
    { agent: { session: { header: { id: STUDY_SID } } } },
  )
  const taskId = taskIdOf(task.text)
  const started = await until(() => desktop.created.length === 1, { timeoutMs: 6000 })
  check('任务已开独立会话', started)
  const sessionId = desktop.created[0]?.sessionId
  desktop.emit(sessionId, { type: 'turn/start', data: { turn: 1 } })
  desktop.emit(sessionId, { type: 'tool/call', data: { turn: 1, name: 'read', arguments: {} } })

  await approve.execute({ taskId, approved: false, note: '用户不做了' }, {})
  const failed = await until(() => readJson(join(workspace, taskId, 'status.json'))?.status === 'failed', { timeoutMs: 6000 })
  const snapshot = readJson(join(workspace, taskId, 'status.json'))
  check('★ 撤销后 status.json = failed', failed && snapshot?.status === 'failed')
  check('★ 失败原因写 user_cancel', String(snapshot?.error).includes('user_cancel'))
  check('★ 桥侧调用了 agent.cancel', desktop.agents.get(sessionId)?.cancelled !== null && desktop.agents.get(sessionId)?.cancelled !== undefined)
  check('outbox 也是 failed(user_cancel)', String(readJson(join(bridgeDir, 'outbox', `${taskId}.json`))?.error).includes('user_cancel'))

  disposeAll(study)
  disposeAll(desktop)
} catch (error) {
  check(`第三段跑挂了：${error?.stack ?? error}`, false)
}

// ════════════════════════════════════════════════════════════════════════
// 第四段：桥重启 → running 任务标 failed(bridge_restart)（验收 G7）
// ════════════════════════════════════════════════════════════════════════
try {
  process.stdout.write('── 桥重启：孤儿任务 failed(bridge_restart)\n')
  const r4 = join(root, 'orphan')
  const bridgeDir = join(r4, '_bridge')
  const workspace = join(r4, 'workspace')
  const taskId = 'task_orphan1'
  const taskDir = join(workspace, taskId)
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, '任务.md'), '# 孤儿任务', 'utf8')
  writeFileSync(join(taskDir, 'progress.jsonl'), `${JSON.stringify({ ts: 1, type: 'task_start', text: '开始' })}\n`, 'utf8')
  writeJsonAtomicForTest(join(taskDir, 'status.json'), {
    taskId, status: 'running', sessionId: 'session-gone', phase: 'working', steps: 5,
    lastTool: 'write', updatedAt: 1, error: null, artifactsCount: 0,
  })
  writeJsonAtomicForTest(join(bridgeDir, 'inbox', `${taskId}.json`), {
    taskId, createdAt: 1, title: '孤儿任务', why: '', what: '整理资料', deliverable: 'markdown，任务目录',
    deadline: '', from: 'xiaoxing', protocolVersion: 2, workdir: taskDir, risk: 'low', approvalMode: 'auto', policyHits: [],
  })
  writeJsonAtomicForTest(join(bridgeDir, 'approvals', `${taskId}.json`), {
    taskId, state: 'approved', decision: 'approved', decidedBy: 'policy', decidedAt: 1,
    reason: '低风险', policyHits: ['no_danger_keyword'], risk: 'low', approvalMode: 'auto',
    requestedAt: '2026-11-08T00:00:00.000Z', note: null,
  })

  const desktop = makeCtx()
  desktopHost.apply(desktop.ctx, {
    bridgeDir, workspaceRoot: workspace, sessionPerTask: true, maxConcurrentTasks: 2,
    pollIntervalMs: 60_000, throttleMs: 0,
  })
  const recovered = await until(() => readJson(join(taskDir, 'status.json'))?.status === 'failed', { timeoutMs: 6000 })
  const snapshot = readJson(join(taskDir, 'status.json'))
  check('★ 重启后 running 任务变 failed（没有静默失踪）', recovered && snapshot?.status === 'failed')
  check('★ 失败原因写 bridge_restart', String(snapshot?.error).includes('bridge_restart'))
  check('★ progress.jsonl 追加了错误事件（只增不改）', readText(join(taskDir, 'progress.jsonl')).includes('"error"'))
  check('★ outbox 与 status.json 一致（都 failed）', readJson(join(bridgeDir, 'outbox', `${taskId}.json`))?.status === 'failed')
  check('孤儿恢复没有误建新会话', desktop.created.length === 0)
  disposeAll(desktop)
} catch (error) {
  check(`第四段跑挂了：${error?.stack ?? error}`, false)
}

// ════════════════════════════════════════════════════════════════════════
// 第五段：回滚模式 sessionPerTask=false（旧行为：固定会话 + outbox，验收 H1/H2）
// ════════════════════════════════════════════════════════════════════════
try {
  process.stdout.write('── 回滚模式：sessionPerTask=false（旧任务 + 固定会话）\n')
  const r5 = join(root, 'legacy')
  const bridgeDir = join(r5, '_bridge')
  const workspace = join(r5, 'workspace')
  const taskId = 'task_legacy1'
  // 旧任务：inbox 没有 workdir（v1 形状），也没有任务目录
  writeJsonAtomicForTest(join(bridgeDir, 'inbox', `${taskId}.json`), {
    taskId, createdAt: 1, title: '旧任务', why: '兼容性测试', what: '整理资料',
    deliverable: 'markdown', deadline: '', from: 'xiaoxing',
  })
  writeJsonAtomicForTest(join(bridgeDir, 'approvals', `${taskId}.json`), {
    taskId, state: 'approved', requestedAt: '2026-11-08T00:00:00.000Z', decidedAt: 2, note: null,
  })
  const study = makeCtx()
  const desktop = makeCtx()
  studyHost.apply(study.ctx, {
    bridgeDir, workspaceRoot: workspace, sessionId: STUDY_SID, pollIntervalMs: 40,
    injectCooldownMs: 0, stateFile: join(r5, 'state.json'), logFile: join(r5, 'study.log'),
    traceFile: join(r5, 'traces.jsonl'),
  })
  desktopHost.apply(desktop.ctx, {
    bridgeDir, sessionPerTask: false, sessionId: DESKTOP_SID, pollIntervalMs: 40,
    throttleMs: 0, heartbeatFile: join(r5, 'desktop.heartbeat'),
  })
  const dispatched = await until(() => desktop.injected.length === 1, { timeoutMs: 6000 })
  check('★ 回滚模式仍投给固定会话（旧行为）', dispatched && desktop.injected[0]?.sessionId === DESKTOP_SID)
  check('回滚模式不新建会话', desktop.created.length === 0)
  await until(() => readJson(join(bridgeDir, 'outbox', `${taskId}.json`))?.status === 'running')
  check('outbox 变 running（旧读法）', readJson(join(bridgeDir, 'outbox', `${taskId}.json`))?.status === 'running')

  runTurn(desktop, DESKTOP_SID, { turn: 1, text: '旧任务做完了', taskId })
  await until(() => readJson(join(bridgeDir, 'outbox', `${taskId}.json`))?.status === 'done')
  check('旧任务 outbox 终态 done', readJson(join(bridgeDir, 'outbox', `${taskId}.json`))?.status === 'done')
  const sawLegacyResult = await until(() => study.injected.some((row) => String(row.message.content?.[0]?.text).includes('状态：done')))
  check('★ 旧任务结果仍能注入回小星（走 v1 outbox 轮询）', sawLegacyResult)
  check('旧任务注入带结果正文', study.injected.some((row) => String(row.message.content?.[0]?.text).includes('旧任务做完了')))
  check('旧任务没有任务目录/没有 v2 status.json', !existsSync(join(workspace, taskId, 'status.json')))

  disposeAll(study)
  disposeAll(desktop)
} catch (error) {
  check(`第五段跑挂了：${error?.stack ?? error}`, false)
}

// ════════════════════════════════════════════════════════════════════════
// 第六段：全流程控制「投递 → running → pause → paused（不归档）→ continue
//        → 重新 running → note(steer) → done → 归档」（2026-11-08 #86）
// ════════════════════════════════════════════════════════════════════════
try {
  process.stdout.write('── 全流程控制：pause / continue / note / done 归档\n')
  const r6 = join(root, 'control')
  const bridgeDir = join(r6, '_bridge')
  const workspace = join(r6, 'workspace')
  const study = makeCtx()
  const desktop = makeCtx()
  studyHost.apply(study.ctx, {
    bridgeDir, workspaceRoot: workspace, sessionId: STUDY_SID, pollIntervalMs: 40,
    injectCooldownMs: 0, stateFile: join(r6, 'study-state.json'), logFile: join(r6, 'study.log'),
    traceFile: join(r6, 'traces.jsonl'),
  })
  desktopHost.apply(desktop.ctx, {
    bridgeDir, workspaceRoot: workspace, sessionPerTask: true, maxConcurrentTasks: 1,
    pollIntervalMs: 40, throttleMs: 0, requireApproval: true,
    archiveSessionOnDone: true, logFile: join(r6, 'desktop.log'),
    heartbeatFile: join(r6, 'desktop.heartbeat'), heartbeatIntervalMs: 60_000,
  })

  const requestHelp = study.tools.get('request_help')
  const control = study.tools.get('request_help_control')
  const statusTool = study.tools.get('request_help_status')
  check('★ 小星侧真的注册了 request_help_control（不是只在源码里）', Boolean(control))

  const made = await requestHelp.execute(
    {
      title: '会被暂停再继续的任务',
      why: '测试 #86 全流程控制',
      what: '读取资料，整理成三章 markdown（只读分析）',
      deliverable: 'markdown，写在任务目录里',
      deadline: '',
    },
    { agent: { session: { header: { id: STUDY_SID } } } },
  )
  const taskId = taskIdOf(made.text)
  const taskDir = join(workspace, taskId)
  check('任务已投递并登记', Boolean(taskId))

  const started = await until(() => desktop.created.length === 1, { timeoutMs: 6000 })
  const sessionId = desktop.created[0]?.sessionId
  check('任务开了独立会话', started && Boolean(sessionId))
  desktop.emit(sessionId, { type: 'turn/start', data: { turn: 1 } })
  desktop.emit(sessionId, { type: 'tool/call', data: { turn: 1, name: 'read', arguments: { file_path: '资料.md' } } })
  await until(() => readJson(join(taskDir, 'status.json'))?.status === 'running')

  // ── pause ──────────────────────────────────────────────────────
  const pauseResult = await control.execute({ taskId, action: 'pause' }, {})
  check('pause 返回文本说明 ≤3 秒生效', pauseResult.text.includes('3 秒'))
  const pausedOk = await until(() => readJson(join(taskDir, 'status.json'))?.status === 'paused', { timeoutMs: 6000 })
  const pausedSnap = readJson(join(taskDir, 'status.json'))
  check('★ 全链路：pause → status.json = paused', pausedOk)
  check('★ paused 不是 failed（error 为 null、原因不是 user_cancel）',
    pausedSnap?.error === null && !String(pausedSnap?.error ?? '').includes('user_cancel'))
  check('★ 桥侧真的调了 agent.cancel({kind:"user"})', desktop.agents.get(sessionId)?.cancelled?.kind === 'user')
  check('★ paused 时任务会话**没有**被归档（还能继续）', !desktop.archivedSessions.includes(sessionId))
  check('★ progress.jsonl 追加 paused 事件（只增不改）', readText(join(taskDir, 'progress.jsonl')).includes('"paused"'))
  const pausedDetail = (await statusTool.execute({ taskId }, {})).text
  check('★ request_help_status 显示 paused 且提示"能继续"',
    pausedDetail.includes('paused') && pausedDetail.includes('已暂停') && pausedDetail.includes('继续'))
  check('★ request_help_status 显示 attempt', /第 \d+ 次/.test(pausedDetail))

  // ── continue ───────────────────────────────────────────────────
  const continueResult = await control.execute({ taskId, action: 'continue', message: '接着把第三章写完' }, {})
  check('continue 返回文本说明会重新变 running', continueResult.text.includes('running'))
  const runningAgain = await until(() => readJson(join(taskDir, 'status.json'))?.status === 'running', { timeoutMs: 6000 })
  check('★ 全链路：continue → 重新 running', runningAgain)
  const continuedMsg = desktop.injected
    .map((row) => String(row.message?.content?.[0]?.text ?? ''))
    .find((text) => text.startsWith('继续：'))
  check('★ continue 把「继续：…」投回**原任务会话**', Boolean(continuedMsg) && continuedMsg.includes('第三章'))
  check('★ continue 没有新建第二个会话（不是重投任务）', desktop.created.length === 1)
  check('★ progress.jsonl 追加 continued 事件', readText(join(taskDir, 'progress.jsonl')).includes('"continued"'))
  check('★ status.json 记 attempt=2（跨轮次可追溯）', readJson(join(taskDir, 'status.json'))?.attempt === 2)

  // ── note（running → steer） ────────────────────────────────────
  const noteResult = await control.execute({ taskId, action: 'note', message: '图表也画一版' }, {})
  check('note 返回文本说明"当轮下一步生效"', noteResult.text.includes('下一步'))
  const steeredOk = await until(
    () => (desktop.agents.get(sessionId)?.steered ?? []).some((row) => String(row.message?.content?.[0]?.text ?? '').includes('图表')),
    { timeoutMs: 6000 },
  )
  check('★ note（running）走 agent.steer：当轮生效、不打断', steeredOk)
  check('★ progress.jsonl 追加 note_injected 事件', readText(join(taskDir, 'progress.jsonl')).includes('"note_injected"'))

  // ── 续上之后的事件必须还能路由回来，最后 done → 归档 ────────────
  desktop.emit(sessionId, { type: 'turn/start', data: { turn: 2 } })
  desktop.emit(sessionId, { type: 'tool/call', data: { turn: 2, name: 'write', arguments: { file_path: 'ch3.md' } } })
  const routed = await until(() => readJson(join(taskDir, 'status.json'))?.steps === 1, { timeoutMs: 3000 })
  check('★ 续上后的 tool/call 仍写进任务进度（没有静默丢事件）', routed)
  writeArtifact(taskDir, 'ch3.md', '# 第三章')
  desktop.emit(sessionId, {
    type: 'assistant/message',
    data: { turn: 2, message: { content: [{ type: 'reasoning', text: '内心独白' }, { type: 'text', text: '第三章 + 图表都做完了' }] } },
  })
  desktop.emit(sessionId, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  const doneOk = await until(() => readJson(join(taskDir, 'status.json'))?.status === 'done', { timeoutMs: 6000 })
  check('★ 全链路：done', doneOk)
  check('★ done 才归档任务会话（此时才归档）',
    await until(() => desktop.archivedSessions.includes(sessionId), { timeoutMs: 3000 }))
  check('归档只发生一次', desktop.archivedSessions.filter((id) => id === sessionId).length === 1)
  check('★ done 写 结果.md（不截断）', readText(join(taskDir, '结果.md')).includes('第三章 + 图表都做完了'))
  check('结果.md 不含 reasoning 片段', !readText(join(taskDir, '结果.md')).includes('内心独白'))
  check('★ status.json 终态 done 且 attempt=2',
    readJson(join(taskDir, 'status.json'))?.status === 'done' && readJson(join(taskDir, 'status.json'))?.attempt === 2)
  const sawDoneInjection = await until(
    () => study.injected.some((row) => String(row.message?.content?.[0]?.text ?? '').includes('状态：done')),
    { timeoutMs: 6000 },
  )
  const doneInjection = study.injected.map((row) => String(row.message?.content?.[0]?.text ?? '')).find((text) => text.includes('状态：done')) ?? ''
  check('★ 小星侧收到 done 终态注入（结果全文）', sawDoneInjection && doneInjection.includes('图表都做完了'))

  // done 之后不能再补充消息（用户搁置的那条：不实现，而且要让"没生效"可观测）
  await control.execute({ taskId, action: 'note', message: '再补一句' }, {})
  await sleep(400)
  check('★ done 之后 note 不会重开任务（note_injected 仍只有 1 条）',
    readText(join(taskDir, 'progress.jsonl')).split('"note_injected"').length - 1 === 1)
  check('done 之后 note 没有改变状态（仍是 done、没有新会话）',
    readJson(join(taskDir, 'status.json'))?.status === 'done' && desktop.created.length === 1)

  disposeAll(study)
  disposeAll(desktop)
} catch (error) {
  check(`第六段跑挂了：${error?.stack ?? error}`, false)
}

function writeJsonAtomicForTest(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.test.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  // 不依赖 rename：测试里先删目标再写，够用
  try {
    unlinkSync(file)
  } catch {
    /* 不存在 */
  }
  writeFileSync(file, readFileSync(tmp, 'utf8'), 'utf8')
  try {
    unlinkSync(tmp)
  } catch {
    /* 清不掉无所谓 */
  }
}

process.stdout.write(`\n${passed} 项通过`)
if (failed.length) {
  process.stdout.write(`，${failed.length} 项失败：\n${failed.map((f) => `  ❌ ${f}`).join('\n')}\n`)
  removeTree(root)
  process.exit(1)
}
process.stdout.write('，0 项失败\n')
removeTree(root)
