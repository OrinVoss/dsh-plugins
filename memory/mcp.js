'use strict'

// dsh-memory — MCP stdio server（给 DSH 之外的 Agent 用：Claude Code / Codex / opencode …）
//
// 零依赖：不 import 任何 @modelcontextprotocol/* 包，直接讲 MCP 的 stdio 传输
// （换行分隔的 JSON-RPC 2.0），存储逻辑全部复用 ./lib/store.js —— 与 DSH 插件
// 写的是同一个记忆库（默认 ~/.dsh/memory），两边的写入都走同一套索引维护与
// 自动 git 提交。
//
// 用法（在各 Agent 的 MCP 配置里）：
//   node C:\Users\17040\.dsh\plugins\memory\mcp.js --agent claude-code
//
// 参数：
//   --agent <id>   本 Agent 的专属分区 id（agents/<id>/）。不传则 agent 作用域不可用，
//                  只能读写全局 / 项目板块。
//   --home <dir>   记忆库根目录（默认 $DSH_HOME/memory 或 ~/.dsh/memory）。
//   --cwd <dir>    项目作用域按哪个工作目录归档（默认取进程 cwd——多数 Agent
//                  会用项目目录拉起 MCP server，正好对上）。
//
// 协议面：initialize / ping / tools/list / tools/call，其余方法回 -32601。
// 支持的新旧协议版本：回声客户端的 protocolVersion（2024-11-05 起都兼容这个工具集）。

const path = require('node:path')

const storeLib = require('./lib/store')
const { createStore, ENTRY_TYPES, DEFAULT_SECTION } = storeLib

const SERVER_NAME = 'dsh-memory'
const SERVER_VERSION = '0.5.1'
const FALLBACK_PROTOCOL = '2024-11-05'

// ---------------------------------------------------------------- 参数解析

function parseArgs(argv) {
  const out = { agent: null, home: null, cwd: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--agent') out.agent = argv[++i] || null
    else if (a === '--home') out.home = argv[++i] || null
    else if (a === '--cwd') out.cwd = argv[++i] || null
    else if (a === '--help' || a === '-h') {
      process.stdout.write(
        '用法：node mcp.js --agent <id> [--home <dir>] [--cwd <dir>]\n' +
        '  --agent  本 Agent 的专属分区 id（如 claude-code、codex）；不传则只能用全局/项目板块\n' +
        '  --home   记忆库根目录（默认 ~/.dsh/memory）\n' +
        '  --cwd    项目作用域的归档目录（默认进程 cwd）\n'
      )
      process.exit(0)
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const agentId = args.agent ? storeLib.agentKey(args.agent) : null
const projectCwd = args.cwd ? path.resolve(args.cwd) : process.cwd()

const store = createStore({
  home: args.home || undefined,
  agentId: agentId || undefined,
  // MCP 场景没有 AGENTS.md 注入：instructions 与 memory_index 工具代替它
  agentsPath: path.join(storeLib.resolveDshHome(), 'AGENTS.md')
})

/** 各作用域的寻址键：project 用启动 cwd，agent 用 --agent 的分区 id。 */
function scopeKeyOf(scope) {
  return scope === 'agent' ? agentId : projectCwd
}

function scopeLabel(scope, key) {
  if (scope === 'global') return '全局记忆'
  if (scope === 'agent') return `Agent 专属记忆（${key}）`
  return `工作区记忆（${key}）`
}

/** auto：先项目，再本 Agent 专属分区，最后全局。 */
function resolveScope(wanted, name) {
  if (wanted && wanted !== 'auto') return wanted
  try {
    const hit = store.read('project', name, projectCwd)
    if (hit.found) return 'project'
  } catch (_) { /* 项目作用域不可用 */ }
  if (agentId) {
    try {
      const hit = store.read('agent', name, agentId)
      if (hit.found) return 'agent'
    } catch (_) { /* 分区不可用就当没有 */ }
  }
  return 'global'
}

function agentScopeError(toolName) {
  return `${toolName} 未执行：本 MCP 实例启动时没带 --agent 参数，没有 Agent 专属分区。` +
    '请在该 Agent 的 MCP 配置里补上 --agent <id>（如 claude-code），或改用 scope: "global" / "project"。'
}

/**
 * 把「工作区记忆区块」同步进项目目录的 AGENTS.local.md。
 *
 * 为什么必须做：DSH 是靠读 <项目>/AGENTS.local.md 的托管区块来注入项目记忆的。
 * MCP 侧写了 project 条目却不同步这个文件，DSH 打开同一个项目时就看不到这些记忆
 * （2026-12-06 用户实测踩到）。全局 AGENTS.md 不在此同步——那是 DSH 的视图，
 * 由插件自己维护（插件每次启动 syncOnStartup 都会重渲染，自愈）。
 *
 * store.syncWorkspaceAgents 本身是幂等空操作（没有项目条目且没有托管区块时什么都不做），
 * 失败只记 stderr，绝不影响工具回执。
 */
function syncProjectBlock() {
  try {
    const res = store.syncWorkspaceAgents(projectCwd)
    if (res && res.changed) {
      process.stderr.write(`[dsh-memory-mcp] 已同步工作区记忆区块 → ${res.path}\n`)
      return res
    }
  } catch (err) {
    process.stderr.write(`[dsh-memory-mcp] 同步 AGENTS.local.md 失败：${String((err && err.message) || err)}\n`)
  }
  return null
}

// ---------------------------------------------------------------- 工具实现
//
// 与 host.js 的工具一一对应，但描述里去掉了 DSH 特有概念（AGENTS.md 注入、
// 会话 cwd），换成 MCP 场景的说法：项目作用域按 MCP server 的启动目录归档，
// 「会话开始先看索引」由 memory_index 工具承担。

const SCOPE_ENUM = ['global', 'project', 'agent', 'auto']
const SCOPE_DESC =
  'global = 跨工作区、跨 Agent 通用的长期记忆；project = 只对当前项目（本 MCP 的启动目录）成立；' +
  'agent = 只对本 Agent 成立（落 agents/<id>/ 专属分区）；auto = 先项目、再 Agent 专属、后全局（search/read/forget 默认）'

const TOOLS = [
  {
    name: 'memory_write',
    description:
      '**写之前先查重**：先用 `memory_search`（不带 query 直接列出索引，最快扫同主题）或 `memory_read` 看有没有已经写过同一件事的条目。' +
      '**有就更新它**——用同一个 name 带 `overwrite: true` 重写，不要为同一事实换 slug 新建近似条目；' +
      '重复条目会撑大索引、让检索命中被分散。确认是新事实才新建；新建时若撞上相近条目的标题/摘要会被拦下' +
      '（确实不同才带 `allowSimilar: true`）。' +
      'scope=global 用于「换任何工作区、换任何 Agent 都成立」的事实（机器环境、网络代理、工具链路径、用户偏好、踩过的坑）；' +
      'scope=project 用于只对当前项目成立的决策与坑；' +
      'scope=agent 用于只对本 Agent 成立的架构/配置/运维记忆（落 agents/<id>/ 专属分区，别的 Agent 看不到）。' +
      'name 是稳定的英文/拼音小写 slug，可用 "/" 分子目录（如 preferences/git-local-commit-only）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scope', 'name', 'description', 'body'],
      properties: {
        scope: { type: 'string', enum: ['global', 'project', 'agent'], description: 'global | project | agent' },
        name: { type: 'string', description: '稳定 slug，kebab-case；可含 "/" 分目录，如 tools/my-tool' },
        title: { type: 'string', description: '索引里显示的中文标题；省略则用 name 末段' },
        description: { type: 'string', description: '一句话摘要（≤80 字），会出现在索引条目里；这句话决定以后能不能被检索到' },
        brief: { type: 'string', description: '索引用的压缩摘要（≤12 个汉字，只留一个检索锚点）。省略则沿用已有的 brief。' },
        type: { type: 'string', enum: ENTRY_TYPES, description: `条目类型：${ENTRY_TYPES.join(' | ')}（默认 reference）` },
        section: { type: 'string', description: `索引里的分组标题（如「本机与网络」「工具配置」）；省略则用 name 的首段目录或「${DEFAULT_SECTION}」` },
        body: { type: 'string', description: '正文 Markdown。建议写成「事实 → **Why:** 为什么 → **How to apply:** 怎么用」，并可用 [[other-memory-name]] 互链' },
        overwrite: { type: 'boolean', description: '条目已存在时是否整条替换（默认 false，会拒绝并提示）' },
        allowSimilar: { type: 'boolean', description: '仅当确认这是**新事实**、与已有相近条目不是同一件事时传 true（默认 false：撞上相近条目会被拦下）' }
      }
    },
    execute(a) {
      const scope = a.scope === 'project' ? 'project' : a.scope === 'agent' ? 'agent' : 'global'
      if (scope === 'agent' && !agentId) return { text: agentScopeError('memory_write') }
      const res = store.write(scope, {
        name: a.name,
        title: a.title,
        description: a.description,
        brief: a.brief,
        type: a.type,
        section: a.section,
        body: a.body,
        overwrite: a.overwrite === true,
        allowSimilar: a.allowSimilar === true,
        sessionId: `mcp-${agentId || 'anonymous'}`
      }, scopeKeyOf(scope))
      if (!res.ok) return { text: `memory_write 未写入：${res.message}` }
      const ws = scope === 'project' ? syncProjectBlock() : null
      return {
        text: [
          `${res.updated ? '已更新' : '已写入'}${scopeLabel(res.scope, res.key)}：\`${res.target}\``,
          `索引：\`${res.indexFile}\`（分组「${res.section}」）`,
          ws && ws.changed ? `工作区指令 \`${ws.path}\` 的记忆区块已同步，DSH 打开本项目会自动注入。` : '',
          res.commit && res.commit.committed ? '记忆库已本地提交（未推送）。'
            : res.commit && res.commit.reason === 'not-a-repo' ? '（记忆库不是 git 仓库，未提交）' : ''
        ].filter(Boolean).join('\n')
      }
    }
  },
  {
    name: 'memory_search',
    description:
      '按关键词检索长期记忆，直接返回命中的条目正文。任务涉及本机环境、网络代理、工具链、用户偏好、交付物制作技巧，或要新建管线/踩到似曾相识的坑时，先用它。' +
      'query 省略则返回索引（只有标题+摘要）。' +
      '**写记忆前也先跑它查重**：不带 query 列一遍索引，看到同主题条目就直接用 memory_read 读出来、' +
      '再用 memory_write 带 overwrite 更新，而不是新建一条。scope 默认 auto（项目 + Agent 专属 + 全局）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '关键词；支持中文子串。省略则只列索引' },
        scope: { type: 'string', enum: SCOPE_ENUM, description: SCOPE_DESC },
        limit: { type: 'integer', description: '最多返回几条正文（默认 5，上限 12）' }
      }
    },
    execute(a) {
      const wanted = a.scope || 'auto'
      const scopes = wanted === 'auto'
        ? ['project', 'agent', 'global'].filter((s) => s !== 'agent' || agentId)
        : [wanted]
      if (wanted === 'agent' && !agentId) return { text: agentScopeError('memory_search') }
      const limit = Math.min(Math.max(1, Number(a.limit) || 5), 12)
      const chunks = []
      const searched = []
      const perHitBudget = 6000
      let budget = 24000
      for (const scope of scopes) {
        let res
        try {
          res = store.search(scope, a.query, scopeKeyOf(scope), limit)
        } catch (err) {
          if ((scope === 'project' || scope === 'agent') && wanted === 'auto') continue
          return { text: `memory_search 失败：${String((err && err.message) || err)}` }
        }
        searched.push(scope === 'global' ? '全局记忆' : scope === 'agent' ? 'Agent 专属记忆' : '当前项目记忆')
        if (res.results.length === 0) continue
        const label = scope === 'global' ? '全局记忆' : scope === 'agent' ? `Agent 专属记忆（${agentId}）` : '项目记忆'
        const lines = [`## ${label}（命中 ${res.total} 条，显示 ${res.results.length} 条）`]
        res.results.forEach((hit, index) => {
          const head = `### ${hit.title}\n\`${hit.target}\`${hit.summary ? ` — ${hit.summary}` : ''}`
          const body = String(hit.body || '')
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
          text: a.query
            ? `没有命中「${a.query}」的记忆条目（已搜索：${where}）。若这是新学到且换项目也成立的事实，用 memory_write 记下来。`
            : '记忆库目前是空的。'
        }
      }
      return { text: chunks.join('\n\n') }
    }
  },
  {
    name: 'memory_read',
    description:
      '按名字精确读取一条记忆的完整正文（名字就是索引里那条的路径，去掉 .md）。scope 默认 auto：先找当前项目，再找本 Agent 专属分区，最后全局。' +
      '**更新一条已有记忆前先用它读出原文**，把新信息并进正文再带 overwrite: true 写回去。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '条目 slug，如 tools/my-tool' },
        scope: { type: 'string', enum: SCOPE_ENUM, description: SCOPE_DESC }
      }
    },
    execute(a) {
      const wanted = a.scope || 'auto'
      if (wanted === 'agent' && !agentId) return { text: agentScopeError('memory_read') }
      const scope = resolveScope(wanted, a.name)
      const res = store.read(scope, a.name, scopeKeyOf(scope))
      if (!res.found) {
        return {
          text: `没找到记忆条目 \`${a.name}\`（${scope === 'global' ? '全局' : scope === 'agent' ? 'Agent 专属' : '项目'}）。可以用 memory_search 按关键词找，或 memory_search 不带 query 列索引。`
        }
      }
      return {
        text: `# ${res.meta.name || res.name}\n\n- 作用域：${res.scope}\n- 路径：\`${res.target}\`\n- 类型：${res.meta.type || 'reference'}\n- 更新时间：${res.meta.updatedAt || '未知'}\n\n---\n\n${res.body}`
      }
    }
  },
  {
    name: 'memory_edit',
    description:
      '**定点编辑一条已有记忆**（不整篇重写、不换 name）：① 改正文里的一句话——`replace: { old, new }`，' +
      '默认要求 old 在正文里**唯一匹配**（出现多次会被拒绝，除非带 `all: true`）；② 在末尾追加一段——`append`；' +
      '③ 改元数据——`description` / `brief` / `type`（落 frontmatter）、`title` / `section`（落索引）。' +
      '**改之前先用 memory_read 读出原文**，把 old 片段抄准（空白、换行、标点都算）。' +
      '`preview: true` 只看改动不落盘。要大改 / 换 name / 新建条目，仍用 memory_write。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '要编辑的条目 name（索引里的路径，去掉 .md；也接受叶子名）' },
        scope: { type: 'string', enum: SCOPE_ENUM, description: SCOPE_DESC },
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
        brief: { type: 'string', description: '改索引用的压缩摘要（≤12 个汉字；省略则不动）' },
        type: { type: 'string', enum: ENTRY_TYPES, description: '改条目类型' },
        title: { type: 'string', description: '改索引里显示的标题（不写 frontmatter）' },
        section: { type: 'string', description: '把条目挪到另一个索引分组（不传则不动）' },
        preview: { type: 'boolean', description: '只返回改动前后的内容，不落盘、不提交（默认 false）' }
      }
    },
    execute(a) {
      const wanted = a.scope || 'auto'
      if (wanted === 'agent' && !agentId) return { text: agentScopeError('memory_edit') }
      const scope = resolveScope(wanted, a.name)
      const res = store.edit(scope, {
        name: a.name,
        replace: a.replace,
        append: a.append,
        description: a.description,
        brief: a.brief,
        type: a.type,
        title: a.title,
        section: a.section,
        preview: a.preview === true
      }, scopeKeyOf(scope))
      if (!res.ok) return { text: `memory_edit 未生效：${res.message}` }
      if (scope === 'project' && !res.preview) syncProjectBlock()
      const head = res.preview
        ? `预览（未落盘）${scopeLabel(res.scope, res.key)}：\`${res.target}\` —— 将改动：${res.changes.join('、')}`
        : `已编辑${scopeLabel(res.scope, res.key)}：\`${res.target}\`（${res.changes.join('、')}）`
      return {
        text: [
          head,
          '',
          res.indexChanged ? `索引已同步（分组「${res.section}」）。` : '',
          res.commit && res.commit.committed ? '记忆库已本地提交（未推送）。' : ''
        ].filter(Boolean).join('\n')
      }
    }
  },
  {
    name: 'memory_forget',
    description:
      '删除一条已经过时或写错的记忆（同时从索引里摘掉）。仅在内容确已被推翻、或用户明确要求删除时使用；只是需要更新就用 memory_write + overwrite: true。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: '要删除的条目 slug' },
        scope: { type: 'string', enum: SCOPE_ENUM, description: SCOPE_DESC }
      }
    },
    execute(a) {
      const wanted = a.scope || 'auto'
      if (wanted === 'agent' && !agentId) return { text: agentScopeError('memory_forget') }
      const scope = resolveScope(wanted, a.name)
      const res = store.forget(scope, a.name, scopeKeyOf(scope))
      if (!res.removed && !res.deindexed) {
        return { text: `没有找到要删除的记忆条目 \`${a.name}\`。` }
      }
      if (scope === 'project') syncProjectBlock()
      const pruned = (res.pruned || []).length ? `，并剪掉了变空的分组「${res.pruned.join('、')}」` : ''
      return {
        text: `已删除${scope === 'global' ? '全局' : scope === 'agent' ? 'Agent 专属' : '项目'}记忆 \`${res.target}\`${res.deindexed ? '（并已从索引移除）' : ''}${pruned}。` +
        (res.commit && res.commit.committed ? '\n记忆库已本地提交（未推送）。' : '')
      }
    }
  },
  {
    name: 'memory_index',
    description:
      '**会话开始时先调它**：返回记忆库的使用规则 + 全局索引 + 本 Agent 专属分区索引（+ 当前项目索引），' +
      '相当于 DSH 里自动注入 AGENTS.md 的那份内容。之后按需用 memory_search / memory_read 取细节，不要整库通读。',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    execute() {
      const lines = []
      lines.push('## 长期记忆库使用规则')
      lines.push('')
      lines.push(`- 记忆根目录：\`${store.home}\`（纯 Markdown，可直接 read；但优先用 memory_* 工具，它们维护索引与 git 提交）`)
      lines.push('- 记忆分三个板块：**全局**（换任何工作区、换任何 Agent 都成立）、**项目**（只对当前项目目录成立）、')
      lines.push(`  **Agent 专属**（只对本 Agent 成立${agentId ? `，你的分区是 \`agents/${agentId}/\`` : '；本实例未配 --agent，不可用'}）。`)
      lines.push('- 写入前先 `memory_search` 查重（不带 query 只列索引）；**已有同一件事的条目就更新它**')
      lines.push('  （`memory_write` 带 `overwrite: true`、保留原 name），不要为同一事实新建近似条目。')
      lines.push('- 标题 ≤15 字、brief ≤6 个汉字（只留检索锚点）；长解释放 description 与正文。')
      lines.push('')
      const sections = [['global', '全局记忆索引', null]]
      if (agentId) sections.push(['agent', `Agent 专属记忆（${agentId}）`, agentId])
      sections.push(['project', '当前项目记忆索引', projectCwd])
      for (const [scope, label, key] of sections) {
        let idx
        try {
          idx = store.listIndex(scope, key)
        } catch (_) {
          continue
        }
        lines.push(`### ${label}`)
        lines.push('')
        if (!idx.entries.length) {
          lines.push('（空）')
        } else {
          let lastSec = null
          for (const e of idx.entries) {
            const sec = e.section || DEFAULT_SECTION
            if (sec !== lastSec) {
              lines.push(`#### ${sec}`)
              lastSec = sec
            }
            lines.push(`- [${e.title}](${e.target})${e.summary ? ` — ${e.summary}` : ''}`)
          }
        }
        lines.push('')
      }
      return { text: lines.join('\n') }
    }
  }
]

// ---------------------------------------------------------------- JSON-RPC stdio

const INSTRUCTIONS =
  '这是跨 Agent 共享的长期记忆库（Markdown 存储）。会话开始时先调 memory_index 拿使用规则与索引；' +
  '涉及本机环境、网络、工具链、用户偏好、历史坑时先 memory_search；' +
  '学到「换项目也成立」的新事实用 memory_write（先查重，同主题更新旧条目而不是新建）。' +
  '记忆分全局 / 项目 / 本 Agent 专属三个板块，按适用范围选 scope。'

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function toolResult(text, isError) {
  return { content: [{ type: 'text', text }], isError: isError === true }
}

function handle(msg) {
  const { id, method, params } = msg
  const isNotification = id === undefined || id === null

  if (method === 'initialize') {
    const clientVersion = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : FALLBACK_PROTOCOL
    sendResult(id, {
      protocolVersion: clientVersion,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: INSTRUCTIONS
    })
    return
  }
  if (method === 'ping') {
    if (!isNotification) sendResult(id, {})
    return
  }
  if (method === 'tools/list') {
    sendResult(id, {
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
    })
    return
  }
  if (method === 'tools/call') {
    const name = params && params.name
    const tool = TOOLS.find((t) => t.name === name)
    if (!tool) {
      sendResult(id, toolResult(`未知工具：${name}（可用：${TOOLS.map((t) => t.name).join(' / ')}）`, true))
      return
    }
    try {
      const out = tool.execute((params && params.arguments) || {})
      sendResult(id, toolResult(out.text))
    } catch (err) {
      sendResult(id, toolResult(`${name} 失败：${String((err && err.message) || err)}`, true))
    }
    return
  }
  // 通知（notifications/*）不需要回应；其余未知方法按 JSON-RPC 回 Method not found
  if (!isNotification) sendError(id, -32601, `Method not found: ${method}`)
}

let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let nl
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch (_) {
      sendError(null, -32700, 'Parse error: 不是合法 JSON')
      continue
    }
    try {
      handle(msg)
    } catch (err) {
      if (msg && msg.id !== undefined && msg.id !== null) {
        sendError(msg.id, -32603, `Internal error: ${String((err && err.message) || err)}`)
      }
    }
  }
})
process.stdin.on('end', () => process.exit(0))

// 启动时先同步一次工作区记忆区块：服务不在的期间库可能被别的入口写过，
// 这里补齐 AGENTS.local.md（幂等，没有项目条目时是空操作）
syncProjectBlock()

// 启动日志走 stderr（stdout 是协议通道，一个字都不能多写）
process.stderr.write(
  `[dsh-memory-mcp] ${SERVER_NAME} ${SERVER_VERSION} 就绪：库 ${store.home}，` +
  `分区 ${agentId || '（未配置 --agent）'}，项目目录 ${projectCwd}\n`
)
