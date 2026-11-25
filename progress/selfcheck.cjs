'use strict'

// dsh-progress 自检：不启动 DSH，只校验包结构、工具契约、提示段与客户端注册。
//   node selfcheck.cjs

const fs = require('node:fs')
const path = require('node:path')

const ROOT = __dirname
const checks = []

function check(name, fn) {
  try {
    fn()
    checks.push({ name, ok: true })
  } catch (err) {
    checks.push({ name, ok: false, error: (err && err.message) || String(err) })
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8')
}

function readJson(file) {
  return JSON.parse(read(file))
}

const pkg = readJson('package.json')
const host = require('./host.js')
const tool = host._internal.buildTool(6)

check('package.json 基本字段', () => {
  assert(pkg.name === 'dsh-progress', 'name 必须是 dsh-progress')
  assert(/^\d+\.\d+\.\d+$/.test(pkg.version), 'version 必须是 x.y.z')
  assert(pkg.main === 'host.js', 'main 必须是 host.js')
  assert(pkg.type === 'commonjs', 'type 必须是 commonjs')
  assert(readJson('locale/zh.json').meta.title !== '', 'locale/zh.json 缺 meta.title')
  assert(readJson('locale/en.json').meta.title !== '', 'locale/en.json 缺 meta.title')
  assert(fs.existsSync(path.join(ROOT, pkg.icon.replace('./', ''))), 'icon 文件不存在')
})

check('组合包声明', () => {
  assert(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch === './cordis.patch.yml', '缺 dsh.bundle.patch')
  assert(pkg.dsh.client && pkg.dsh.client.platform === 'web', '缺 dsh.client.platform=web')
  const patch = read('cordis.patch.yml')
  assert(/-\s*insert:/.test(patch), 'patch 缺 insert')
  assert(/id:\s*progress\b/.test(patch), 'patch 缺 id: progress')
  assert(/name:\s*dsh-progress\b/.test(patch), 'patch 缺 name: dsh-progress')
  for (const key of ['enabled', 'prompt', 'sectionOrder', 'maxItems']) {
    assert(new RegExp(key + ':').test(patch), 'patch 缺 config.' + key)
  }
})

check('导出面', () => {
  assert(pkg.exports['.'] === './host.js', 'exports["."] 必须指向 host.js')
  assert(pkg.exports['./client'] === './client.js', 'exports["./client"] 必须指向 client.js')
  assert(pkg.exports['./locale/*.json'] !== undefined, 'exports 必须放开 ./locale/*.json')
  assert(pkg.exports['./package.json'] !== undefined, 'exports 必须放开 ./package.json')
  for (const file of ['host.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md']) {
    assert(fs.existsSync(path.join(ROOT, file)), 'files 里列出的文件不存在：' + file)
  }
})

check('工具契约', () => {
  assert(tool.name === 'report_progress', '工具名必须是 report_progress')
  assert(tool.description.length > 40, 'description 太短')
  assert(tool.parameters.type === 'object', 'parameters.type 必须是 object')
  assert(tool.parameters.required.includes('title'), 'title 必须必填')
  assert(tool.parameters.properties.items.type === 'array', 'items 必须是数组')
  const enumStatus = tool.parameters.properties.status.enum
  assert(JSON.stringify(enumStatus) === JSON.stringify(['done', 'running', 'blocked']), 'status 枚举不对')
  assert(tool.timeoutMs > 0, 'timeoutMs 必须是正数')
})

check('工具执行', () => {
  const ok = tool.execute({ title: '297 条公式核对完毕，0 结构错误' })
  assert(typeof ok.text === 'string' && ok.text.includes('297 条公式核对完毕'), '正常回执不含标题')
  const blocked = tool.execute({ title: '构建失败', status: 'blocked' })
  assert(blocked.text.includes('阻塞'), 'blocked 回执应带阻塞标记')
  const empty = tool.execute({ title: '   ' })
  assert(empty.text.includes('未生效'), '空标题应被拒绝')
  const missing = tool.execute({})
  assert(missing.text.includes('未生效'), '缺 title 应被拒绝')
})

check('提示段', () => {
  const prompt = host._internal.DEFAULT_PROMPT
  assert(prompt.includes('report_progress'), '提示段必须点名工具')
  for (const keyword of ['时机', 'items', 'next', 'status', 'title']) {
    assert(prompt.includes(keyword), '提示段缺关键词：' + keyword)
  }
  assert(prompt.length < 1500, '提示段过长（每个 step 都要带上它）：' + prompt.length)
  assert(host._internal.SECTION_NAME === 'progress-report-policy', '提示段名字变了')
})

check('客户端注册', () => {
  const client = read('client.js')
  assert(client.includes("key: TOOL_KEY"), '缺 keyed 注册')
  assert(/const TOOL_KEY = 'report_progress'/.test(client), 'key 必须与工具名一致')
  assert(client.includes("'tool.call.toolview'"), '缺 tool.call.toolview 注入')
  assert(client.includes("data-plugin-css=\"dsh-progress\""), 'style 标签缺 data-plugin-css')
  assert(client.includes("setAttribute('data-plugin', 'dsh-progress')"), 'style 标签缺 data-plugin 归属')
  assert(!/require\(['"]@deepseek-ai/.test(client), '客户端不能 require @deepseek-ai/*（会让半边加载失败）')
  assert(!/export\s+default/.test(client), '客户端应是 __ModuleLoader__ 工厂，不要 ESM 导出')
  assert(/try\s*\{\s*[\s\S]*?report\('register', err\)/.test(client), '注册必须 try/catch，不能把异常抛进 boot')
})

check('进度提醒（规则驱动）', () => {
  const { createTracker, nudgeText } = host._internal
  const t = createTracker()
  t.record('s1', 'grep')
  t.record('s1', 'read')
  t.record('s1', 'bash')
  assert(t.pending('s1') === 3, '应累计 3 次')
  assert(t.take('s1', 4) === 0, '未到阈值不该提醒')
  t.record('s1', 'edit')
  assert(t.take('s1', 4) === 4, '到阈值应提醒一次')
  assert(t.pending('s1') === 0, '提醒后清零（冷却，不会每步都催）')
  t.record('s1', 'read')
  t.record('s1', 'report_progress')
  assert(t.pending('s1') === 0, '上报本身应把计数清零')
  t.record('s1', 'grep')
  t.forget('s1')
  assert(t.pending('s1') === 0, 'forget 应清掉会话计数')

  const text = nudgeText(4)
  assert(text.includes('4 次') && text.includes('report_progress'), '提醒文案要点名工具与次数')
  assert(text.length < 220, '提醒文案过长（会进上下文）')

  const src = read('host.js')
  assert(src.includes("scoped.on('agent/pre-step'"), '必须挂在 agent/pre-step 上才会在下一步生效')
  assert(src.includes("scoped.on('session/event'"), '必须挂 session/event 才能数工具调用')
  assert(/if \(cfg\.nudge !== false\)/.test(src), '要有 nudge 开关')
})

check('编码与换行', () => {
  for (const file of ['host.js', 'client.js', 'cordis.patch.yml', 'package.json']) {
    const raw = fs.readFileSync(path.join(ROOT, file))
    assert(!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf), file + ' 带 BOM')
    assert(raw.indexOf('\r\n') === -1, file + ' 混入 CRLF（仓库要求 LF）')
  }
})

let failed = 0
for (const c of checks) {
  if (c.ok) {
    console.log('PASS  ' + c.name)
  } else {
    failed++
    console.log('FAIL  ' + c.name + ' — ' + c.error)
  }
}
console.log('')
console.log(checks.length - failed + '/' + checks.length + ' 通过')
process.exit(failed === 0 ? 0 : 1)
