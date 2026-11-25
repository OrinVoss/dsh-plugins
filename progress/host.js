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
  '- 时机：每完成一个可验证的阶段（「扫描完毕」「修复完成」「构建通过」），或**每 3–4 个工具调用**报一次。',
  '  不要每调用一个工具就报；一两步就能交付的短任务不必报。',
  '  宿主会在**连续 4 次工具调用**没上报时提醒你——收到提醒就先补一张卡再继续。',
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
 * 每会话的「距上次上报过了几次工具调用」计数器。
 *
 * 纯逻辑、不碰 ctx，便于自检直接构造场景测：
 *   record(sid,'grep') ×4 → take(sid,4) === 4 并把计数清零；
 *   record(sid,'report_progress') 立刻把计数清零（上报过就不算漏报）。
 */
function createTracker() {
  const sinceReport = new Map()
  return {
    record(sessionId, toolName) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (toolName === TOOL_NAME) {
        sinceReport.set(sessionId, 0)
        return
      }
      sinceReport.set(sessionId, (sinceReport.get(sessionId) || 0) + 1)
    },
    pending(sessionId) {
      return sinceReport.get(sessionId) || 0
    },
    /** 达到阈值就取走计数（清零并返回 n），否则返回 0 —— 取走即冷却，不会每步都催。 */
    take(sessionId, threshold) {
      const n = sinceReport.get(sessionId) || 0
      if (!(threshold > 0) || n < threshold) return 0
      sinceReport.set(sessionId, 0)
      return n
    },
    forget(sessionId) {
      sinceReport.delete(sessionId)
    }
  }
}

function nudgeText(n) {
  return [
    `〔进度提醒〕本会话已连续 ${n} 次工具调用没有上报进度。`,
    '现在先调用 `report_progress` 汇报当前阶段（title 用完成态一句话、items 给 2–4 条结论与数字、status 视情况填 done/running/blocked），再继续干活。',
    '如果只剩一两步就收尾，可以跳过这条提醒直接交付。'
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

/** 注册「连续 N 次工具调用没上报就提醒」的规则。 */
function installNudge(ctx, threshold) {
  const tracker = createTracker()
  ctx.inject(['sessions', 'agents'], (scoped) => {
    try {
      scoped.on('session/event', (session, event) => {
        try {
          if (!event || event.type !== 'tool/call') return
          const name = event.data && event.data.name
          tracker.record(sessionIdOfSession(session), typeof name === 'string' ? name : '')
        } catch (_) { /* 计数失败不能影响会话 */ }
      })

      scoped.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        try {
          if (!decision || decision.kind === 'reject') return decision
          const count = tracker.take(sessionIdOfAgent(payload && payload.agent), threshold)
          if (count === 0) return decision
          const message = await makeUserMessage({
            content: [{ type: 'text', text: nudgeText(count) }],
            source: { kind: NUDGE_SOURCE_KIND, form: 'instructions' }
          })
          return { ...decision, messages: [...(decision.messages || []), message] }
        } catch (err) {
          ctx.logger.warn('dsh-progress: 进度提醒注入失败（本轮跳过）: %o', err)
          return decision
        }
      })

      ctx.logger.info('dsh-progress: 进度提醒已启用（连续 %d 次工具调用无上报时提醒一次）', threshold)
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
    const threshold = Number.isFinite(cfg.nudgeAfterTools) && cfg.nudgeAfterTools > 0
      ? Math.floor(cfg.nudgeAfterTools)
      : 4
    installNudge(ctx, threshold)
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
  _internal: { buildTool, DEFAULT_PROMPT, TOOL_NAME, SECTION_NAME, oneLine, createTracker, nudgeText }
}
