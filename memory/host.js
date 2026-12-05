'use strict'

// dsh-memory — host 半边。
//
// 只依赖 ctx.tools、可选的 ctx.webServer 与 Node 内置模块，不 import 任何
// @deepseek-ai/* 包，因此不依赖 DSH 的模块解析拦截层，加载失败的风险最低。
// 浏览器半边在 client.js（设置 → 记忆，注册进 settings.section 插槽），
// 宿主接口是 /memory-api/*（设置页的数据源，共七个路由）。
//
// 开发循环：HMR 只跟踪本入口文件，改完 lib/store.js 后碰一下本文件
// （或在 cordis.patch.yml 里动一下 memory 的配置）即可重挂载；
// 记忆的磁盘格式、索引维护、AGENTS.md 托管区块等全部逻辑在 lib/store.js，
// 那部分可以脱离 DSH 单独跑（见 selfcheck.cjs 与 plugintest.cjs）。
//
// v0.4.0（2026-11-01）：新增 memory_edit 工具（正文查找替换「唯一匹配」/ 末尾追加 / 改元数据 + preview），
// 让模型不必为了改一句话整篇重写 body（也就不会再顺手把别的内容改丢）。
// v0.3.1（2026-10-01）：lib/store.js 修掉「overwrite 漏传 section → 索引同 target 重复登记」
// （根因与修复见 README §7.1），新增 reindex.cjs 修已写脏的库；本行同时让 HMR 重挂载入口。

// 加载期兜底：DSH 的 fiber 失败信息在界面上不易取到，这里把真实异常落盘，
// 便于安装期诊断。成功加载后这个文件会被清掉。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
function dshHomeDir() {
  const env = process.env.DSH_HOME
  if (env && env.trim()) return env.trim()
  return path.join(os.homedir(), '.dsh')
}
function reportLoadError(err) {
  try {
    const file = path.join(dshHomeDir(), 'memory', '.dsh-memory-load-error.log')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      `[${new Date().toISOString()}] dsh-memory 加载失败\n${(err && err.stack) || String(err)}\n` +
        `\n配置：${JSON.stringify(globalThis.__dshMemoryConfig || null)}\n`,
      'utf8'
    )
  } catch (_) { /* 诊断失败不能再抛 */ }
}
function clearLoadError() {
  try { fs.unlinkSync(path.join(dshHomeDir(), 'memory', '.dsh-memory-load-error.log')) } catch (_) { /* 不存在就算了 */ }
}

let storeLib
let healthLib
try {
  // DSH 重挂载只重新导入本入口文件，经 CommonJS require 进来的 lib/*.js
  // 会留在 require.cache 里；显式清掉，保证改完立刻生效，不必为此重启桌面端。
  try {
    delete require.cache[require.resolve('./lib/store')]
    delete require.cache[require.resolve('./lib/health')]
  } catch (_) { /* 首次加载时缓存里本来就没有 */ }
  storeLib = require('./lib/store')
  healthLib = require('./lib/health')
} catch (err) {
  reportLoadError(err)
  throw err
}
const { createStore, ENTRY_TYPES, DEFAULT_SECTION, PROJECT_KEY_RE, AGENT_KEY_RE } = storeLib

const SCOPES = ['global', 'project', 'agent', 'auto']

const SCOPE_PARAM = {
  type: 'string',
  enum: SCOPES,
  description:
    'global = 跨工作区、跨 Agent 通用的长期记忆；project = 只对当前工作区成立；' +
    'agent = 只对 DSH 这个 Agent 成立（落 agents/<id>/ 专属分区）；auto = 先项目、再 Agent 专属、后全局（search/read/forget 默认）'
}

function textResult(text) {
  return { type: 'text', text }
}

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
      render: (_args, value) => [textResult(value.text)]
    },
    execute: spec.execute
  }
}

function cwdOf(exec) {
  const session = exec && exec.agent && exec.agent.session
  if (!session) return null
  return (session.header && session.header.cwd) || null
}

function sessionIdOf(exec) {
  const session = exec && exec.agent && exec.agent.session
  if (!session) return null
  return (session.header && session.header.id) || session.id || null
}

function resolveScope(store, wanted, name, cwd) {
  if (wanted && wanted !== 'auto') return wanted
  if (wanted === 'global') return 'global'
  // auto：先项目，再 Agent 专属分区，最后全局
  try {
    const hit = store.read('project', name, cwd)
    if (hit.found) return 'project'
  } catch (_) { /* 无 cwd 时项目作用域不可用 */ }
  if (store.agentId) {
    try {
      const hit = store.read('agent', name, store.agentId)
      if (hit.found) return 'agent'
    } catch (_) { /* 分区不可用就当没有 */ }
  }
  return 'global'
}

/** 各作用域的寻址键：project 用会话 cwd，agent 用配置的分区 id，global 不用。 */
function scopeKeyOf(store, scope, cwd) {
  return scope === 'agent' ? store.agentId : cwd
}

/** 回执里给模型看的作用域中文名。 */
function scopeLabel(scope, key) {
  if (scope === 'global') return '全局记忆'
  if (scope === 'agent') return `Agent 专属记忆（${key}）`
  return `工作区记忆（${key}）`
}

/** 单行化：编辑回执里的字段值不能带换行（否则会把 diff 排版搞乱）。 */
function inlineText(value) {
  return String(value == null ? '' : value).replace(/\r?\n/g, ' ').trim()
}

/**
 * 渲染编辑前后的差异（给模型看的 preview 与回执）。
 * 正文按行做前缀/后缀裁剪，最多各 7 行；元数据变化单独列。
 */
function renderEditDiff(before, after) {
  const out = []
  for (const key of ['description', 'brief', 'type']) {
    const a = inlineText(before.meta[key])
    const b = inlineText(after.meta[key])
    if (a !== b) {
      out.push(`- ${key}: ${a || '（空）'}`)
      out.push(`+ ${key}: ${b || '（空）'}`)
    }
  }
  if (before.body !== after.body) {
    const a = before.body.split('\n')
    const b = after.body.split('\n')
    let start = 0
    while (start < a.length && start < b.length && a[start] === b[start]) start += 1
    let endA = a.length - 1
    let endB = b.length - 1
    while (endA >= start && endB >= start && a[endA] === b[endB]) { endA -= 1; endB -= 1 }
    const removed = a.slice(start, endA + 1)
    const added = b.slice(start, endB + 1)
    if (removed.length > 0 || added.length > 0) {
      out.push(`正文第 ${start + 1} 行起：`)
      for (const line of removed.slice(0, 7)) out.push(`- ${line}`)
      for (const line of added.slice(0, 7)) out.push(`+ ${line}`)
      if (removed.length > 7 || added.length > 7) out.push('…（差异过长已截断；完整内容用 memory_read 看）')
    }
  }
  return out.join('\n')
}

/** 把 store 抛出的错误转成模型可读的文本，而不是让整个工具调用失败。 */
function attempt(toolName, fn) {
  try {
    return fn()
  } catch (err) {
    return { text: `${toolName} 失败：${String((err && err.message) || err)}` }
  }
}

function applyInner(ctx, config) {
  const cfg = config || {}
  const store = createStore({
    home: cfg.home,
    dshHome: cfg.dshHome,
    agentsPath: cfg.agentsPath,
    maxBlockBytes: cfg.maxBlockBytes,
    briefInIndex: cfg.briefInIndex,
    groupHeadingsInIndex: cfg.groupHeadingsInIndex,
    dropRedundantBrief: cfg.dropRedundantBrief,
    autoCommit: cfg.autoCommit,
    injectProjectBlock: cfg.injectProjectBlock,
    projectBlockFile: cfg.projectBlockFile,
    maxProjectBlockBytes: cfg.maxProjectBlockBytes,
    // DSH 自己的 Agent 专属分区：默认 dsh；显式配 false/空串可关掉 agent 作用域
    agentId: cfg.agentId === undefined ? 'dsh' : cfg.agentId || null,
    agentBlockBytes: cfg.agentBlockBytes
  })
  const autoSync = cfg.autoAgentsSync !== false

  const sync = (cwd) => {
    if (!autoSync) return
    try {
      store.syncAgents(cwd)
      // 有 cwd 时顺带把「工作区记忆」区块写进工作区自己的指令文件（默认 AGENTS.local.md）。
      // 全局区块进 ~/.dsh/AGENTS.md，两者互不影响；没有项目条目时这个调用是空操作。
      if (cwd) {
        const ws = store.syncWorkspaceAgents(cwd)
        if (ws && ws.changed) ctx.logger.info('dsh-memory: 已同步工作区记忆区块 → %s', ws.path)
      }
    } catch (err) {
      ctx.logger.warn('dsh-memory: 同步 AGENTS.md 失败: %o', err)
    }
  }

  ctx.effect(() => defineRegister(ctx, defineTool({
    name: 'memory_write',
    description:
      '**写之前先查重**：先用 `memory_search`（不带 query 直接列出索引，最快扫同主题）或 `memory_read` 看有没有已经写过同一件事的条目。' +
      '**有就更新它**——用同一个 name 带 `overwrite: true` 重写，不要为同一事实换 slug 新建近似条目；' +
      '重复条目会撑大索引与注入块、让检索命中被分散。确认是新事实才新建；新建时若撞上相近条目的标题/摘要会被拦下' +
      '（确实不同才带 `allowSimilar: true`）。' +
      'scope=global 用于「换任何工作区、换任何 Agent 都成立」的事实（机器环境、网络代理、工具链路径、用户偏好、踩过的坑）；' +
      'scope=project 用于只对当前工作区成立的决策与坑；' +
      'scope=agent 用于只对 DSH 这个 Agent 成立的架构/配置/运维记忆（落 agents/<id>/ 专属分区，别的 Agent 看不到）。' +
      'name 是稳定的英文/拼音小写 slug，可用 "/" 分子目录（如 preferences/git-local-commit-only）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['scope', 'name', 'description', 'body'],
      properties: {
        scope: { type: 'string', enum: ['global', 'project', 'agent'], description: 'global | project | agent' },
        name: {
          type: 'string',
          description: '稳定 slug，kebab-case；可含 "/" 分目录，如 tools/dsh-desktop-app'
        },
        title: { type: 'string', description: '索引里显示的中文标题；省略则用 name 末段' },
        description: {
          type: 'string',
          description: '一句话摘要（≤80 字），会出现在索引条目里；这句话决定以后能不能被检索到'
        },
        brief: {
          type: 'string',
          description:
            '注入块的压缩摘要：≤12 个汉字（不是截断，是把摘要重写成一句更短的关键提示，如「代理 10808 + 工具路径权威条」）。' +
            '注入时每条只显示它，完整 description 仍用于检索与详情。省略则沿用条目里已有的 brief。'
        },
        type: {
          type: 'string',
          enum: ENTRY_TYPES,
          description: `条目类型：${ENTRY_TYPES.join(' | ')}（默认 reference）`
        },
        section: {
          type: 'string',
          description: `全局索引里的分组标题（如「本机与网络」「工具配置」）；省略则用 name 的首段目录或「${DEFAULT_SECTION}」`
        },
        body: {
          type: 'string',
          description: '正文 Markdown。建议写成「事实 → **Why:** 为什么 → **How to apply:** 怎么用」，并可用 [[other-memory-name]] 互链'
        },
        overwrite: { type: 'boolean', description: '条目已存在时是否整条替换（默认 false，会拒绝并提示）' },
        allowSimilar: {
          type: 'boolean',
          description:
            '仅当确认这是**新事实**、与已有相近条目不是同一件事时传 true，才能强行新建' +
            '（默认 false：新建时撞上同标题/同摘要/近名条目会被拦下，提示你改用 overwrite 更新原条目）'
        }
      }
    },
    execute(args, exec) {
      const cwd = cwdOf(exec)
      return attempt('memory_write', () => {
        const scope = args.scope === 'project' ? 'project' : args.scope === 'agent' ? 'agent' : 'global'
        if (scope === 'agent' && !store.agentId) {
          return { text: 'memory_write 未写入：本实例没有配置 Agent 专属分区（agentId），请改用 global 或 project。' }
        }
        const res = store.write(scope, {
          name: args.name,
          title: args.title,
          description: args.description,
          brief: args.brief,
          type: args.type,
          section: args.section,
          body: args.body,
          overwrite: args.overwrite === true,
          allowSimilar: args.allowSimilar === true,
          sessionId: sessionIdOf(exec)
        }, scopeKeyOf(store, scope, cwd))
        if (!res.ok) return { text: `memory_write 未写入：${res.message}` }
        sync(cwd)
        const where = scopeLabel(res.scope, res.key)
        return {
          text: [
            `${res.updated ? '已更新' : '已写入'}${where}：\`${res.target}\``,
            `索引：\`${res.indexFile}\`（分组「${res.section}」）`,
            autoSync ? `全局指令 \`${store.agentsPath}\` 的记忆索引区块已同步，下个会话自动可见。` : '',
            res.commit && res.commit.committed ? '记忆库已本地提交（未推送）。'
              : res.commit && res.commit.reason === 'not-a-repo' ? '（记忆库不是 git 仓库，未提交）'
                : res.commit && res.commit.reason === 'disabled' ? '' : ''
          ].filter(Boolean).join('\n')
        }
      })
    }
  })), 'dsh-memory: memory_write')

  ctx.effect(() => defineRegister(ctx, defineTool({
    name: 'memory_search',
    description:
      '按关键词检索长期记忆，直接返回命中的条目正文。任务涉及本机环境、网络代理、工具链、用户偏好、交付物制作技巧，或要新建管线/踩到似曾相识的坑时，先用它。' +
      'query 省略则返回索引（只有标题+摘要）。' +
      '**写记忆前也先跑它查重**：不带 query 列一遍索引，看到同主题条目就直接用 memory_read 读出来、' +
      '再用 memory_write 带 overwrite 更新，而不是新建一条。scope 默认 auto（项目 + 全局）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '关键词；支持中文子串。省略则只列索引' },
        scope: { ...SCOPE_PARAM },
        limit: { type: 'integer', description: '最多返回几条正文（默认 5，上限 12）' }
      }
    },
    execute(args, exec) {
      const cwd = cwdOf(exec)
      const wanted = args.scope || 'auto'
      const scopes = wanted === 'auto'
        ? ['project', 'agent', 'global'].filter((s) => s !== 'agent' || store.agentId)
        : [wanted]
      const limit = Math.min(Math.max(1, Number(args.limit) || 5), 12)
      const chunks = []
      const searched = []
      const perHitBudget = 6000
      let total = 0
      let budget = 24000
      for (const scope of scopes) {
        let res
        try {
          res = store.search(scope, args.query, scopeKeyOf(store, scope, cwd), limit)
        } catch (err) {
          if ((scope === 'project' || scope === 'agent') && wanted === 'auto') continue
          return { text: `memory_search 失败：${String((err && err.message) || err)}` }
        }
        searched.push(scope === 'global' ? '全局记忆' : scope === 'agent' ? 'Agent 专属记忆' : '当前工作区记忆')
        total += res.total
        if (res.results.length === 0) continue
        const label = scope === 'global' ? '全局记忆' : scope === 'agent' ? `Agent 专属记忆（${store.agentId}）` : '工作区记忆'
        const lines = [`## ${label}（命中 ${res.total} 条，显示 ${res.results.length} 条）`]
        res.results.forEach((hit, index) => {
          const head = `### ${hit.title}\n\`${hit.target}\`${hit.summary ? ` — ${hit.summary}` : ''}`
          const body = String(hit.body || '')
          // 命中多时按剩余条目均分预算，避免一条 8 KB 的大条目把上下文吃光
          const remaining = res.results.length - index
          const allowance = Math.min(perHitBudget, Math.max(1200, Math.floor(budget / remaining)))
          if (body.length <= allowance) {
            budget -= body.length
            lines.push(`${head}\n\n${body}`)
          } else {
            budget -= allowance
            lines.push(
              `${head}\n\n${body.slice(0, allowance)}\n\n…（正文共 ${body.length} 字，已截断；要用全文请 memory_read \`${hit.target.replace(/\.md$/, '')}\`）`
            )
          }
        })
        chunks.push(lines.join('\n\n'))
      }
      if (chunks.length === 0) {
        const where = searched.length ? searched.join(' + ') : '（没有可搜索的作用域）'
        return {
          text: args.query
            ? `没有命中「${args.query}」的记忆条目（已搜索：${where}）。若这是新学到且换项目也成立的事实，用 memory_write 记下来。`
            : '记忆库目前是空的。'
        }
      }
      return { text: chunks.join('\n\n') }
    }
  })), 'dsh-memory: memory_search')

  ctx.effect(() => defineRegister(ctx, defineTool({
    name: 'memory_edit',
    description:
      '**定点编辑一条已有记忆**（不整篇重写、不换 name）：① 改正文里的一句话——`replace: { old, new }`，' +
      '默认要求 old 在正文里**唯一匹配**（出现多次会被拒绝，除非带 `all: true`）；② 在末尾追加一段——`append`；' +
      '③ 改元数据——`description` / `brief` / `type`（落 frontmatter）、`title` / `section`（落索引）。' +
      '**改之前先用 memory_read 读出原文**，把 old 片段抄准（空白、换行、标点都算）。' +
      '`preview: true` 只看改动不落盘。要大改 / 换 name / 新建条目，仍用 memory_write。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '要编辑的条目 name（索引里的路径，去掉 .md；也接受叶子名）' },
        scope: { ...SCOPE_PARAM },
        replace: {
          type: 'object',
          additionalProperties: false,
          required: ['old', 'new'],
          description: '正文查找替换：old 必须是**唯一匹配**的片段（否则报错并告诉你出现了几次）',
          properties: {
            old: { type: 'string', description: '要替换的原文片段（照抄，含空白与标点）' },
            new: { type: 'string', description: '替换成什么；空字符串 = 删掉这段' },
            all: { type: 'boolean', description: '片段出现多次时是否全部替换（默认 false：多处匹配直接报错）' }
          }
        },
        append: { type: 'string', description: '在正文末尾追加一段（自动空一行；适合"又学到一点"的补充，不必重写整篇）' },
        description: { type: 'string', description: '改 frontmatter 的一句话摘要（同时更新索引那一行）' },
        brief: { type: 'string', description: '改注入块用的压缩摘要（≤12 个汉字；省略则不动）' },
        type: { type: 'string', enum: ENTRY_TYPES, description: '改条目类型' },
        title: { type: 'string', description: '改索引里显示的标题（不写 frontmatter）' },
        section: { type: 'string', description: '把条目挪到另一个索引分组（不传则不动）' },
        preview: { type: 'boolean', description: '只返回改动前后的内容，不落盘、不提交（默认 false）' }
      }
    },
    execute(args, exec) {
      const cwd = cwdOf(exec)
      const wanted = args.scope || 'auto'
      return attempt('memory_edit', () => {
        const scope = resolveScope(store, wanted, args.name, cwd)
        const res = store.edit(scope, {
          name: args.name,
          replace: args.replace,
          append: args.append,
          description: args.description,
          brief: args.brief,
          type: args.type,
          title: args.title,
          section: args.section,
          preview: args.preview === true
        }, scopeKeyOf(store, scope, cwd))
        if (!res.ok) return { text: `memory_edit 未生效：${res.message}` }
        const where = scopeLabel(res.scope, res.key)
        const head = res.preview
          ? `预览（未落盘）${where}：\`${res.target}\` —— 将改动：${res.changes.join('、')}`
          : `已编辑${where}：\`${res.target}\`（${res.changes.join('、')}）`
        const diff = renderEditDiff(res.before, res.after)
        if (res.preview) return { text: [head, '', diff].filter(Boolean).join('\n') }
        sync(cwd)
        return {
          text: [
            head,
            '',
            diff,
            '',
            res.indexChanged ? `索引已同步（分组「${res.section}」）。` : '',
            autoSync ? `全局指令 \`${store.agentsPath}\` 的记忆索引区块已同步，下个会话自动可见。` : '',
            res.commit && res.commit.committed ? '记忆库已本地提交（未推送）。'
              : res.commit && res.commit.reason === 'not-a-repo' ? '（记忆库不是 git 仓库，未提交）'
                : res.commit && res.commit.reason === 'disabled' ? '' : ''
          ].filter(Boolean).join('\n')
        }
      })
    }
  })), 'dsh-memory: memory_edit')

  ctx.effect(() => defineRegister(ctx, defineTool({
    name: 'memory_read',
    description:
      '按名字精确读取一条记忆的完整正文（名字就是索引里那条的路径，去掉 .md）。scope 默认 auto：先找当前工作区，再找全局。' +
      '**更新一条已有记忆前先用它读出原文**，把新信息并进正文再带 overwrite: true 写回去。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '条目 slug，如 tools/dsh-desktop-app' },
        scope: { ...SCOPE_PARAM }
      }
    },
    execute(args, exec) {
      const cwd = cwdOf(exec)
      const wanted = args.scope || 'auto'
      return attempt('memory_read', () => {
        const scope = resolveScope(store, wanted, args.name, cwd)
        const res = store.read(scope, args.name, scopeKeyOf(store, scope, cwd))
        if (!res.found) {
          return {
            text: `没找到记忆条目 \`${args.name}\`（${scope === 'global' ? '全局' : scope === 'agent' ? 'Agent 专属' : '工作区'}）。可以用 memory_search 按关键词找，或 memory_search 不带 query 列索引。`
          }
        }
        return {
          text: `# ${res.meta.name || res.name}\n\n- 作用域：${res.scope}\n- 路径：\`${res.target}\`\n- 类型：${res.meta.type || 'reference'}\n- 更新时间：${res.meta.updatedAt || '未知'}\n\n---\n\n${res.body}`
        }
      })
    }
  })), 'dsh-memory: memory_read')

  ctx.effect(() => defineRegister(ctx, defineTool({
    name: 'memory_forget',
    description:
      '删除一条已经过时或写错的记忆（同时从索引里摘掉）。仅在内容确已被推翻、或用户明确要求删除时使用；只是需要更新就用 memory_write + overwrite: true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '要删除的条目 slug' },
        scope: { ...SCOPE_PARAM }
      }
    },
    execute(args, exec) {
      const cwd = cwdOf(exec)
      const wanted = args.scope || 'auto'
      return attempt('memory_forget', () => {
        const scope = resolveScope(store, wanted, args.name, cwd)
        const res = store.forget(scope, args.name, scopeKeyOf(store, scope, cwd))
        if (!res.removed && !res.deindexed) {
          return { text: `没有找到要删除的记忆条目 \`${args.name}\`。` }
        }
        sync(cwd)
        const pruned = (res.pruned || []).length ? `，并剪掉了变空的分组「${res.pruned.join('、')}」` : ''
        return {
          text: `已删除${scope === 'global' ? '全局' : scope === 'agent' ? 'Agent 专属' : '工作区'}记忆 \`${res.target}\`${res.deindexed ? '（并已从索引移除）' : ''}${pruned}。` +
          (res.commit && res.commit.committed ? '\n记忆库已本地提交（未推送）。' : '')
        }
      })
    }
  })), 'dsh-memory: memory_forget')

  // 设置页接口：webServer 是可选服务，用 ctx.inject 而不是写进 inject 数组，
  // 这样没有 Web 宿主的 profile 里插件照常提供记忆工具。
  if (cfg.settingsPage !== false) {
    ctx.inject(['webServer'], (httpCtx) => {
      try {
        applyHttp(httpCtx, store, cfg)
      } catch (err) {
        httpCtx.logger.warn('dsh-memory: 设置页接口注册失败（记忆工具不受影响）: %o', err)
      }
    })
  }

  // 启动时先同步一次，让 AGENTS.md 里的记忆索引立即生效
  if (autoSync && cfg.syncOnStartup !== false) sync(null)

  clearLoadError()
  ctx.logger.info(
    'dsh-memory: 记忆库 %s，全局指令 %s，Agent 分区 %s，工具 memory_write/memory_search/memory_read/memory_edit/memory_forget 已注册',
    store.home,
    store.agentsPath,
    store.agentId || '（未配置）'
  )
}

function defineRegister(ctx, definition) {
  return ctx.tools.register(definition)
}

// ---------------------------------------------------------------- 设置页 HTTP 接口
//
// 设置页是浏览器里的客户端插件，与 sysmon 用同一套做法：宿主注册只读/只写
// `/memory-api/*` 路由，客户端 fetch。所有写入都被限制在记忆根目录内
// （条目名经 slugify，拒绝 ".."），作用域根目录固定。

function sendJson(res, code, payload) {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    let tooBig = false
    req.on('data', (chunk) => {
      if (tooBig) return
      body += chunk
      if (body.length > 2 * 1024 * 1024) {
        tooBig = true
        reject(new Error('请求体过大（>2MB）'))
      }
    })
    req.on('end', () => {
      if (tooBig) return
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch (_) {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function applyHttp(ctx, store, cfg) {
  const route = (path, handler) => ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path, handler }),
    `dsh-memory: ${path}`
  )
  const guard = (handler) => async (req, res) => {
    try {
      const result = await handler(req, res)
      if (result !== undefined) sendJson(res, 200, { ok: true, ...result })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String((err && err.message) || err) })
    }
  }
  /** 作用域寻址：scope=project/agent 时必须带 key（项目键或 Agent 分区 id）。 */
  const target = (query) => {
    const raw = query.get('scope')
    const scope = raw === 'project' ? 'project' : raw === 'agent' ? 'agent' : 'global'
    const key = query.get('key') || null
    if (scope === 'project' && !key) throw new Error('scope=project 需要 key 参数')
    if (scope === 'agent' && !key) throw new Error('scope=agent 需要 key 参数（Agent 分区 id）')
    if (scope === 'project' && key !== null && !PROJECT_KEY_RE.test(key)) throw new Error('key 参数不是合法的项目键')
    if (scope === 'agent' && key !== null && !AGENT_KEY_RE.test(key)) throw new Error('key 参数不是合法的 Agent 分区 id')
    return { scope, key }
  }

  /**
   * status 的工作区寻址：`?key=<项目键>` 或 `?cwd=<绝对路径>`（据此推出项目键）。
   * 两者都只用来定位 `home/projects/<键>/MEMORY.md`，不会读写记忆根之外的任何位置；
   * 仍然显式校验，避免把任意路径当探测入口。
   */
  const statusTarget = (query) => {
    const key = query.get('key')
    const cwd = query.get('cwd')
    if (key !== null && key !== '') {
      if (!PROJECT_KEY_RE.test(key)) throw new Error('key 参数不是合法的项目键')
      return { value: key, kind: 'key' }
    }
    if (cwd !== null && cwd !== '') {
      if (cwd.length > 1024 || cwd.includes('\0') || !path.isAbsolute(cwd)) {
        throw new Error('cwd 参数必须是长度合理的绝对路径')
      }
      return { value: cwd, kind: 'cwd' }
    }
    return { value: null, kind: null }
  }

  route('/memory-api/status', guard(async (req) => {
    const url = new URL(req.url, 'http://localhost')
    const t = statusTarget(url.searchParams)
    const s = store.status(t.value)
    return {
      ...s,
      project: s.project ? { ...s.project, source: t.kind ? `通过 ${t.kind} 定位` : null } : null
    }
  }))

  // 体检：设置页顶部的健康度卡片。相似度扫描是 O(N²) 的纯计算，按 INDEX.md 的
  // mtime + 60 秒双重条件缓存——写入会改 mtime，所以刚写完立刻刷新也能看到新结果。
  let healthCache = { at: 0, mtime: 0, data: null }
  route('/memory-api/health', guard(async () => {
    let mtime = 0
    try { mtime = fs.statSync(path.join(store.home, storeLib.INDEX_FILE)).mtimeMs } catch (_) { /* 空库 */ }
    const now = Date.now()
    if (healthCache.data && healthCache.mtime === mtime && now - healthCache.at < 60 * 1000) {
      return healthCache.data
    }
    const report = healthLib.analyze({
      home: store.home,
      agentsPath: store.agentsPath,
      maxBlockBytes: store.maxBlockBytes
    })
    const data = { report, verdict: healthLib.verdict(report) }
    healthCache = { at: now, mtime, data }
    return data
  }))

  route('/memory-api/projects', guard(async () => ({ projects: store.listProjects() })))

  route('/memory-api/agents', guard(async () => ({ agents: store.listAgents() })))

  route('/memory-api/list', guard(async (req) => {
    const url = new URL(req.url, 'http://localhost')
    const { scope, key } = target(url.searchParams)
    const idx = store.listIndex(scope, key)
    return {
      scope: idx.scope,
      key: idx.key ?? null,
      indexFile: idx.indexFile,
      exists: idx.exists,
      sections: idx.sections,
      entries: idx.entries
    }
  }))

  route('/memory-api/entry', guard(async (req) => {
    const url = new URL(req.url, 'http://localhost')
    const { scope, key } = target(url.searchParams)
    const name = url.searchParams.get('name')
    if (!name) throw new Error('缺少 name 参数')
    const res = store.read(scope, name, key)
    if (!res.found) return { found: false, name, target: res.target }
    return {
      found: true,
      scope: res.scope,
      name: res.name,
      target: res.target,
      meta: res.meta,
      body: res.body
    }
  }))

  /** 写入类路由的作用域键校验（cwd 只由工具侧按会话 cwd 传入，不走 HTTP）。 */
  const scopeKeyOfBody = (body, scope) => {
    const key = body.key
    if (scope === 'project') {
      if (!key) throw new Error('scope=project 需要 key')
      if (!PROJECT_KEY_RE.test(String(key))) throw new Error('key 参数不是合法的项目键')
      return String(key)
    }
    if (scope === 'agent') {
      if (!key) throw new Error('scope=agent 需要 key（Agent 分区 id）')
      if (!AGENT_KEY_RE.test(String(key))) throw new Error('key 参数不是合法的 Agent 分区 id')
      return String(key)
    }
    return null
  }

  route('/memory-api/save', guard(async (req) => {
    const body = await readJsonBody(req)
    const scope = body.scope === 'project' ? 'project' : body.scope === 'agent' ? 'agent' : 'global'
    const key = scopeKeyOfBody(body, scope)
    const res = store.write(scope, {
      name: body.name,
      title: body.title,
      description: body.description,
      type: body.type,
      section: body.section,
      body: body.body,
      overwrite: body.overwrite === true,
      sessionId: body.sessionId || null
    }, key)
    if (!res.ok) throw new Error(res.message || `写入被拒绝（${res.reason}）`)
    store.syncAgents(null)
    return { scope: res.scope, key: res.key ?? null, target: res.target, updated: res.updated, indexFile: res.indexFile }
  }))

  route('/memory-api/delete', guard(async (req) => {
    const body = await readJsonBody(req)
    const scope = body.scope === 'project' ? 'project' : body.scope === 'agent' ? 'agent' : 'global'
    const key = scopeKeyOfBody(body, scope)
    if (!body.name) throw new Error('缺少 name')
    const res = store.forget(scope, body.name, key)
    if (!res.removed && !res.deindexed) throw new Error(`没有找到条目 ${body.name}`)
    store.syncAgents(null)
    return { scope: res.scope, target: res.target, removed: res.removed, deindexed: res.deindexed, pruned: res.pruned || [] }
  }))

  route('/memory-api/sync', guard(async (req) => {
    const res = store.syncAgents(null)
    const cwd = new URL(req.url, 'http://localhost').searchParams.get('cwd')
    const ws = cwd ? store.syncWorkspaceAgents(cwd) : null
    return { agentsPath: res.path, changed: res.changed, bytes: res.bytes, workspace: ws }
  }))

  ctx.logger.info('dsh-memory: 设置页接口已注册（/memory-api/*）')
}

module.exports = {
  name: 'dsh-memory',
  inject: ['tools'],
  apply(ctx, config) {
    globalThis.__dshMemoryConfig = config
    try {
      return applyInner(ctx, config)
    } catch (err) {
      reportLoadError(err)
      throw err
    }
  },
  applyInner
}
// remount #39 (roll forward to fbb33f1)
