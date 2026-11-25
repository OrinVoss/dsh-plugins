'use strict'

// dsh-progress — 宿主半边。
//
// 只依赖 ctx.tools 与可选的 ctx.systemPrompt，不 import 任何 @deepseek-ai/* 包，
// 因此不经过 DSH 的模块解析拦截层，加载失败的风险最低。
//
// 它做两件事：
//   1. 注册 `report_progress` 工具——模型在阶段边界调用一次，参数就是那张卡的全部内容；
//      卡片由客户端半边（client.js）通过 tool.call.toolview 的 report_progress 键渲染，
//      历史回放时从会话日志里的同一次 tool/call 参数重建，不需要任何额外存储。
//   2. 往系统提示里加一段「进度上报」规则（order 520，紧跟 PLAN_POLICY），
//      让这个习惯默认对所有会话生效，不必每次开口要求。
//
// 注意：不要往工具返回值里塞长文本。返回值会进模型上下文，这里只回一行确认。

const TOOL_NAME = 'report_progress'
const SECTION_NAME = 'progress-report-policy'

const DEFAULT_PROMPT = [
  '## 进度上报',
  '',
  '长任务里用 `report_progress` 向用户报阶段进度。它是过程可见性，**不替代**最终回答。',
  '',
  '- 时机：每完成一个可验证的阶段（「扫描完毕」「修复完成」「构建通过」），或每 3–4 个工具调用报一次。',
  '  不要每调用一个工具就报；一两步就能交付的短任务不必报。',
  '  宿主会在这些时机提醒你：**改完文件之后**、一阶段**超过约 3 分钟**、**连续多次工具失败**、或累积工作量偏大。',
  '  收到提醒就先补一张卡再继续（已到收尾就跳过）。',
  '- `title`：一句话概括**刚完成**的事，用完成态（如「297 条公式核对完毕，0 结构错误」），≤30 字；',
  '  不要写「继续处理中」这类空话。',
  '- `items`：2–4 条结论与关键数字，每条 ≤40 字。不要复述命令、日志或计划步骤。',
  '- `next`：一句话说明接下来做什么；没有就省略。',
  '- `status`：`done` = 阶段完成；`running` = 仍在推进但有值得看的中间结果；',
  '  `blocked` = 遇到阻塞，把阻塞原因写进 `items`。',
  '- `percent`：能估出整体完成度时给 0–100 的整数，卡片会画进度条；估不准就省略。',
  '',
  '- 子代理同样适用：子会话里的阶段进度由它自己上报，主代理只负责汇总结果，不必替它转述。',
  '',
  '交付时仍然要写正常回复，不能只发一张进度卡。',
].join('\n')

/** 组装一个 registry-ready 的工具定义（不使用 defineTool，避免额外依赖）。 */
function defineTool(spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    timeoutMs: spec.timeoutMs,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } }
      },
      render: (_args, value) => [{ type: 'text', text: value.text }]
    },
    execute: spec.execute
  }
}

function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
}

function buildTool(maxItems) {
  return defineTool({
    name: TOOL_NAME,
    description:
      '把当前阶段进度报给用户（对话流里渲染成一张进度卡）。' +
      '在完成一个可验证的阶段、或连续 3–5 个工具调用之后调用一次；不要每个工具都调用，短任务不必调用。' +
      'title 用完成态一句话（≤30 字）；items 给 2–4 条结论与关键数字；next 说明下一步。' +
      '子代理在自己的会话里同样可以调用。' +
      '它只是过程可见性，不替代最终回答。',
    timeoutMs: 10000,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: {
          type: 'string',
          description: '一句话概括刚完成的阶段，完成态，≤30 字（例：297 条公式核对完毕，0 结构错误）'
        },
        items: {
          type: 'array',
          items: { type: 'string' },
          description: `2–4 条结论与关键数字，每条 ≤40 字；不要复述命令或日志（超过 ${maxItems} 条会被截断）`
        },
        status: {
          type: 'string',
          enum: ['done', 'running', 'blocked'],
          description: 'done = 阶段完成（默认）；running = 仍在推进但有中间结果；blocked = 遇到阻塞'
        },
        next: {
          type: 'string',
          description: '下一步要做什么，一句话；没有就省略'
        },
        percent: {
          type: 'number',
          minimum: 0,
          maximum: 100,
          description: '整体完成度 0–100 的整数；估不准就省略'
        }
      }
    },
    execute(args) {
      const title = oneLine(args && args.title)
      if (title === '') {
        return { text: 'report_progress 未生效：title 不能为空。用一句话概括刚完成的阶段。' }
      }
      const status = args && args.status
      const tag = status === 'blocked' ? '（阻塞）' : (status === 'running' ? '（进行中）' : '')
      return { text: `已上报进度：${title}${tag}` }
    }
  })
}

const NUDGE_SOURCE_KIND = 'progress-nudge'

/**
 * 工具「重量」：不是所有调用都等价。
 *   - 读类（read/grep/glob…）很轻，连读十个文件未必值得打断；
 *   - 写盘类（write/edit/apply_patch）是一次**产出**，既是重量 3，也是天然的上报点；
 *   - 命令 / 子代理 / 联网属于重活，重量 2；
 *   - 其余（ask_user_question、todo_write…）按 1 计。
 */
const PRODUCE_TOOL = /^(write|edit|apply_patch)$/
const HEAVY_TOOL = /^(bash|pwsh|terminal_|job_|subagent|workflow|web_|present)/

function weightOf(toolName) {
  if (typeof toolName !== 'string' || toolName === '') return 1
  if (toolName === TOOL_NAME) return 0
  if (PRODUCE_TOOL.test(toolName)) return 3
  if (HEAVY_TOOL.test(toolName)) return 2
  return 1
}

function isProducing(toolName) {
  return typeof toolName === 'string' && PRODUCE_TOOL.test(toolName)
}

const DEFAULTS = {
  /** 累积工作量到多少点才考虑按量提醒。 */
  score: 6,
  /** 至少发生过几次工具调用才允许提醒（避免单独一次 read 就催）。 */
  minCalls: 2,
  /** 距上次汇报超过这么久（且有工作量）就按时间提醒。 */
  quietMs: 180000,
  /** 两次提醒之间的最小间隔。 */
  minGapMs: 30000,
  /** 单次提醒后，下一次按量提醒需要的分数递增步长与上限（避免越催越密）。 */
  backoffStep: 1,
  maxNeedScore: 10,
}

/**
 * 进度提醒规则引擎（纯逻辑、可注入时钟，便于自检）。
 *
 * 触发条件（按优先级，命中一个就提醒）：
 *   errors      最近连续 ≥3 次工具调用失败 → 提醒顺便用 blocked 报卡住的点
 *   after-edit  刚有写盘产出且分数 ≥3 → 这是天然上报点
 *   time        距上次汇报 ≥quietMs 且分数 ≥2 → 按时间提醒
 *   weight      累积分数 ≥ needScore → 按工作量提醒
 *
 * 提醒后统一冷却：分数/调用数/连续失败清零、needScore 递增（自适应退避）、记 lastNudgeAt。
 * 模型一上报（report_progress）就全部清零，needScore 复位——汇报本身会让它更"值钱"地少催。
 */
function createNudgeEngine(options) {
  const cfg = { ...DEFAULTS, ...(options || {}) }
  const clock = typeof cfg.now === 'function' ? cfg.now : () => Date.now()
  const byId = new Map()

  function stateOf(sessionId) {
    let st = byId.get(sessionId)
    if (st === undefined) {
      st = {
        score: 0,
        calls: 0,
        errors: 0,
        produced: false,
        produceCount: 0,
        firstSeenAt: clock(),
        lastReportAt: 0,
        lastNudgeAt: 0,
        nudges: 0,
        needScore: cfg.score,
        stopping: false
      }
      byId.set(sessionId, st)
    }
    return st
  }

  return {
    config: cfg,
    /** 记一次工具调用。 */
    recordCall(sessionId, toolName) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const st = stateOf(sessionId)
      if (toolName === TOOL_NAME) {
        this.recordReport(sessionId)
        return
      }
      st.score += weightOf(toolName)
      st.calls += 1
      if (isProducing(toolName)) {
        st.produced = true
        st.produceCount += 1
      }
    },
    /** 记一次工具结果：只看失败次数，用于"卡住了"的判断。 */
    recordResult(sessionId, isError) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (isError !== true) return
      stateOf(sessionId).errors += 1
    },
    /** 模型上报了：清零并复位退避。 */
    recordReport(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const st = stateOf(sessionId)
      st.score = 0
      st.calls = 0
      st.errors = 0
      st.produced = false
      st.produceCount = 0
      st.lastReportAt = clock()
      st.nudges = 0
      st.needScore = cfg.score
    },
    noteTurnStopping(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      stateOf(sessionId).stopping = true
    },
    noteTurnStart(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      stateOf(sessionId).stopping = false
    },
    /** 判断现在要不要提醒；要就返回 { fire, reason, ... }，并就地冷却。 */
    evaluate(sessionId, now) {
      if (typeof sessionId !== 'string' || sessionId === '') return { fire: false }
      const st = stateOf(sessionId)
      const at = Number.isFinite(now) ? now : clock()
      if (st.stopping) return { fire: false }
      if (st.calls < cfg.minCalls) return { fire: false }
      if (st.lastNudgeAt !== 0 && at - st.lastNudgeAt < cfg.minGapMs) return { fire: false }

      // 还没汇报过就从会话首次活动算起：跑了很久一次都没报，也该提醒。
      const base = st.lastReportAt !== 0 ? st.lastReportAt : st.firstSeenAt
      const quietMs = at - base
      // 「改完文件」是天然上报点，但要**两次写盘**才算完成一个阶段：
      // 只改一个文件就打断会太吵（2026-11-25 实测：每 edit 一次就催，被判定为噪音）。
      const editNeed = Math.max(4, st.needScore - 2)
      let reason = ''
      if (st.errors >= 3) reason = 'errors'
      else if (st.produceCount >= 2 && st.score >= editNeed) reason = 'after-edit'
      else if (quietMs >= cfg.quietMs && st.score >= 2) reason = 'time'
      else if (st.score >= st.needScore) reason = 'weight'
      if (reason === '') return { fire: false }

      const verdict = {
        fire: true,
        reason,
        score: st.score,
        calls: st.calls,
        errors: st.errors,
        minutes: Number.isFinite(quietMs) ? Math.max(1, Math.round(quietMs / 60000)) : 0,
        attempt: st.nudges + 1
      }
      st.score = 0
      st.calls = 0
      st.errors = 0
      st.produced = false
      st.produceCount = 0
      st.lastNudgeAt = at
      st.nudges += 1
      st.needScore = Math.min(st.needScore + cfg.backoffStep, cfg.maxNeedScore)
      return verdict
    },
    /** 自检用。 */
    peek(sessionId) {
      return { ...(byId.get(sessionId) || {}) }
    },
    forget(sessionId) {
      byId.delete(sessionId)
    }
  }
}

/** 按触发理由生成提醒文案；同一轮里反复提醒会加重语气。 */
function nudgeText(verdict) {
  const v = verdict && verdict.fire ? verdict : { reason: 'weight', score: 0, calls: 0, errors: 0, minutes: 0, attempt: 1 }
  const lead = v.attempt > 1 ? `〔进度提醒 · 第 ${v.attempt} 次〕` : '〔进度提醒〕'
  const why =
    v.reason === 'errors' ? `最近连续 ${v.errors} 次工具调用失败`
      : v.reason === 'after-edit' ? '刚改完文件，正好是天然的上报点'
        : v.reason === 'time' ? `距上次汇报已经 ${v.minutes} 分钟，中间做了 ${v.calls} 次工具调用`
          : `这一阶段已累积 ${v.calls} 次工具调用没有汇报`
  return [
    lead,
    `${why}。`,
    '现在先调用 `report_progress` 汇报：title 用完成态一句话，items 给 2–4 条结论与关键数字，',
    v.reason === 'errors' ? 'status 填 blocked 并说明卡在哪，' : 'status 视情况填 done/running/blocked，',
    'next 写清下一步。若只剩一两步就收尾，可以跳过这次提醒。'
  ].join('')
}

function sessionIdOfSession(session) {
  if (!session) return ''
  const header = session.header || session
  return String((header && header.id) || '')
}

function sessionIdOfAgent(agent) {
  return agent && agent.session ? sessionIdOfSession(agent.session) : ''
}

/**
 * 造一条 DSH user message。
 *
 * 生产环境优先用官方工厂（`@deepseek-ai/dsh-llm` 的 createUserMessage）；
 * 解析不到时退化成同形状对象（有 id/role/content/source），保证在任何 profile 里都能用。
 */
async function makeUserMessage({ content, source }) {
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    if (typeof mod.createUserMessage === 'function') return mod.createUserMessage({ content, source })
  } catch (_) { /* 没有这个包就用下面的兜底 */ }
  return {
    id: `progress-nudge-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`,
    role: 'user',
    content,
    source,
    createdAt: Date.now()
  }
}

/** 注册「更聪明一点的」进度提醒规则（仍然是确定性规则，不是模型判断）。 */
function installNudge(ctx, options) {
  const engine = createNudgeEngine(options)
  ctx.inject(['sessions', 'agents'], (scoped) => {
    try {
      scoped.on('session/event', (session, event) => {
        try {
          if (!event || typeof event.type !== 'string') return
          const sid = sessionIdOfSession(session)
          if (event.type === 'tool/call') {
            const name = event.data && event.data.name
            engine.recordCall(sid, typeof name === 'string' ? name : '')
            return
          }
          if (event.type === 'tool/result') {
            const message = event.data && event.data.message
            engine.recordResult(sid, !!(message && message.isError === true))
            return
          }
          if (event.type === 'turn/start') engine.noteTurnStart(sid)
        } catch (_) { /* 计数失败不能影响会话 */ }
      })

      // 一轮马上要收尾时不再催：模型已经在写交付了。
      scoped.on('agent/turn-stopping', (payload) => {
        try {
          engine.noteTurnStopping(sessionIdOfAgent(payload && payload.agent))
        } catch (_) { /* 忽略 */ }
      })

      scoped.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        try {
          if (!decision || decision.kind === 'reject') return decision
          const verdict = engine.evaluate(sessionIdOfAgent(payload && payload.agent), Date.now())
          if (!verdict.fire) return decision
          const message = await makeUserMessage({
            content: [{ type: 'text', text: nudgeText(verdict) }],
            source: { kind: NUDGE_SOURCE_KIND, form: 'instructions' }
          })
          return { ...decision, messages: [...(decision.messages || []), message] }
        } catch (err) {
          ctx.logger.warn('dsh-progress: 进度提醒注入失败（本轮跳过）: %o', err)
          return decision
        }
      })

      ctx.logger.info(
        'dsh-progress: 进度提醒已启用（累积 %d 分 / 静默 %d 分钟 / 最短间隔 %d 秒）',
        engine.config.score,
        Math.round(engine.config.quietMs / 60000),
        Math.round(engine.config.minGapMs / 1000)
      )
    } catch (err) {
      // 事件注册失败也不能带崩工具本身
      ctx.logger.warn('dsh-progress: 进度提醒注册失败（工具仍可用）: %o', err)
    }
  })
}

function applyInner(ctx, config) {
  const cfg = config && typeof config === 'object' ? config : {}
  if (cfg.enabled === false) {
    ctx.logger.info('dsh-progress: config.enabled=false，未注册工具与提示段')
    return
  }

  const maxItems = Number.isFinite(cfg.maxItems) && cfg.maxItems > 0
    ? Math.min(Math.floor(cfg.maxItems), 20)
    : 6

  ctx.effect(
    () => ctx.tools.register(buildTool(maxItems)),
    'dsh-progress: report_progress'
  )

  if (cfg.nudge !== false) {
    installNudge(ctx, {
      score: Number.isFinite(cfg.nudgeScore) && cfg.nudgeScore > 0 ? cfg.nudgeScore : undefined,
      quietMs: Number.isFinite(cfg.nudgeQuietMs) && cfg.nudgeQuietMs > 0 ? cfg.nudgeQuietMs : undefined
    })
  }

  if (cfg.prompt !== false) {
    const order = Number.isFinite(cfg.sectionOrder) ? cfg.sectionOrder : 520
    // systemPrompt 在精简 profile 里可能不存在：用 ctx.inject 可选挂载，
    // 缺了它插件仍然提供工具，不会整包加载失败。
    ctx.inject(['systemPrompt'], (promptCtx) => {
      try {
        promptCtx.effect(
          () => promptCtx.systemPrompt.section({ name: SECTION_NAME, order, text: DEFAULT_PROMPT }),
          'dsh-progress: prompt section'
        )
        ctx.logger.info('dsh-progress: 提示段 %s 已注册（order %d）', SECTION_NAME, order)
      } catch (err) {
        promptCtx.logger.warn('dsh-progress: 提示段注册失败（工具仍可用）: %o', err)
      }
    })
  }

  ctx.logger.info('dsh-progress: 工具 %s 已注册', TOOL_NAME)
}

module.exports = {
  name: 'dsh-progress',
  inject: ['tools'],
  apply(ctx, config) {
    return applyInner(ctx, config)
  },
  // 供自检直接调用（不经过 cordis）
  _internal: {
    buildTool,
    DEFAULT_PROMPT,
    TOOL_NAME,
    SECTION_NAME,
    oneLine,
    createNudgeEngine,
    nudgeText,
    weightOf
  }
}
