#!/usr/bin/env node
/**
 * 编程助手侧（dsh-xiaoxing-bridge）纯逻辑的回归测试。
 *
 *     node C:\Users\17040\.dsh\plugins\dsh-xiaoxing-bridge\test-bridge.mjs
 *
 * 不需要 DSH、不需要另一个实例 —— `bridge-core.js` 只依赖 node: 内置。
 * 假总线目录 + 假时钟 + 假事件流，把跑一条任务要经过的每一步都走一遍。
 *
 * ## 为什么这几条最该测
 *
 * 这一侧错了，后果是**别人的会话被污染**：
 *   · 认错回合 → 把用户自己那轮的回答当成任务结果回传给小星
 *   · 不认会话 → 别的会话的工具调用写进 outbox，进度看着像在动，其实不是这条任务
 *   · 不节流   → 每次工具调用都写盘，对面每 3 秒看到一次"变化"
 *   · 不串行   → 两条任务的正文缠在一起，最后一段正文到底是谁的都说不清
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  agentSessionIdOf,
  appendProgressEvent,
  approvalState,
  assistantTextOf,
  composeHandoffTitle,
  composeTaskMessage,
  createOutbox,
  createRunner,
  createTaskRunner,
  ensureDirs,
  isPathInside,
  listArtifacts,
  normalizeForCompare,
  normalizeTask,
  pathsOf,
  progressLine,
  PROTOCOL_VERSION,
  readJsonFile,
  readTextIfExists,
  resolveTaskWorkdir,
  scanInbox,
  TASK_FILES,
  taskDirOf,
  truncateText,
  writeJsonAtomic,
  writeResultMd,
  writeStatusSnapshot,
} from './bridge-core.js'

let passed = 0
const failed = []

function check(label, ok, detail = '') {
  if (ok) passed++
  else failed.push(label)
  process.stdout.write(`  ${ok ? '✅' : '❌'} ${label}${detail ? `  ${detail}` : ''}\n`)
}

const SID = 'session-331d9500-d50b-489c-8fec-e367cd210377'
const NOW = Date.parse('2026-10-22T23:00:00+08:00')

function makeBridge() {
  const root = mkdtempSync(join(tmpdir(), 'bridge-test-'))
  const dirs = pathsOf(join(root, '_bridge'))
  ensureDirs(dirs)
  return { root, dirs, cleanup: () => removeTree(root) }
}

/**
 * 删临时目录。
 *
 * ⚠️ 本机 Node 24.12 的 `fs.rmSync(..., {recursive:true})` 会**静默不删**
 * （不抛异常，文件还在），所以测试自己用 readdir + unlink + rmdir 收拾。
 * 插件代码只用 rename/unlink，不受影响。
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

/** 严格按协议形状造一条 inbox 任务（和小星侧 buildInboxTask 输出一致）。 */
function taskOf(taskId, patch = {}) {
  return {
    taskId,
    createdAt: NOW,
    title: '数据结构期中备考系统',
    why: '他 10-24 有期中考试，群文件里有老师发的资料',
    what: '把群文件里的资料整理成一份分章节的复习清单 + 自测题',
    deliverable: '一个单文件 HTML，放 D:\\桌面\\自主工作空间\\',
    deadline: '2026-10-23T22:00:00+08:00',
    from: 'xiaoxing',
    ...patch,
  }
}

function writeInbox(dirs, task) {
  writeJsonAtomic(join(dirs.inboxDir, `${task.taskId}.json`), task)
}

function approve(dirs, taskId, state = 'approved') {
  writeJsonAtomic(join(dirs.approvalsDir, `${taskId}.json`), {
    taskId,
    state,
    requestedAt: new Date(NOW).toISOString(),
    decidedAt: new Date(NOW + 1000).toISOString(),
    note: null,
  })
}

function outboxOf(dirs, taskId) {
  const read = readJsonFile(join(dirs.outboxDir, `${taskId}.json`))
  return read.ok ? read.value : null
}

function harness(dirs, opts = {}) {
  const clock = { t: 1000 }
  const dispatched = []
  const logs = []
  const runner = createRunner({
    dirs,
    sessionId: SID,
    now: () => clock.t,
    log: (line) => logs.push(line),
    dispatch: async (task) => {
      dispatched.push(task.taskId)
    },
    ...opts,
  })
  return { runner, clock, dispatched, logs }
}

const ev = (type, data = {}) => ({ type, data })
const handoff = (taskId) =>
  ev('user/message', {
    content: [{ type: 'text', text: `【跨实例协作请求】任务编号：${taskId}` }],
    source: { kind: 'handoff' },
  })
const textMsg = (text) => ev('assistant/message', { message: { content: [{ type: 'text', text }] } })

// ───────────────────────────────────────────────────────── 协议
process.stdout.write('── inbox 形状与校验\n')

{
  const bridge = makeBridge()
  try {
    // ★ 硬性要求①：inbox 写入 → 被读到
    writeInbox(bridge.dirs, taskOf('task_a'))
    writeInbox(bridge.dirs, taskOf('task_b', { createdAt: NOW + 5000, title: '第二件事' }))
    const scanned = scanInbox(bridge.dirs)
    check('扫到两条', scanned.length === 2)
    check('按 createdAt 升序（先来先做）', scanned[0].task.taskId === 'task_a' && scanned[1].task.taskId === 'task_b')
    check('字段读全', scanned[0].task.deliverable.includes('单文件 HTML') && scanned[0].task.from === 'xiaoxing')
    check('宽进来历不明字段不影响', normalizeTask({ taskId: 'task_c', title: 't', 乱入: 1 }).taskId === 'task_c')

    // 坏文件 / 非法 id / 空标题
    writeFileSync(join(bridge.dirs.inboxDir, 'task_bad.json'), '{oops', 'utf8')
    writeFileSync(join(bridge.dirs.inboxDir, '..evil.json'), JSON.stringify(taskOf('task_x')), 'utf8')
    writeInbox(bridge.dirs, taskOf('task_empty', { title: '   ' }))
    check('坏 JSON 不影响其他任务', scanInbox(bridge.dirs).length === 2)
    check('空标题不算任务', scanInbox(bridge.dirs).every((row) => row.task.title.trim() !== ''))
    check('路径穿越的文件名被忽略', scanInbox(bridge.dirs).every((row) => row.task.taskId !== '..evil' && !row.task.taskId.includes('..')))

    check('没有批准记录 → missing', approvalState(bridge.dirs, 'task_a') === 'missing')
    approve(bridge.dirs, 'task_a', 'pending')
    check('待批准 → pending', approvalState(bridge.dirs, 'task_a') === 'pending')
    approve(bridge.dirs, 'task_a')
    check('批准 → approved', approvalState(bridge.dirs, 'task_a') === 'approved')

    const fresh = createOutbox('task_a', NOW)
    check('outbox 字段顺序与协议一致', JSON.stringify(Object.keys(fresh)) === JSON.stringify([
      'taskId', 'status', 'updatedAt', 'steps', 'lastTool', 'progressText', 'result', 'error',
    ]))
    check('初始状态是 queued', fresh.status === 'queued')
  } finally {
    bridge.cleanup()
  }
}

// ───────────────────────────────────────────────────────── 文案
process.stdout.write('── 投递正文与正文抽取\n')

{
  const message = composeTaskMessage(taskOf('task_a'))
  check('正文带任务编号（认领回合靠它）', message.includes('task_a'))
  check('正文带交付物', message.includes('单文件 HTML'))
  check('正文说清"最终正文会原样回传"', message.includes('最终助手正文'))
  check('正文说清"不是用户打的字"', message.includes('不是你用户在这里打的字'))

  // ★ 手机通道踩过的坑：reasoning 片段也有 text 字段
  const withThinking = ev('assistant/message', {
    message: {
      content: [
        { type: 'reasoning', text: '内心独白：他想要一个复习清单' },
        { type: 'text', text: '做好了，放在 index.html。' },
      ],
    },
  })
  check('只取 type=text，不把 reasoning 当正文', assistantTextOf(withThinking) === '做好了，放在 index.html。')
  check('content 是字符串时也能取', assistantTextOf(ev('assistant/message', { message: { content: '直接一段话' } })) === '直接一段话')
  check('没有 message → 空串', assistantTextOf(ev('assistant/message', {})) === '')

  check('进度行带文件名', progressLine('write', { file_path: 'D:\\x\\index.html' }, 7).includes('index.html'))
  check('进度行带步数', progressLine('write', { file_path: 'D:\\x\\index.html' }, 7).includes('第 7 步'))
  check('无参数时也给得出进度行', progressLine('bash', {}, 2) === '正在调用 bash（第 2 步）')
  check('truncateText 短文本不标脏', truncateText('abc', 10).truncated === false)
}

// ───────────────────────────────────────────────────────── 主流程
process.stdout.write('── 主流程：批准 → queued → running → 进度 → done\n')

{
  const bridge = makeBridge()
  try {
    writeInbox(bridge.dirs, taskOf('task_a'))
    const { runner, clock, dispatched } = harness(bridge.dirs)

    await runner.tick()
    check('没批准 → 一条都不投', dispatched.length === 0)
    check('没批准 → 连 outbox 都不写（不制造假象）', outboxOf(bridge.dirs, 'task_a') === null)

    approve(bridge.dirs, 'task_a')
    await runner.tick()
    check('批准后投了一次', dispatched.length === 1 && dispatched[0] === 'task_a')
    const running = outboxOf(bridge.dirs, 'task_a')
    check('outbox 状态 running', running?.status === 'running')
    check('outbox 写清了"等它开口"', String(running?.progressText).includes('等它开口'))

    // 回合 7 是用户自己开着的回合；我们那条消息被 step 边界捞进同一回合
    clock.t = 1500
    runner.onEvent(SID, ev('turn/start', { turn: 7 }))
    runner.onEvent(SID, textMsg('（用户自己的回答，先出现）'))
    runner.onEvent(SID, handoff('task_a'))
    runner.onEvent(SID, ev('tool/call', { turn: 7, step: 1, callId: 'c1', name: 'read', arguments: { file_path: 'D:\\x\\资料.md' } }))

    check('认领前不记步（那条 tool/call 属于用户自己的回合）', outboxOf(bridge.dirs, 'task_a')?.steps === 0)

    // 节流：连续工具调用在 3 秒内不该写盘
    clock.t = 1800
    runner.onEvent(SID, ev('tool/call', { turn: 7, step: 2, callId: 'c2', name: 'read', arguments: { file_path: 'D:\\x\\b.md' } }))
    clock.t = 2200
    runner.onEvent(SID, ev('tool/call', { turn: 7, step: 3, callId: 'c3', name: 'write', arguments: { file_path: 'D:\\x\\index.html' } }))
    check('节流：3 秒内的进度不写盘', outboxOf(bridge.dirs, 'task_a')?.steps === 0)

    clock.t = 5200
    runner.onEvent(SID, ev('tool/call', { turn: 7, step: 4, callId: 'c4', name: 'write', arguments: { file_path: 'D:\\x\\index.html' } }))
    const throttled = outboxOf(bridge.dirs, 'task_a')
    check('过了节流窗 → 一次写盘带上累计步数', throttled?.steps === 4)
    check('节流后的最近工具正确', throttled?.lastTool === 'write')
    check('进度文案带文件名', String(throttled?.progressText).includes('index.html'))
    check('进度文案带步数', String(throttled?.progressText).includes('第 4 步'))

    // 回合结束：assistant/message 里的 reasoning 不能被当正文
    clock.t = 7000
    runner.onEvent(SID, ev('assistant/message', {
      turn: 7,
      step: 5,
      message: {
        content: [
          { type: 'reasoning', text: '内心独白不该回传' },
          { type: 'text', text: '做好了：index.html 三章 20 题。' },
        ],
      },
    }))
    const settled = runner.onEvent(SID, ev('turn/end', { turn: 7, reason: { kind: 'completed' } }))
    check('turn/end 结算出快照', Boolean(settled))
    const done = outboxOf(bridge.dirs, 'task_a')
    check('状态变 done', done?.status === 'done')
    check('结果是要给用户的那段正文', done?.result === '做好了：index.html 三章 20 题。')
    check('结果里没有内心独白', !String(done?.result).includes('内心独白'))
    check('最终步数写进 outbox', done?.steps === 4)
    check('error 为 null', done?.error === null)
    check('结算后不再占着队列', runner.status().active === null)
    check('终态不受节流：立刻落盘', done?.updatedAt === 7000)
  } finally {
    bridge.cleanup()
  }
}

// ───────────────────────────────────────────────────────── 串行
process.stdout.write('── 串行：一次只跑一条\n')

{
  const bridge = makeBridge()
  try {
    writeInbox(bridge.dirs, taskOf('task_a'))
    writeInbox(bridge.dirs, taskOf('task_b', { createdAt: NOW + 1000, title: '第二件' }))
    approve(bridge.dirs, 'task_a')
    approve(bridge.dirs, 'task_b')
    const { runner, dispatched } = harness(bridge.dirs)

    await runner.tick()
    check('先投先来的那条', dispatched.length === 1 && dispatched[0] === 'task_a')
    const queued = outboxOf(bridge.dirs, 'task_b')
    check('后面那条落了 queued（小星能看到"收到了，排队中"）', queued?.status === 'queued')

    await runner.tick()
    check('前一条没结束时不再投', dispatched.length === 1 && runner.status().stats.dispatched === 1)

    runner.onEvent(SID, ev('turn/start', { turn: 2 }))
    runner.onEvent(SID, handoff('task_a'))
    runner.onEvent(SID, ev('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '第一条完成' }] } }))
    runner.onEvent(SID, ev('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    await runner.tick()
    check('前一条结束后自动投下一条', dispatched.length === 2 && dispatched[1] === 'task_b')
    check('第二条也进了 running', outboxOf(bridge.dirs, 'task_b')?.status === 'running')
    check('两条都没有重复投递', dispatched.filter((id) => id === 'task_a').length === 1)
  } finally {
    bridge.cleanup()
  }
}

// ───────────────────────────────────────────────────────── 失败与边界
process.stdout.write('── 失败、孤儿、错会话、错回合、超时\n')

{
  const bridge = makeBridge()
  try {
    // ① 回合被中断 → failed，但仍带走已有的正文
    writeInbox(bridge.dirs, taskOf('task_fail'))
    approve(bridge.dirs, 'task_fail')
    const { runner } = harness(bridge.dirs)
    await runner.tick()
    runner.onEvent(SID, ev('turn/start', { turn: 3 }))
    runner.onEvent(SID, handoff('task_fail'))
    runner.onEvent(SID, ev('assistant/message', { turn: 3, message: { content: [{ type: 'text', text: '先写了一半' }] } }))
    runner.onEvent(SID, ev('turn/end', { turn: 3, reason: { kind: 'aborted' } }))
    const aborted = outboxOf(bridge.dirs, 'task_fail')
    check('aborted → failed（不谎报完成）', aborted?.status === 'failed')
    check('失败原因写进 error', String(aborted?.error).includes('aborted'))
    check('失败也保留已产出的正文', aborted?.result === '先写了一半')

    // ② 对方实例重启 → 孤儿 running 标 failed
    writeInbox(bridge.dirs, taskOf('task_orphan'))
    approve(bridge.dirs, 'task_orphan')
    writeJsonAtomic(join(bridge.dirs.outboxDir, 'task_orphan.json'), {
      ...createOutbox('task_orphan', 1),
      status: 'running',
      progressText: '跑到一半',
    })
    const second = harness(bridge.dirs)
    await second.runner.tick()
    const orphan = outboxOf(bridge.dirs, 'task_orphan')
    check('孤儿 running → failed（不让小星干等）', orphan?.status === 'failed')
    check('孤儿失败原因说清是重启', String(orphan?.error).includes('重启'))

    // ③ 别的会话的事件不算
    writeInbox(bridge.dirs, taskOf('task_other'))
    approve(bridge.dirs, 'task_other')
    const third = harness(bridge.dirs)
    await third.runner.tick()
    third.runner.onEvent('session-别的会话', ev('turn/start', { turn: 4 }))
    third.runner.onEvent('session-别的会话', handoff('task_other'))
    third.runner.onEvent('session-别的会话', ev('tool/call', { turn: 4, name: 'write', arguments: {} }))
    third.runner.onEvent('session-别的会话', ev('turn/end', { turn: 4, reason: { kind: 'completed' } }))
    check('别的会话的事件完全不算', outboxOf(bridge.dirs, 'task_other')?.status === 'running')

    // ④ 目标会话里"我们进场之前"的回合不能算
    third.runner.onEvent(SID, ev('turn/start', { turn: 9 }))
    third.runner.onEvent(SID, ev('assistant/message', { turn: 9, message: { content: [{ type: 'text', text: '用户自己那一轮' }] } }))
    third.runner.onEvent(SID, ev('turn/end', { turn: 9, reason: { kind: 'completed' } }))
    check('没认领的回合结束不平账', outboxOf(bridge.dirs, 'task_other')?.status === 'running')
    check('用户那一轮的回答没被当结果', outboxOf(bridge.dirs, 'task_other')?.result === null)

    // ⑤ 认领之后正常完成
    third.runner.onEvent(SID, ev('turn/start', { turn: 10 }))
    third.runner.onEvent(SID, handoff('task_other'))
    third.runner.onEvent(SID, ev('assistant/message', { turn: 10, message: { content: [{ type: 'text', text: '这个任务做完了' }] } }))
    third.runner.onEvent(SID, ev('turn/end', { turn: 10, reason: { kind: 'completed' } }))
    check('认领后正常完成', outboxOf(bridge.dirs, 'task_other')?.status === 'done')
    check('结果只来自认领后的回合', outboxOf(bridge.dirs, 'task_other')?.result === '这个任务做完了')

    // ⑥ 超时
    writeInbox(bridge.dirs, taskOf('task_slow'))
    approve(bridge.dirs, 'task_slow')
    const slowClock = { t: 1000 }
    const slow = harness(bridge.dirs, { now: () => slowClock.t, staleActiveMs: 60_000 })
    await slow.runner.tick()
    slowClock.t = 1000 + 61_000
    await slow.runner.tick()
    const timedOut = outboxOf(bridge.dirs, 'task_slow')
    check('卡太久 → failed（队列才不会永久堵住）', timedOut?.status === 'failed')
    check('超时原因写清分钟数', String(timedOut?.error).includes('分钟'))

    // ⑦ 投递抛异常 → 先退回 queued 重试，连续 3 次才判失败
    writeInbox(bridge.dirs, taskOf('task_boom'))
    approve(bridge.dirs, 'task_boom')
    const boom = harness(bridge.dirs, {
      dispatch: async () => {
        throw new Error('resolveAgent 没给出 agent')
      },
    })
    await boom.runner.tick()
    check('第一次投递失败 → 退回 queued（不把瞬时失败写成任务失败）', outboxOf(bridge.dirs, 'task_boom')?.status === 'queued')
    check('重试提示写进进度', String(outboxOf(bridge.dirs, 'task_boom')?.progressText).includes('稍后重试'))
    await boom.runner.tick()
    await boom.runner.tick()
    const boomOutbox = outboxOf(bridge.dirs, 'task_boom')
    check('连续 3 次失败 → failed', boomOutbox?.status === 'failed')
    check('异常原因写进 error', String(boomOutbox?.error).includes('resolveAgent'))
    check('失败里写明试了几次', String(boomOutbox?.error).includes('3 次'))
  } finally {
    bridge.cleanup()
  }
}

// 极简配置校验：缺 sessionId 要立刻抛（静默不投是最糟的失败方式）
{
  const bridge = makeBridge()
  try {
    let threw = false
    try {
      createRunner({ dirs: bridge.dirs, sessionId: '', dispatch: async () => {} })
    } catch {
      threw = true
    }
    check('缺 sessionId → 构造时就抛', threw)
  } finally {
    bridge.cleanup()
  }
}

// ═══════════════════════════════════════════════════════════════════
// 协议 v2：工作目录 / 进度文件 / 一任务一会话运行器
// ═══════════════════════════════════════════════════════════════════
process.stdout.write('── 协议 v2：工作目录与任务目录文件\n')

{
  const root = mkdtempSync(join(tmpdir(), 'bridge-v2-'))
  const workspace = join(root, 'workspace')
  try {
    check('协议版本是 2（与 handoff 侧一致）', PROTOCOL_VERSION === 2)
    check('TASK_FILES 四个协议文件名与 handoff 侧一致',
      TASK_FILES.task === '任务.md' && TASK_FILES.progress === 'progress.jsonl' &&
      TASK_FILES.status === 'status.json' && TASK_FILES.result === '结果.md')

    const dirs = pathsOf(join(root, '_bridge'))
    ensureDirs(dirs)
    check('总线目录含 state/（桥自己的孤儿恢复状态）', existsSync(dirs.stateDir))

    check('isPathInside：按路径段比较（task_10 不在 task_1 里）',
      !isPathInside(join(workspace, 'task_10'), join(workspace, 'task_1')))
    check('isPathInside：子文件算在内', isPathInside(join(workspace, 'task_a', 'x.html'), join(workspace, 'task_a')))
    const expected = taskDirOf(workspace, 'task_a')
    check('taskDirOf：拼出 <root>/<taskId>', normalizeForCompare(expected) === normalizeForCompare(join(workspace, 'task_a')))
    check('taskDirOf：非法 taskId 拒绝', taskDirOf(workspace, '../../evil') === '')
    check('resolveTaskWorkdir：workdir 越界不认（不能让会话开到别处）',
      resolveTaskWorkdir({ taskId: 'task_a', workdir: 'C:\\Windows' }, workspace) === '')
    check('resolveTaskWorkdir：规范 workdir 认',
      resolveTaskWorkdir({ taskId: 'task_a', workdir: expected }, workspace) === expected)
    check('resolveTaskWorkdir：旧任务（无 workdir）回退规范位置',
      resolveTaskWorkdir({ taskId: 'task_a' }, workspace) === expected)

    // 交付物清单
    mkdirSync(join(expected, 'sub'), { recursive: true })
    writeFileSync(join(expected, 'index.html'), '<html>', 'utf8')
    writeFileSync(join(expected, 'sub', 'a.png'), 'png', 'utf8')
    for (const name of Object.values(TASK_FILES)) writeFileSync(join(expected, name), 'x', 'utf8')
    // 交付物测试用的占位文件；进度文件要重置成空，后面才按真实 append 行为测
    writeFileSync(join(expected, TASK_FILES.progress), '', 'utf8')
    const artifacts = listArtifacts(expected)
    check('交付物列出递归文件', artifacts.includes('index.html') && artifacts.includes('sub/a.png'))
    check('四个协议文件不算交付物', !Object.values(TASK_FILES).some((name) => artifacts.includes(name)))

    // 进度 / 状态 / 结果落盘
    appendProgressEvent(expected, { type: 'tool/call', tool: 'write', text: '正在写 a.html' })
    appendProgressEvent(expected, { type: 'done', text: '完成' })
    check('appendProgressEvent 追加两行（只增不改）', countLines(join(expected, TASK_FILES.progress)) === 2)
    check('进度事件是合法 JSON 行', JSON.parse(readFileSync(join(expected, TASK_FILES.progress), 'utf8').split('\n')[0]).type === 'tool/call')
    check('writeStatusSnapshot 覆盖写状态快照',
      writeStatusSnapshot(expected, { taskId: 'task_a', status: 'done' }) &&
      JSON.parse(readFileSync(join(expected, TASK_FILES.status), 'utf8')).status === 'done')
    const longText = `结论\n${'x'.repeat(9000)}`
    writeResultMd(expected, longText)
    check('writeResultMd 正文不截断', readTextIfExists(join(expected, TASK_FILES.result)) === longText)

    check('会话标题 = handoff-<taskId>', composeHandoffTitle('task_a') === 'handoff-task_a')
    check('agentSessionIdOf 从 session.header.id 取', agentSessionIdOf({ session: { header: { id: 'session-x' } } }) === 'session-x')
    check('agentSessionIdOf 老对象从 session.id 取', agentSessionIdOf({ session: { id: 'session-y' } }) === 'session-y')

    // v2 inbox 字段宽松兼容 + outbox meta
    const v2task = normalizeTask({ taskId: 'task_v2', title: 't', protocolVersion: 2, workdir: expected, risk: 'high' })
    check('normalizeTask 读 v2 字段', v2task.protocolVersion === 2 && v2task.workdir === expected && v2task.risk === 'high')
    const v1task = normalizeTask({ taskId: 'task_v1', title: 't' })
    check('normalizeTask 对旧任务给默认值（v1 兼容）', v1task.protocolVersion === 1 && v1task.workdir === '')
    const plainOutbox = createOutbox('task_a', 1)
    check('createOutbox 默认仍是 v1 的 8 字段形状',
      JSON.stringify(Object.keys(plainOutbox)) === JSON.stringify(['taskId', 'status', 'updatedAt', 'steps', 'lastTool', 'progressText', 'result', 'error']))
    const v2Outbox = createOutbox('task_a', 1, { workdir: expected })
    check('createOutbox(meta) 追加协议版本/workdir/交付物数',
      v2Outbox.protocolVersion === 2 && v2Outbox.workdir === expected && v2Outbox.artifactsCount === 0)

    const messageV2 = composeTaskMessage(v2task, { workdir: expected })
    check('v2 投递正文带工作目录约束', messageV2.includes(`工作目录：${expected}`) && messageV2.includes('不要写到这个目录之外'))
    check('v1 投递正文不带工作目录段（旧行为不变）', !composeTaskMessage(v1task).includes('工作目录：'))
  } finally {
    removeTree(root)
  }
}

function countLines(file) {
  try {
    return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).length
  } catch {
    return 0
  }
}

process.stdout.write('── v2 运行器：并发池 / 终态落盘 / 孤儿恢复 / 撤销\n')

{
  const root = mkdtempSync(join(tmpdir(), 'bridge-runner-'))
  const dirs = pathsOf(join(root, '_bridge'))
  ensureDirs(dirs)
  const workspace = join(root, 'workspace')
  try {
    // 三条已批准任务 + 两条中风险任务
    const mkTask = (taskId) => {
      const task = taskOf(taskId, { workdir: join(workspace, taskId), protocolVersion: 2, risk: 'low', approvalMode: 'auto' })
      writeInbox(dirs, task)
      mkdirSync(join(workspace, taskId), { recursive: true })
      approve(dirs, taskId)
      return task
    }
    mkTask('task_r1'); mkTask('task_r2'); mkTask('task_r3')

    const clock = { t: 1000 }
    const created = []
    const cancelled = []
    const runner = createTaskRunner({
      dirs,
      workspaceRoot: workspace,
      maxConcurrentTasks: 2,
      throttleMs: 0,
      now: () => clock.t,
      log: () => {},
      dispatchTask: async (task, workdir) => {
        const sessionId = `session-${task.taskId}`
        created.push({ taskId: task.taskId, workdir, sessionId })
        return {
          sessionId,
          followup: () => {},
          flush: async () => {},
          cancel: () => cancelled.push(task.taskId),
        }
      },
    })

    check('createTaskRunner：缺 workspaceRoot 构造时就抛',
      (() => { try { createTaskRunner({ dirs, dispatchTask: async () => ({}) }); return false } catch { return true } })())

    await runner.tick()
    check('并发池：同时只开 2 个会话（maxConcurrentTasks=2）', created.length === 2 && runner.status().activeTasks.length === 2)
    check('第 3 条任务落 queued（不是报错）', JSON.parse(readFileSync(join(dirs.outboxDir, 'task_r3.json'), 'utf8')).status === 'queued')
    check('第 3 条任务 status.json 是 queued', readJsonFile(join(workspace, 'task_r3', TASK_FILES.status))?.value?.status === 'queued')
    check('已开工任务 status.json = running', readJsonFile(join(workspace, created[0].taskId, TASK_FILES.status))?.value?.status === 'running')
    check('开工任务的 cwd 是各自任务目录', created[0].workdir === join(workspace, created[0].taskId))
    check('progress.jsonl 有 session_created 与 task_start',
      readTextIfExists(join(workspace, created[0].taskId, TASK_FILES.progress))?.includes('"session_created"'))

    // 事件流：认领回合 → 工具 → 正文 → 结束
    const session1 = created[0].sessionId
    const taskId1 = created[0].taskId
    clock.t = 2000
    runner.onEvent(session1, ev('turn/start', { turn: 1 }))
    runner.onEvent(session1, ev('tool/call', { turn: 1, name: 'write', arguments: { file_path: 'index.html' } }))
    const longResult = `完成\n${'正文'.repeat(4000)}\nEND`
    runner.onEvent(session1, ev('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: longResult }] } }))
    clock.t = 3000
    const snapshot = runner.onEvent(session1, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    check('回合结束 → 结算出快照', Boolean(snapshot) && snapshot.status === 'done')
    check('★ 结果.md 落盘且不截断', readTextIfExists(join(workspace, taskId1, TASK_FILES.result)) === longResult)
    const status1 = readJsonFile(join(workspace, taskId1, TASK_FILES.status))?.value
    check('★ status.json 终态 done + steps', status1?.status === 'done' && status1?.steps === 1)
    const outbox1 = readJsonFile(join(dirs.outboxDir, `${taskId1}.json`))?.value
    check('outbox 终态 done（摘要）且带 protocolVersion=2', outbox1?.status === 'done' && outbox1?.protocolVersion === 2)
    check('结算后让出并发位（activeTasks 少一个）', runner.status().activeTasks.length === 1)

    await runner.tick()
    check('★ 有空位后第 3 条自动接手', created.length === 3 && created[2].taskId === 'task_r3')

    // 撤销：approvals 改 rejected → tick 时 cancel + failed(user_cancel)
    writeJsonAtomic(join(dirs.approvalsDir, 'task_r2.json'), { taskId: 'task_r2', state: 'rejected', requestedAt: 'x' })
    clock.t = 4000
    await runner.tick()
    check('★ 撤销 → 调用 cancel', cancelled.includes('task_r2'))
    const statusR2 = readJsonFile(join(workspace, 'task_r2', TASK_FILES.status))?.value
    check('★ 撤销 → status.json failed(user_cancel)', statusR2?.status === 'failed' && String(statusR2?.error).includes('user_cancel'))

    // 孤儿恢复：另一份 runner 启动时把 running 标 failed(bridge_restart)
    writeStatusSnapshot(join(workspace, 'task_r3'), {
      taskId: 'task_r3', status: 'running', sessionId: 'session-gone', phase: 'working',
      steps: 3, lastTool: 'write', updatedAt: 1, error: null, artifactsCount: 0,
    })
    const second = createTaskRunner({
      dirs, workspaceRoot: workspace, maxConcurrentTasks: 1, throttleMs: 0, now: () => 5000,
      dispatchTask: async () => ({ sessionId: 'x', followup: () => {}, flush: async () => {}, cancel: () => {} }),
    })
    const recovered = second.recoverRunningTasks()
    const statusR3 = readJsonFile(join(workspace, 'task_r3', TASK_FILES.status))?.value
    check('★ 孤儿 running → failed(bridge_restart)', recovered === 1 && statusR3?.status === 'failed' && String(statusR3?.error).includes('bridge_restart'))
    check('孤儿恢复后 outbox 也 failed', readJsonFile(join(dirs.outboxDir, 'task_r3.json'))?.value?.status === 'failed')
    check('孤儿恢复没有重复创建会话', created.length === 3)

    runner.dispose()
    second.dispose()
  } finally {
    removeTree(root)
  }
}

// ════════════════════════════════════════════════════════════════════════
// 任务控制：暂停 / 继续 / 补充消息（2026-11-08 #86 用户定语义）
//
// 这一段是本条需求的核心断言：pause 之后**不再是 failed**、会话不归档、
// continue 之后事件还能路由回任务（不然就是"续上了但结果永远丢"）。
// ════════════════════════════════════════════════════════════════════════
process.stdout.write('── 任务控制：pause / resume / note（#86）\n')

{
  const root = mkdtempSync(join(tmpdir(), 'bridge-control-'))
  const dirs = pathsOf(join(root, '_bridge'))
  ensureDirs(dirs)
  const workspace = join(root, 'workspace')
  const taskId = 'task_ctl1'
  try {
    writeInbox(dirs, taskOf(taskId, { workdir: join(workspace, taskId), protocolVersion: 2, risk: 'low', approvalMode: 'auto' }))
    mkdirSync(join(workspace, taskId), { recursive: true })
    approve(dirs, taskId)

    const clock = { t: 1000 }
    const followups = []
    const steers = []
    const cancelled = []
    const handle = {
      sessionId: `session-${taskId}`,
      followup: (text) => followups.push(text),
      steer: (text) => steers.push(text),
      flush: async () => {},
      cancel: (cause) => cancelled.push(cause),
    }
    const runner = createTaskRunner({
      dirs,
      workspaceRoot: workspace,
      maxConcurrentTasks: 1,
      throttleMs: 0,
      now: () => clock.t,
      log: () => {},
      dispatchTask: async () => handle,
    })
    const statusNow = () => readJsonFile(join(workspace, taskId, TASK_FILES.status))?.value
    const progressText = () => readTextIfExists(join(workspace, taskId, TASK_FILES.progress)) ?? ''
    const sessionId = handle.sessionId

    check('pathsOf 有 controls 目录（两侧同路径）', dirs.controlsDir.replace(/\\/g, '/').endsWith('/controls'))
    check('ensureDirs 建出 controls', existsSync(dirs.controlsDir))

    await runner.tick()
    check('开工：attempt=1', statusNow()?.attempt === 1 && statusNow()?.status === 'running')
    clock.t = 2000
    runner.onEvent(sessionId, ev('turn/start', { turn: 1 }))
    runner.onEvent(sessionId, ev('tool/call', { turn: 1, name: 'read', arguments: { file_path: '资料.md' } }))
    check('跑起来：steps 记到 1', statusNow()?.steps === 1)

    // ── pause ──────────────────────────────────────────────────────
    const paused = runner.pause(taskId, { by: 'user' })
    check('★ pause 调了 agent.cancel({kind:"user"})', paused.ok && cancelled.some((c) => c?.kind === 'user'))
    check('★ pause → status=paused（不再是 failed/user_cancel）', statusNow()?.status === 'paused')
    check('★ pause 不写 error（暂停不是失败）', statusNow()?.error === null)
    check('★ pause 不写 结果.md（没做完的东西不冒充最终结论）',
      !existsSync(join(workspace, taskId, TASK_FILES.result)))
    check('★ progress.jsonl 追加 paused 事件', progressText().includes('"paused"'))
    check('暂停后让出并发位（activeTasks 清空）', runner.status().activeTasks.length === 0)
    check('重复 pause 返回 not_active（幂等，不抛）', runner.pause(taskId).ok === false)
    check('暂停后 outbox 摘要说明"会话保留，可 continue"',
      String(readJsonFile(join(dirs.outboxDir, `${taskId}.json`))?.value?.progressText ?? '').includes('可 continue'))

    // 暂停中被 cancel 出来的 turn/end 不该把状态改回 failed
    clock.t = 3000
    runner.onEvent(sessionId, ev('turn/end', { turn: 1, reason: { kind: 'user_cancel' } }))
    check('★ 暂停后的 turn/end 不会把 paused 改成 failed', statusNow()?.status === 'paused')

    // ── continue（重新登记 active） ────────────────────────────────
    clock.t = 4000
    const resumed = await runner.resume(taskId, { sessionId, text: '继续：接着写第三章', handle })
    check('★ resume 重新登记 active（后续事件路由得回来）', resumed.ok && runner.isActive(taskId))
    check('★ resume 把「继续：…」递进原任务会话', followups.includes('继续：接着写第三章'))
    check('★ resume 后 status=running、attempt=2', statusNow()?.status === 'running' && statusNow()?.attempt === 2)
    check('★ progress.jsonl 追加 continued 事件', progressText().includes('"continued"'))
    check('resume 没新建会话（还是原 sessionId）', statusNow()?.sessionId === sessionId)

    // 续上之后的事件必须还能路由（这是"禁止静默丢事件"的正面验证）
    clock.t = 5000
    runner.onEvent(sessionId, ev('turn/start', { turn: 2 }))
    runner.onEvent(sessionId, ev('tool/call', { turn: 2, name: 'write', arguments: { file_path: 'ch3.html' } }))
    check('★ 续上后的 tool/call 仍然路由进任务（steps 继续涨）', statusNow()?.steps === 1 && runner.status().activeTasks[0]?.steps === 1)

    // ── note（running → steer） ────────────────────────────────────
    const noted = await runner.note(taskId, '补充：图表也用 mermaid 画一版')
    check('★ note 在 running 用 steer（当轮下一步生效）', noted.ok && noted.mode === 'steer' && steers.includes('补充：图表也用 mermaid 画一版'))
    check('note 不会变成一条新回合（followup 没被动过）', followups.length === 2)
    check('★ progress.jsonl 追加 note_injected 事件', progressText().includes('"note_injected"'))

    // 老版本没有 steer → 退回 followup（失败方向安全：至少不丢）
    delete handle.steer
    const fallback = await runner.note(taskId, '补充：没有 steer 的那条路')
    check('note 没有 steer 时退回 followup', fallback.ok && fallback.mode === 'followup' && followups.includes('补充：没有 steer 的那条路'))

    // ── 收尾：正常完成 → done ─────────────────────────────────────
    clock.t = 6000
    runner.onEvent(sessionId, ev('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '第三章写完了' }] } }))
    const snapshot = runner.onEvent(sessionId, ev('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    check('★ 续上后能正常结算 done', snapshot?.status === 'done')
    check('done 才写 结果.md', readTextIfExists(join(workspace, taskId, TASK_FILES.result)) === '第三章写完了')
    check('done 的 status.json 带 attempt=2（跨轮次可追溯）', statusNow()?.attempt === 2 && statusNow()?.status === 'done')
    check('done 后 activeTasks 清空', runner.status().activeTasks.length === 0)
    check('统计里 pause/resume/note 都有记账',
      runner.status().stats.paused === 1 && runner.status().stats.resumed === 1 && runner.status().stats.notes === 2)

    // 任务不在跑时 note → 重新登记 + followup（不能只 followup 不登记）
    clock.t = 7000
    const noteAfterDone = await runner.note(taskId, '已完成的任务不该再被登记')
    check('done 之后 note 被拒（done 不重开；用户搁置的那条不实现）', noteAfterDone.ok === false)

    runner.dispose()
  } finally {
    removeTree(root)
  }
}

process.stdout.write(`\n${passed} 项通过`)
if (failed.length) {
  process.stdout.write(`，${failed.length} 项失败：\n${failed.map((f) => `  ❌ ${f}`).join('\n')}\n`)
  process.exit(1)
}
process.stdout.write('，0 项失败\n')
