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

check('进度提醒（规则引擎）', () => {
  const { createNudgeEngine, nudgeText, weightOf } = host._internal
  const T0 = 1_000_000_000_000

  // 权重：写盘最重，命令次之，读最轻；上报自己不计分
  assert(weightOf('write') === 3 && weightOf('edit') === 3 && weightOf('apply_patch') === 3, '写盘类应权重 3')
  assert(weightOf('bash') === 2 && weightOf('subagent') === 2, '命令/子代理应权重 2')
  assert(weightOf('grep') === 1 && weightOf('read') === 1, '读类应权重 1')
  assert(weightOf('report_progress') === 0, '上报不计分')

  // 1) 连续轻读不催：4 次 grep = 4 分 < 6
  const light = createNudgeEngine({ now: () => T0 })
  for (let i = 0; i < 4; i++) light.recordCall('s', 'grep')
  assert(light.evaluate('s', T0).fire === false, '连续轻读不该打断')

  // 2) 只改一个文件不催（防噪音），两次写盘才触发 after-edit
  const single = createNudgeEngine({ now: () => T0 })
  single.recordCall('s', 'grep')
  single.recordCall('s', 'edit')
  assert(single.evaluate('s', T0).fire === false, '只改一个文件不该打断')

  const edit = createNudgeEngine({ now: () => T0 })
  edit.recordCall('s', 'grep')
  edit.recordCall('s', 'edit')
  edit.recordCall('s', 'edit')
  const v1 = edit.evaluate('s', T0)
  assert(v1.fire === true && v1.reason === 'after-edit', '两次写盘应触发 after-edit')

  // 3) 冷却：30s 内不重复催；退避：needScore 变大
  edit.recordCall('s', 'edit')
  edit.recordCall('s', 'edit')
  assert(edit.evaluate('s', T0 + 1000).fire === false, '最短间隔内不该再催')
  assert(edit.peek('s').needScore > 6, '提醒后 needScore 应递增（自适应退避）')

  // 4) 连续失败 → errors 理由
  const failing = createNudgeEngine({ now: () => T0 })
  for (let i = 0; i < 3; i++) failing.recordCall('s', 'bash')
  for (let i = 0; i < 3; i++) failing.recordResult('s', true)
  const v2 = failing.evaluate('s', T0)
  assert(v2.fire === true && v2.reason === 'errors', '连续失败应触发 errors')

  // 5) 时间触发：距上次汇报 3 分钟 + 2 分工作量
  const slow = createNudgeEngine({ now: () => T0 })
  slow.recordReport('s')
  slow.recordCall('s', 'read')
  slow.recordCall('s', 'read')
  const v3 = slow.evaluate('s', T0 + 200000)
  assert(v3.fire === true && v3.reason === 'time' && v3.minutes >= 3, '超时应有 time 触发')

  // 6) 上报清零 + 退避复位
  const reset = createNudgeEngine({ now: () => T0 })
  reset.recordCall('s', 'write')
  reset.recordCall('s', 'write')
  reset.recordCall('s', 'report_progress')
  assert(reset.peek('s').score === 0 && reset.peek('s').calls === 0, '上报应清零')
  assert(reset.peek('s').needScore === 6, '上报应复位退避')

  // 7) 一轮收尾时不催
  const stopping = createNudgeEngine({ now: () => T0 })
  stopping.recordCall('s', 'write')
  stopping.recordCall('s', 'write')
  stopping.noteTurnStopping('s')
  assert(stopping.evaluate('s', T0).fire === false, 'turn-stopping 后不该催')

  // 8) 文案：分理由 + 第 N 次加重；长度可控
  const t1 = nudgeText(v1)
  assert(t1.includes('report_progress'), '文案要点名工具')
  assert(t1.includes('天然的上报点'), 'after-edit 文案应说明理由')
  assert(nudgeText({ ...v2, attempt: 2 }).includes('第 2 次'), '反复提醒应加重语气')
  assert(t1.length < 260, '文案过长（会进上下文）：' + t1.length)

  // 9) 接线检查
  const src = read('host.js')
  for (const hook of ["scoped.on('agent/pre-step'", "scoped.on('session/event'", "scoped.on('agent/turn-stopping'"]) {
    assert(src.includes(hook), '缺事件接线：' + hook)
  }
  assert(/if \(cfg\.nudge !== false\)/.test(src), '要有 nudge 开关')
  assert(src.includes("event.type === 'tool/result'"), '要读 tool/result 才能感知失败')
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
