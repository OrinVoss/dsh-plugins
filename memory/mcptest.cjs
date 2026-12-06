'use strict'

// dsh-memory MCP server 自检：真起一个 mcp.js 子进程，走换行分隔的 JSON-RPC。
//   node mcptest.cjs
// 全部通过退出码 0；任一失败退出码 1。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')

let passed = 0
const failures = []
async function check(label, fn) {
  try {
    await fn()
    passed++
    process.stdout.write(`  PASS  ${label}\n`)
  } catch (err) {
    failures.push({ label, err })
    process.stdout.write(`  FAIL  ${label}\n        ${String((err && err.message) || err).split('\n').join('\n        ')}\n`)
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-mcptest-'))
const home = path.join(root, 'memory')
const proj = path.join(root, 'some-project')
fs.mkdirSync(proj, { recursive: true })

/** 起一个 MCP server 子进程，返回 { call, notify, close, stderr }。 */
function startServer(extraArgs) {
  const child = spawn(process.execPath, [path.join(__dirname, 'mcp.js'), ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let buffer = ''
  let stderr = ''
  const pending = new Map()
  let nextId = 1
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    }
  })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        reject(new Error(`调用 ${method} 超时`))
      }
    }, 15000)
  })
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }
  const close = () => new Promise((resolve) => {
    child.on('exit', resolve)
    child.stdin.end()
    setTimeout(() => { try { child.kill() } catch (_) { /* 已退出 */ } resolve() }, 3000)
  })
  return { call, notify, close, getStderr: () => stderr }
}

/** 初始化握手，返回 initialize 的 result。 */
async function handshake(server) {
  const res = await server.call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'mcptest', version: '0' }
  })
  server.notify('notifications/initialized')
  return res.result
}

const textOf = (res) => (res.result && res.result.content && res.result.content[0] && res.result.content[0].text) || ''

async function main() {
  console.log(`\n临时目录：${root}\n`)

  // 带 --agent 的实例：全功能
  const srv = startServer(['--agent', 'testagent', '--home', home, '--cwd', proj])

  await check('initialize 握手：回声协议版本 + serverInfo + instructions', async () => {
    const result = await handshake(srv)
    assert.equal(result.protocolVersion, '2024-11-05')
    assert.equal(result.serverInfo.name, 'dsh-memory')
    assert.ok(result.capabilities.tools, '应声明 tools 能力')
    assert.match(result.instructions, /memory_index/, 'instructions 应引导先调 memory_index')
  })

  await check('tools/list 给出 6 个工具且都带 inputSchema', async () => {
    const res = await srv.call('tools/list')
    const names = res.result.tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['memory_edit', 'memory_forget', 'memory_index', 'memory_read', 'memory_search', 'memory_write'])
    for (const t of res.result.tools) {
      assert.equal(t.inputSchema.type, 'object', `${t.name} 缺 inputSchema`)
    }
  })

  await check('ping 有回应；未知方法回 -32601；未知工具 isError', async () => {
    const pong = await srv.call('ping')
    assert.deepEqual(pong.result, {})
    const unknown = await srv.call('resources/list')
    assert.equal(unknown.error.code, -32601)
    const badTool = await srv.call('tools/call', { name: 'memory_nope', arguments: {} })
    assert.equal(badTool.result.isError, true)
  })

  await check('memory_write 全局条目落盘', async () => {
    const res = await srv.call('tools/call', {
      name: 'memory_write',
      arguments: {
        scope: 'global',
        name: 'tools/mcp-smoke',
        title: 'MCP 冒烟条目',
        description: 'MCP 自检写入的全局条目',
        body: '正文：通过 MCP 协议写入。'
      }
    })
    assert.match(textOf(res), /已写入全局记忆/)
    assert.ok(fs.existsSync(path.join(home, 'tools', 'mcp-smoke.md')))
  })

  await check('memory_write scope=agent 落进 agents/testagent/', async () => {
    const res = await srv.call('tools/call', {
      name: 'memory_write',
      arguments: {
        scope: 'agent',
        name: 'config/own-quirk',
        title: '本 Agent 的怪癖',
        description: '只对 testagent 成立的配置记忆',
        body: '正文：这个 Agent 的配置文件在 X。'
      }
    })
    assert.match(textOf(res), /Agent 专属记忆（testagent）/)
    assert.ok(fs.existsSync(path.join(home, 'agents', 'testagent', 'config', 'own-quirk.md')))
    assert.ok(fs.existsSync(path.join(home, 'agents', 'testagent', 'MEMORY.md')))
  })

  await check('memory_write scope=project 按 --cwd 归档', async () => {
    const res = await srv.call('tools/call', {
      name: 'memory_write',
      arguments: {
        scope: 'project',
        name: 'decisions/proj-choice',
        title: '项目决策',
        description: '只对这个项目成立',
        body: '正文：本项目用 pnpm。'
      }
    })
    assert.match(textOf(res), /工作区记忆/)
    const projects = fs.readdirSync(path.join(home, 'projects'))
    assert.equal(projects.length, 1)
  })

  await check('memory_search auto 同时覆盖三个板块', async () => {
    const res = await srv.call('tools/call', { name: 'memory_search', arguments: { query: '正文' } })
    const text = textOf(res)
    assert.match(text, /全局记忆/)
    assert.match(text, /Agent 专属记忆（testagent）/)
    assert.match(text, /项目记忆/)
  })

  await check('memory_read / memory_edit / memory_forget 在 agent 分区走通', async () => {
    const read = await srv.call('tools/call', { name: 'memory_read', arguments: { name: 'config/own-quirk' } })
    assert.match(textOf(read), /作用域：agent/)
    const edit = await srv.call('tools/call', {
      name: 'memory_edit',
      arguments: { name: 'config/own-quirk', replace: { old: '在 X', new: '在 Y' } }
    })
    assert.match(textOf(edit), /已编辑Agent 专属记忆（testagent）/)
    const after = await srv.call('tools/call', { name: 'memory_read', arguments: { name: 'config/own-quirk' } })
    assert.match(textOf(after), /在 Y/)
    const forget = await srv.call('tools/call', { name: 'memory_forget', arguments: { name: 'config/own-quirk', scope: 'agent' } })
    assert.match(textOf(forget), /已删除Agent 专属记忆/)
    assert.ok(!fs.existsSync(path.join(home, 'agents', 'testagent', 'config', 'own-quirk.md')))
  })

  await check('memory_index 返回规则 + 三个板块的索引', async () => {
    const res = await srv.call('tools/call', { name: 'memory_index', arguments: {} })
    const text = textOf(res)
    assert.match(text, /长期记忆库使用规则/)
    assert.match(text, /### 全局记忆索引/)
    assert.match(text, /### Agent 专属记忆（testagent）/)
    assert.match(text, /### 当前项目记忆索引/)
    assert.match(text, /tools\/mcp-smoke\.md/)
    assert.match(text, /decisions\/proj-choice\.md/)
  })

  await check('写前查重闸在 MCP 侧同样生效', async () => {
    const res = await srv.call('tools/call', {
      name: 'memory_write',
      arguments: {
        scope: 'global',
        name: 'tools/mcp-smoke-2',
        title: 'MCP 冒烟条目',
        description: '换个名字写同一件事',
        body: '正文：应该被拦下。'
      }
    })
    assert.match(textOf(res), /已存在相近条目/)
    assert.ok(!fs.existsSync(path.join(home, 'tools', 'mcp-smoke-2.md')))
  })

  await check('项目写入同步生成 AGENTS.local.md（DSH 靠它注入项目记忆）', async () => {
    const wsFile = path.join(proj, 'AGENTS.local.md')
    assert.ok(fs.existsSync(wsFile), '项目写入后应生成 AGENTS.local.md')
    const text = fs.readFileSync(wsFile, 'utf8')
    assert.match(text, /<!-- dsh-memory-project:begin -->/)
    assert.match(text, /decisions\/proj-choice\.md/)
  })

  await check('删掉最后一条项目记忆后 AGENTS.local.md 被摘除', async () => {
    const res = await srv.call('tools/call', { name: 'memory_forget', arguments: { name: 'decisions/proj-choice', scope: 'project' } })
    assert.match(textOf(res), /已删除项目记忆/)
    assert.ok(!fs.existsSync(path.join(proj, 'AGENTS.local.md')), '唯一项目条目删除后托管文件应被摘除')
  })

  await srv.close()

  // 不带 --agent 的实例：agent 作用域要给可读错误，其余照常
  const anon = startServer(['--home', home, '--cwd', proj])
  await check('未配 --agent：initialize 正常，agent 作用域报可读错误', async () => {
    await handshake(anon)
    const res = await anon.call('tools/call', {
      name: 'memory_write',
      arguments: { scope: 'agent', name: 'x/y', description: 'd', body: 'b' }
    })
    assert.match(textOf(res), /没带 --agent/)
    const idx = await anon.call('tools/call', { name: 'memory_index', arguments: {} })
    assert.match(textOf(idx), /未配 --agent，不可用/)
    assert.doesNotMatch(textOf(idx), /### Agent 专属记忆/)
    // 全局与项目板块不受影响
    const search = await anon.call('tools/call', { name: 'memory_search', arguments: { query: 'MCP' } })
    assert.match(textOf(search), /全局记忆/)
  })
  await anon.close()

  // 非法 --agent 直接起不来（参数校验在监听 stdin 之前）
  await check('非法 --agent（路径穿越）拒绝启动', async () => {
    const bad = spawn(process.execPath, [path.join(__dirname, 'mcp.js'), '--agent', '../etc', '--home', home], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let err = ''
    bad.stderr.on('data', (c) => { err += c })
    const code = await new Promise((resolve) => bad.on('exit', resolve))
    assert.notEqual(code, 0)
    assert.match(err, /非法的 Agent 分区 id/)
  })

  // ---------------------------------------------------------------- 结果
  console.log(`\n${passed} 项通过，${failures.length} 项失败。\n`)
  if (failures.length) {
    for (const f of failures) console.error(`FAILED: ${f.label}`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
