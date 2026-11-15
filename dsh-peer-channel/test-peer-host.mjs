#!/usr/bin/env node
/**
 * DSH 对等通道 · 宿主接线自检（假 ctx + 内存假服务器）
 *
 * 这一份专治「接线接完了 ≠ 它在跑」：
 *
 *   - `apply()` 真的注册了 5 个工具（名字一个不差）
 *   - 工具执行体真的接上了 relay / store（发一条 → 对端收到 → inbox 读得到）
 *   - 未配对 / 缺配置时给的是**人话错误**，不是异常
 *   - 有配对就自动起连接（`apply` 时的 ensureRelay）
 *
 * ⚠️ 不覆盖：DSH 真实的 `ctx.tools.register` 契约（这里用假 ctx 记录定义）、
 * 真实 WebSocket、配对 HTTP（那份在 test-peer-pairing.mjs 里用 mock fetch 验）。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { deriveSessionKey, sealMessage, signChallenge } from './lib/crypto.js'
import { makeEnvelope, parseFrame } from './lib/protocol.js'
import { createHub } from './lib/mock-hub.mjs'
import { adoptPeer, ensureIdentity, PEER_MESSAGE_KIND, readInbox, openPeerStore } from './peer-core.js'
import { apply } from './host.js'

let pass = 0
let fail = 0
const check = (name, ok, extra = '') => {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}${extra ? '  ' + extra : ''}`)
  } else {
    fail++
    console.log(`  ❌ ${name}${extra ? '  ' + extra : ''}`)
  }
}

const waitFor = async (fn, { timeoutMs = 2000, label = '条件' } = {}) => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 5))
  }
  console.log(`    ⚠️ 等超时：${label}`)
  return false
}

/** 假 ctx：记下注册的工具定义，effect 立即执行（cordis 的 effect 本来就是跑一次）。 */
function makeCtx() {
  const registered = []
  const injected = []
  const agent = {
    session: { header: { id: 'session-peer-test' } },
    followup(message) {
      injected.push(message)
    },
  }
  return {
    registered,
    injected,
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    sessionController: {
      async resolveAgent(id) {
        return id === 'session-peer-test' ? { agent } : { error: { message: 'no such session' } }
      },
    },
    sessions: {
      async flush() {},
    },
    effect(fn) {
      fn()
    },
  }
}

const call = (ctx, name, args = {}, exec = undefined) => {
  const tool = ctx.registered.find((def) => def.name === name)
  if (!tool) throw new Error(`工具没注册：${name}`)
  return tool.execute(args, exec)
}

console.log('DSH 对等通道 · 宿主接线自检\n')

const root = mkdtempSync(join(tmpdir(), 'dsh-peer-host-'))
const dirA = join(root, 'peer-a')
const dirB = join(root, 'peer-b')
const SERVER = 'wss://mock.test/v1/ws'

// ── 配对前：工具在、但都说人话 ───────────────────────────────────
{
  const ctx = makeCtx()
  apply(ctx, { dataDir: dirA, serverUrl: '', deviceName: 'dsh-a' })

  const names = ctx.registered.map((def) => def.name).sort()
  check('注册了 5 个工具', names.length === 5, names.join(','))
  check('工具名齐全', ['dsh_peer_inbox', 'dsh_peer_pair_claim', 'dsh_peer_pair_start', 'dsh_peer_send', 'dsh_peer_status'].every((n) => names.includes(n)))
  check('每个工具都有 parameters/output 形状', ctx.registered.every((def) => def.parameters?.type === 'object' && def.output?.schema && typeof def.execute === 'function'))

  const status = await call(ctx, 'dsh_peer_status')
  check('未配对时 status 说明未配对', status.text.includes('未配对'), status.text.split('\n')[1])
  check('未配对时 status 说明没身份', status.text.includes('还没有'), status.text)

  const send = await call(ctx, 'dsh_peer_send', { text: 'hi' })
  check('未配对时 send 给人话错误', send.text.includes('还没配对'), send.text)

  const inbox = await call(ctx, 'dsh_peer_inbox', {})
  check('空收件箱给明确说法', inbox.text.includes('空的'), inbox.text)

  const noUrl = await call(ctx, 'dsh_peer_pair_start', {})
  check('缺 serverUrl 的 pair_start 不炸', noUrl.text.includes('没有 serverUrl'), noUrl.text)

  const noToken = await call(ctx, 'dsh_peer_pair_start', { serverUrl: SERVER })
  check('缺 bootstrapToken 的 pair_start 不炸', noToken.text.includes('没有 bootstrapToken'), noToken.text)

  const badCode = await call(ctx, 'dsh_peer_pair_claim', { code: '12', serverUrl: SERVER, bootstrapToken: 'tok' })
  check('坏配对码的 claim 不炸', badCode.text.includes('配对码不合法'), badCode.text)
}

// ── 配对后：自动连上 → send → 对端收 → inbox 读 ───────────────────
const identityA = ensureIdentity({ dataDir: dirA, serverUrl: SERVER, deviceName: 'dsh-a' })
const identityB = ensureIdentity({ dataDir: dirB, serverUrl: SERVER, deviceName: 'dsh-b' })
adoptPeer({
  dataDir: dirA,
  identity: identityA,
  peer: { deviceId: identityB.deviceId, signPubkey: identityB.signPublicKey, x25519Pubkey: identityB.ecdhPublicKey },
})
adoptPeer({
  dataDir: dirB,
  identity: identityB,
  peer: { deviceId: identityA.deviceId, signPubkey: identityA.signPublicKey, x25519Pubkey: identityA.ecdhPublicKey },
})

const hub = createHub()
hub.register({ deviceId: identityA.deviceId, role: 'dsh', signPublicKey: identityA.signPublicKey })
hub.register({ deviceId: identityB.deviceId, role: 'dsh', signPublicKey: identityB.signPublicKey })
hub.pair(identityA.deviceId, identityB.deviceId)

// 假对端：完整握手 + 收消息 + 回 ack（和 test-peer-send-inbox 同构，只是这里侧重点在 host）
const sessionKeyB = deriveSessionKey(identityB.ecdhPrivateKey, identityA.ecdhPublicKey)
const socketB = hub.connect(identityB.deviceId)
let bReady = false
let bSeq = 0
const bReceived = []
socketB.setHandlers({
  onopen: () => {},
  onmessage: (raw) => {
    const parsed = parseFrame(raw, { now: () => Date.now() })
    if (!parsed.ok) return
    const env = parsed.envelope
    if (env.type === 'hello') {
      socketB.send(
        JSON.stringify(
          makeEnvelope({
            type: 'auth',
            from: 'dsh',
            to: 'server',
            seq: ++bSeq,
            payload: { deviceId: identityB.deviceId, role: 'dsh', sig: signChallenge(identityB.signPrivateKey, env.payload.nonce) },
          }),
        ),
      )
    } else if (env.type === 'auth_ok') {
      bReady = true
    } else if (env.type === 'relay') {
      bReceived.push(env)
      socketB.send(JSON.stringify(makeEnvelope({ type: 'ack', from: 'dsh', to: 'server', payload: { ackId: env.id } })))
    }
  },
  onclose: () => {
    bReady = false
  },
  onerror: () => {},
})
check('假对端先连上', await waitFor(() => bReady, { label: 'B 认证' }))

const ctx = makeCtx()
const storeA = openPeerStore(dirA)
apply(ctx, {
  dataDir: dirA,
  serverUrl: SERVER,
  deviceName: 'dsh-a',
  // 测试注入：把 relay 的 socket 换成内存 hub（生产走真 WebSocket）
  createSocket: () => hub.connect(identityA.deviceId),
  heartbeatIntervalMs: 50,
  reconnectMinMs: 10,
  reconnectMaxMs: 50,
})

check('工具在 apply 时就注册齐了', ctx.registered.length === 5, `${ctx.registered.length} 个`)

const online = await waitFor(async () => {
  const text = (await call(ctx, 'dsh_peer_status')).text
  return text.includes('ready')
}, { label: '连接就绪' })
check('apply 时自动起连接并认证通过', online)
const readyStatus = await call(ctx, 'dsh_peer_status')
check('status 显示已配对', readyStatus.text.includes('已配对'), readyStatus.text)
check('status 显示连接 ready', readyStatus.text.includes('ready'), readyStatus.text)
check('status 显示对端设备 ID', readyStatus.text.includes(identityB.deviceId))
check('status 显示配对指纹', /\d{3} \d{3}/.test(readyStatus.text), readyStatus.text)

// 工具发 → 对端收
const sent = await call(ctx, 'dsh_peer_send', { text: '从工具发出去的消息' })
check('send 返回成功/排队（不是报错）', sent.text.includes('已发送') || sent.text.includes('outbox'), sent.text)
check('对端收到工具发的消息', await waitFor(() => bReceived.length === 1, { label: 'B 收到' }))
check('对端信封 from/to 都是 dsh', bReceived[0]?.from === 'dsh' && bReceived[0]?.to === 'dsh')

// 对端发 → inbox 工具读
const env = makeEnvelope({ type: 'relay', from: 'dsh', to: 'dsh', seq: ++bSeq, payload: undefined })
const inner = { k: PEER_MESSAGE_KIND, d: { text: '从对端来的消息', sentAt: Date.now() } }
env.payload = sealMessage(sessionKeyB, inner, env)
socketB.send(JSON.stringify(env))

check('inbox 工具读到对端消息', await waitFor(async () => {
  const text = (await call(ctx, 'dsh_peer_inbox', {})).text
  return text.includes('从对端来的消息')
}, { label: 'inbox 读到' }))
const inbox = await call(ctx, 'dsh_peer_inbox', { limit: 5 })
check('inbox 文本带本地时间', /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(inbox.text), inbox.text)

const after = await call(ctx, 'dsh_peer_status')
check('status 显示已收条数', /已收（inbox）：1 条/.test(after.text), after.text)

// 注入：先在一个带 session 的 exec 里调用 tool 绑定目标，再让对端发一条
const exec = { agent: { session: { header: { id: 'session-peer-test' } } } }
await call(ctx, 'dsh_peer_status', {}, exec)
const env2 = makeEnvelope({ type: 'relay', from: 'dsh', to: 'dsh', seq: ++bSeq, payload: undefined })
const inner2 = { k: PEER_MESSAGE_KIND, d: { text: '注入到上下文的测试消息', sentAt: Date.now() } }
env2.payload = sealMessage(sessionKeyB, inner2, env2)
socketB.send(JSON.stringify(env2))
check('对端消息自动注入目标会话', await waitFor(() => ctx.injected.some((m) =>
  JSON.stringify(m).includes('注入到上下文的测试消息')
), { label: '注入' }), `${ctx.injected.length} 条注入`)

// 落盘校验：host 的 onInner 真的写了 store
check('消息落在 peer.sqlite3 的 messages 表', readInbox(storeA).some((entry) => entry.text === '从对端来的消息'))
storeA.close()

// 宿主的 store / relay 还开着（没有 stop 接口），Windows 上删不掉临时目录就算了
try {
  rmSync(root, { recursive: true, force: true })
} catch {
  /* 临时目录留给系统清理 */
}

console.log()
if (fail === 0) {
  console.log(`全部通过 ✅（${pass} 项）`)
  console.log('⚠️ 假 ctx 只证明"工具定义与执行体接上了"；DSH 真实注册契约/真 WebSocket 由联调覆盖。')
  process.exit(0)
}
console.log(`有失败 ❌（${pass} 通过 / ${fail} 失败）`)
process.exit(1)
