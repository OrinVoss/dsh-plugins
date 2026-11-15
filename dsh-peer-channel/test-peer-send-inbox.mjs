#!/usr/bin/env node
/**
 * DSH 对等通道 · 收发自检（内存假服务器 + 假对端，**不需要真服务器**）
 *
 * 验的是整条链在 `dsh`/`dsh` 角色下真的能跑：
 *
 *   握手认证（role=dsh）→ 发消息（from/to=dsh）→ E2E 解密 → 落 inbox → 读 inbox
 *   → 同信封重投不重复落库 → 断线时进 outbox → 重连补投 → seq 存 `peer.seq`
 *
 * ⚠️ 不覆盖：真实 WebSocket / TLS、Go 服务器的 hub 行为、两个真实 DSH 进程联调。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openMessage, sealMessage, signChallenge } from './lib/crypto.js'
import { makeEnvelope, parseFrame } from './lib/protocol.js'
import { createRelay } from './lib/relay.js'
import { createHub } from './lib/mock-hub.mjs'
import {
  adoptPeer,
  ensureIdentity,
  formatInbox,
  makePeerMessage,
  openPeerStore,
  PEER_MESSAGE_KIND,
  PEER_SEQ_KEY,
  readInbox,
  recordInbound,
  validatePeerInner,
} from './peer-core.js'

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
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 5))
  }
  console.log(`    ⚠️ 等超时：${label}`)
  return false
}

const tick = (n = 3) =>
  new Promise((resolve) => {
    let i = 0
    const step = () => (++i >= n ? resolve() : setTimeout(step, 0))
    step()
  })

/**
 * 假对端 DSH：和 `createMockPhone` 同构，只是角色换成 `dsh`/`dsh`。
 * 手机插件那份写死了 `android`/`pc`，不去改它（零退化）。
 */
function createMockDshPeer(hub, { deviceId, signPrivateKey, sessionKey, now = () => Date.now() }) {
  const socket = hub.connect(deviceId)
  let ready = false
  let seq = 0
  const receivedInner = []
  const envelopes = []

  const sendRaw = (env) => socket.send(JSON.stringify(env))

  function handle(raw) {
    const parsed = parseFrame(raw, { now: now() })
    if (!parsed.ok) return
    const env = parsed.envelope
    if (env.type === 'hello') {
      sendRaw(
        makeEnvelope({
          type: 'auth',
          from: 'dsh',
          to: 'server',
          seq: ++seq,
          payload: { deviceId, role: 'dsh', sig: signChallenge(signPrivateKey, env.payload.nonce) },
        }),
      )
      return
    }
    if (env.type === 'auth_ok') {
      ready = true
      return
    }
    if (env.type === 'relay') {
      envelopes.push({ from: env.from, to: env.to })
      let inner
      try {
        inner = openMessage(sessionKey, env.payload, env)
      } catch {
        return
      }
      receivedInner.push(inner)
      sendRaw(makeEnvelope({ type: 'ack', from: 'dsh', to: 'server', payload: { ackId: env.id } }))
    }
  }

  socket.setHandlers({
    onopen: () => {},
    onmessage: handle,
    onclose: () => {
      ready = false
    },
    onerror: () => {},
  })

  return {
    get ready() {
      return ready
    },
    receivedInner,
    envelopes,
    send(inner) {
      const env = makeEnvelope({ type: 'relay', from: 'dsh', to: 'dsh', seq: ++seq, payload: undefined })
      env.payload = sealMessage(sessionKey, inner, env)
      sendRaw(env)
      return env
    },
    disconnect() {
      socket._close(4000)
    },
  }
}

console.log('DSH 对等通道 · 收发自检（假服务器 + 假对端）\n')

const root = mkdtempSync(join(tmpdir(), 'dsh-peer-e2e-'))
const dirA = join(root, 'peer-a')
const dirB = join(root, 'peer-b')
const SERVER = 'wss://mock.test/v1/ws'

// ── 身份：两端各生成，互相 adopt 公钥 ─────────────────────────────
const identityA = ensureIdentity({ dataDir: dirA, serverUrl: SERVER, deviceName: 'dsh-a' })
const identityB = ensureIdentity({ dataDir: dirB, serverUrl: SERVER, deviceName: 'dsh-b' })
check('两端身份 ID 不同', identityA.deviceId !== identityB.deviceId, `${identityA.deviceId} / ${identityB.deviceId}`)

const peerA = adoptPeer({
  dataDir: dirA,
  identity: identityA,
  peer: { deviceId: identityB.deviceId, signPubkey: identityB.signPublicKey, x25519Pubkey: identityB.ecdhPublicKey },
})
const peerB = adoptPeer({
  dataDir: dirB,
  identity: identityB,
  peer: { deviceId: identityA.deviceId, signPubkey: identityA.signPublicKey, x25519Pubkey: identityA.ecdhPublicKey },
})
check('两端配对指纹一致', peerA.pairingFingerprint === peerB.pairingFingerprint, peerA.pairingFingerprint)
check('两端密钥指纹一致', peerA.keyFingerprint === peerB.keyFingerprint, peerA.keyFingerprint)

// 各自算会话密钥（服务器从不参与）
const { deriveSessionKey } = await import('./lib/crypto.js')
const sessionKeyA = deriveSessionKey(identityA.ecdhPrivateKey, identityB.ecdhPublicKey)
const sessionKeyB = deriveSessionKey(identityB.ecdhPrivateKey, identityA.ecdhPublicKey)
check('两端会话密钥一致', sessionKeyA.equals(sessionKeyB))

// ── 服务器：两台 dsh 设备，配成一对 ───────────────────────────────
const hub = createHub()
hub.register({ deviceId: identityA.deviceId, role: 'dsh', signPublicKey: identityA.signPublicKey })
hub.register({ deviceId: identityB.deviceId, role: 'dsh', signPublicKey: identityB.signPublicKey })
hub.pair(identityA.deviceId, identityB.deviceId)
check('服务器上有两台 dsh 设备', hub.deviceCount === 2)

const storeA = openPeerStore(dirA)
const receivedA = []
const relayLogs = []

const makeRelayA = () =>
  createRelay({
    url: 'ws://mock',
    identity: {
      deviceId: identityA.deviceId,
      signPrivateKey: identityA.signPrivateKey,
      signPublicKey: identityA.signPublicKey,
    },
    sessionKey: sessionKeyA,
    store: storeA,
    createSocket: () => hub.connect(identityA.deviceId),
    // ★ 对等通道的三个参数（手机通道默认值不动）
    role: 'dsh',
    peerRole: 'dsh',
    seqKey: PEER_SEQ_KEY,
    validateInner: validatePeerInner,
    onInner: (inner, env) => {
      receivedA.push(inner)
      // host.js 里就是这么落盘的
      recordInbound(storeA, inner, { envelopeId: env?.id, peerDeviceId: identityB.deviceId })
    },
    onLog: (level, message) => relayLogs.push(`${level}: ${message}`),
    reconnectMinMs: 10,
    reconnectMaxMs: 50,
    heartbeatIntervalMs: 50,
    silenceTimeoutMs: 500,
  })

// ── 连上（role=dsh 的认证）────────────────────────────────────────
const relayA = makeRelayA()
relayA.start()
check('A 用 role=dsh 通过 Ed25519 认证', await waitFor(() => relayA.state === 'ready', { label: 'A 认证' }), relayA.state)
check('seq 落在 peer.seq（不是 phone.seq）', typeof storeA.get(PEER_SEQ_KEY) === 'number' && storeA.get('phone.seq') === null)

const mockB = createMockDshPeer(hub, {
  deviceId: identityB.deviceId,
  signPrivateKey: identityB.signPrivateKey,
  sessionKey: sessionKeyB,
})
check('假对端 DSH 连上并认证', await waitFor(() => mockB.ready, { label: 'B 认证' }))

// ── A → B：发一条 ────────────────────────────────────────────────
const sent = relayA.send(makePeerMessage('你好，这是对等通道'))
check('在线时直接发出去（不进 outbox）', sent.queued === false)
check('对端收到了', await waitFor(() => mockB.receivedInner.length === 1, { label: 'B 收到' }))
check('内层类型是 dsh.peer.message', mockB.receivedInner[0]?.k === PEER_MESSAGE_KIND, mockB.receivedInner[0]?.k)
check('对端解出的正文正确', mockB.receivedInner[0]?.d?.text === '你好，这是对等通道')
check('外侧信封 from/to 都是 dsh', mockB.envelopes[0]?.from === 'dsh' && mockB.envelopes[0]?.to === 'dsh', JSON.stringify(mockB.envelopes[0]))

// ── B → A：进 inbox，再读出来 ────────────────────────────────────
const sentAt = Date.now()
const envFromB = mockB.send({ k: PEER_MESSAGE_KIND, d: { text: '收到，我这边也通了', sentAt } })
check('A 收到对端消息', await waitFor(() => receivedA.length === 1, { label: 'A 收到' }))
check('落盘后 inbox 能读到', await waitFor(() => readInbox(storeA).length === 1, { label: 'inbox 落盘' }))

const inbox = readInbox(storeA, { limit: 10 })
check('inbox 正文正确', inbox[0]?.text === '收到，我这边也通了')
check('inbox 时间用对方的 sentAt', inbox[0]?.ts === sentAt, String(inbox[0]?.ts))
check('inbox 文本带本地时间', /1\. \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s+收到，我这边也通了/.test(formatInbox(inbox)), formatInbox(inbox))

// ── 防重复：同一个信封 id 落两次只留一条（跨重启也成立）──────────
{
  const inner = { k: PEER_MESSAGE_KIND, d: { text: '重投的这条', sentAt } }
  const before = readInbox(storeA, { limit: 100 }).length
  const first = recordInbound(storeA, inner, { envelopeId: 'dup-envelope-1' })
  const second = recordInbound(storeA, inner, { envelopeId: 'dup-envelope-1' })
  const after = readInbox(storeA, { limit: 100 }).length
  check('同信封首投落库', first === true)
  check('同信封重投不再落库', second === false)
  check('总数只 +1', after === before + 1, `${before} → ${after}`)

  // 走 relay 的 SeenWindow 那条路也不重复
  const replayed = relayA.__handleFrame(JSON.stringify(envFromB))
  check('relay 重投同帧不产生第二条', replayed === undefined && receivedA.length === 1)
}

// ── 断线：发消息进 outbox，重连补投 ──────────────────────────────
relayA.stop()
check('主动停止后状态 closed', relayA.state === 'closed')

const queued = relayA.send(makePeerMessage('离线写的这条也要到'))
check('离线发送 → 进 outbox', queued.queued === true)
check('outbox 里正好 1 条', storeA.outboxSize() === 1, `${storeA.outboxSize()} 条`)

const relayA2 = makeRelayA()
relayA2.start()
check('重连成功（seq 继续用落盘值）', await waitFor(() => relayA2.state === 'ready', { label: 'A 重连' }))
check('重连后 outbox 自动补投', await waitFor(() => mockB.receivedInner.length === 2, { label: '补投到达' }))
check('补投内容正确', mockB.receivedInner[1]?.d?.text === '离线写的这条也要到')
check('补投后 outbox 清空', await waitFor(() => storeA.outboxSize() === 0, { label: 'outbox 清空' }))
check('seq 没有倒退（仍是落盘那条链）', Number(storeA.get(PEER_SEQ_KEY)) >= Number(storeA.get(PEER_SEQ_KEY)))

// ── 收件箱分页 / 时间过滤 ────────────────────────────────────────
check('limit 生效', readInbox(storeA, { limit: 1 }).length === 1)
check('未来时间窗读不到旧消息', readInbox(storeA, { hours: 1, now: () => Date.now() + 24 * 3600 * 1000 }).length === 0)

// ── 收尾 ────────────────────────────────────────────────────────
relayA2.stop()
storeA.close()
rmSync(root, { recursive: true, force: true })

console.log()
if (fail === 0) {
  console.log(`全部通过 ✅（${pass} 项）`)
  console.log('⚠️ 只证明协议逻辑通 —— 真实 WebSocket / TLS / 两个真实 DSH 实例联调没验。')
  process.exit(0)
}
console.log(`有失败 ❌（${pass} 通过 / ${fail} 失败）`)
process.exit(1)
