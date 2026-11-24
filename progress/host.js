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
  '- 时机：每完成一个可验证的阶段（「扫描完毕」「修复完成」「构建通过」），或连续 3–5 个工具调用之后。',
  '  不要每调用一个工具就报；一两步就能交付的短任务不必报。',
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
  _internal: { buildTool, DEFAULT_PROMPT, TOOL_NAME, SECTION_NAME, oneLine }
}
