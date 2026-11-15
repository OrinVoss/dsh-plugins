#!/usr/bin/env node
/**
 * DSH 对等通道 · 配对接口自检（mock fetch，**不需要真服务器**）
 *
 * 验的是「我们发出去的 HTTP 长什么样」和「服务器回来的东西怎么落盘」：
 *
 *   - 地址换算：wss://host/v1/ws ↔ https://host
 *   - `/v1/dsh/pair/start`：方法 / Bearer / content-type / 四个字段 / SPKI DER 44 字节
 *   - `/v1/dsh/pair/claim`：契约字段名（code / dev_sign_pubkey / pair_x25519_pubkey）
 *   - `/v1/dsh/pair/status?code=`：GET + 三种状态 + claimed 时落盘对端公钥
 *   - 身份：失败也不换密钥（同一个 dataDir 两次 start 必须同一个 device_id）
 *
 * ⚠️ 不覆盖：真 Go 服务器的行为、TLS、WSS 传输层。那是联调/服务端测试的事。
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { deriveSessionKey, generateDeviceKeys, keyFingerprint } from './lib/crypto.js'
import {
  adoptPeer,
  claimPairing,
  claimPairingBody,
  ensureIdentity,
  fetchPairStatus,
  formatInbox,
  formatLocalTime,
  httpBaseOf,
  loadIdentity,
  loadPairing,
  loadPeer,
  makePeerMessage,
  PAIR_PATHS,
  pathsOf,
  refreshPendingPairing,
  savePairing,
  startPairing,
  validatePeerInner,
  wsUrlOf,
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

/** 记录每一次 fetch 的 mock：responder(call) → { status, json }。 */
function mockFetch(responder) {
  const calls = []
  const impl = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : null,
    }
    calls.push(call)
    const reply = responder(call) ?? {}
    const status = reply.status ?? 200
    const json = reply.json ?? {}
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return JSON.stringify(json)
      },
    }
  }
  return { impl, calls }
}

const b64len = (s) => Buffer.from(String(s), 'base64').length
const derHex = (s) => Buffer.from(String(s), 'base64').toString('hex')

console.log('DSH 对等通道 · 配对接口自检（mock fetch）\n')

const root = mkdtempSync(join(tmpdir(), 'dsh-peer-pair-'))
const dataDir = join(root, 'peer')
const SERVER_WS = 'wss://relay.example.test/v1/ws'
const SERVER_HTTP = 'https://relay.example.test'
const TOKEN = 'tok-secret'

// ── 1. 地址换算 ────────────────────────────────────────────────────
check('wss + /v1/ws → https 基址', httpBaseOf(SERVER_WS) === SERVER_HTTP, httpBaseOf(SERVER_WS))
check('已给 https 基址不再动', httpBaseOf(SERVER_HTTP) === SERVER_HTTP)
check('ws://ip:port/v1/ws → http 基址', httpBaseOf('ws://127.0.0.1:8080/v1/ws') === 'http://127.0.0.1:8080')
check('https 基址 → wss + /v1/ws', wsUrlOf(SERVER_HTTP) === SERVER_WS, wsUrlOf(SERVER_HTTP))
check('wss + /v1/ws 原样', wsUrlOf(SERVER_WS) === SERVER_WS)
check('http://ip:port/v1 → ws + /v1/ws', wsUrlOf('http://127.0.0.1:9000/v1') === 'ws://127.0.0.1:9000/v1/ws')
check('空 serverUrl 会报错（不静默连错地方）', (() => {
  try {
    httpBaseOf('')
    return false
  } catch {
    return true
  }
})())

// ── 2. start：请求形状 ────────────────────────────────────────────
{
  const mock = mockFetch(() => ({ json: { ok: true, code: 'abcd2345', expires_in_sec: 300 } }))
  const result = await startPairing({
    serverUrl: SERVER_WS,
    bootstrapToken: TOKEN,
    deviceName: 'dsh-alpha',
    dataDir,
    fetchImpl: mock.impl,
  })

  check('start 只发一次请求', mock.calls.length === 1, `${mock.calls.length} 次`)
  const call = mock.calls[0]
  check('start 打到 /v1/dsh/pair/start（**不是** /v1/pair/start）', call.url === `${SERVER_HTTP}${PAIR_PATHS.start}`, call.url)
  check('start 用 POST', call.method === 'POST')
  check('start 带 Bearer token', call.headers.authorization === `Bearer ${TOKEN}`, call.headers.authorization)
  check('start 声明 JSON', call.headers['content-type'] === 'application/json')

  const identity = loadIdentity(dataDir)
  check('本地生成了身份', Boolean(identity?.deviceId), identity?.deviceId)
  check('start 请求体字段齐全', ['device_id', 'sign_pubkey', 'x25519_pubkey', 'device_name'].every((k) => k in call.body), Object.keys(call.body).join(','))
  check('device_id 与本地身份一致', call.body.device_id === identity.deviceId)
  check('device_name 透传', call.body.device_name === 'dsh-alpha', call.body.device_name)
  check('sign_pubkey 是 SPKI DER（44 字节）', b64len(call.body.sign_pubkey) === 44, `${b64len(call.body.sign_pubkey)}B`)
  check('x25519_pubkey 是 SPKI DER（44 字节）', b64len(call.body.x25519_pubkey) === 44, `${b64len(call.body.x25519_pubkey)}B`)
  check('Ed25519 DER 前缀正确', derHex(call.body.sign_pubkey).startsWith('302a300506032b6570'))
  check('X25519 DER 前缀正确', derHex(call.body.x25519_pubkey).startsWith('302a300506032b656e'))

  // deviceId 必须和服务端 keys.DeviceIDFromSignPubkey 同规则：裸 32B 的 SHA-256 前 12 hex
  const rawSign = Buffer.from(call.body.sign_pubkey, 'base64').subarray(-32)
  const expectedId = `dev_${createHash('sha256').update(rawSign).digest('hex').slice(0, 12)}`
  check('device_id = dev_ + sha256(raw 32B) 前 12 hex', identity.deviceId === expectedId, `${identity.deviceId} vs ${expectedId}`)

  check('配对码规范成大写', result.code === 'ABCD2345', result.code)
  check('有效期透传', result.expiresInSec === 300)
  check('配对码落盘（pairing.json）', loadPairing(dataDir)?.code === 'ABCD2345')
  check('identity.json 里有私钥（且是 0600）', (() => {
    const raw = readFileSync(pathsOf(dataDir).identityFile, 'utf8')
    const mode = statSync(pathsOf(dataDir).identityFile).mode & 0o777
    return raw.includes('signPrivateKey') && raw.includes('ecdhPrivateKey') && (process.platform === 'win32' || mode === 0o600)
  })())

  // 第二次 start 必须复用同一副密钥（换密钥会让服务端 device_conflict）
  const before = identity.deviceId
  // 先假装已经配过一个对端：新的 start 会把它解绑（服务端 dshStart 也解绑）
  const oldPeerKeys = generateDeviceKeys()
  adoptPeer({
    dataDir,
    identity,
    peer: { deviceId: 'dev_old_peer', signPubkey: oldPeerKeys.sign.publicKey, x25519Pubkey: oldPeerKeys.ecdh.publicKey },
  })
  check('（前置）本地已有旧对端', loadPeer(dataDir)?.peerDeviceId === 'dev_old_peer')

  const mock2 = mockFetch(() => ({ json: { ok: true, code: 'WXYZ2345', expires_in_sec: 300 } }))
  await startPairing({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, deviceName: 'dsh-alpha', dataDir, fetchImpl: mock2.impl })
  check('重复 start 复用同一 device_id（不会换密钥）', loadIdentity(dataDir).deviceId === before)
  check('重复 start 覆写活码（一次只有一个）', loadPairing(dataDir)?.code === 'WXYZ2345')
  check('发起新配对会解绑本地旧对端（服务端也解绑了）', loadPeer(dataDir) === null)
}

// ── 3. start：错误路径 ────────────────────────────────────────────
{
  const noToken = mockFetch(() => ({ json: {} }))
  let threw = ''
  try {
    await startPairing({ serverUrl: SERVER_WS, bootstrapToken: '', dataDir, fetchImpl: noToken.impl })
  } catch (error) {
    threw = error.message
  }
  check('缺 bootstrapToken 直接报错（不发请求）', threw.includes('配对令牌') && noToken.calls.length === 0, threw)

  const badCode = mockFetch(() => ({ json: { ok: true, code: '1234' } }))
  threw = ''
  try {
    await startPairing({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, dataDir, fetchImpl: badCode.impl })
  } catch (error) {
    threw = error.message
  }
  check('服务端给坏码 → 报错不落盘', threw.includes('配对码不合法'), threw)

  const denied = mockFetch(() => ({ status: 401, json: { ok: false, error: 'bad_token' } }))
  threw = ''
  try {
    await startPairing({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, dataDir, fetchImpl: denied.impl })
  } catch (error) {
    threw = error.message
  }
  check('HTTP 401 → 错误里带状态码', threw.includes('401'), threw)
}

// ── 4. claim：请求形状 + 落盘 ─────────────────────────────────────
{
  const peerDir = join(root, 'peer-b')
  const peerKeys = generateDeviceKeys()
  const mock = mockFetch(() => ({
    json: {
      ok: true,
      peer: {
        device_id: 'dev_peer_alpha',
        sign_pubkey: peerKeys.sign.publicKey,
        x25519_pubkey: peerKeys.ecdh.publicKey,
      },
    },
  }))

  const record = await claimPairing({
    serverUrl: SERVER_WS,
    bootstrapToken: TOKEN,
    code: 'abcd-2345',
    deviceName: 'dsh-beta',
    dataDir: peerDir,
    fetchImpl: mock.impl,
  })

  const call = mock.calls[0]
  const identity = loadIdentity(peerDir)
  check('claim 打到 /v1/dsh/pair/claim', call.url === `${SERVER_HTTP}${PAIR_PATHS.claim}`, call.url)
  check('claim 用 POST + Bearer', call.method === 'POST' && call.headers.authorization === `Bearer ${TOKEN}`)
  check('claim 用服务端契约字段名', ['code', 'device_name', 'dev_sign_pubkey', 'pair_x25519_pubkey'].every((k) => k in call.body), Object.keys(call.body).join(','))
  check('claim 的 code 去掉连字符并大写', call.body.code === 'ABCD2345', call.body.code)
  check('claim 的 dev_sign_pubkey 是本机 SPKI DER', call.body.dev_sign_pubkey === identity.signPublicKey && b64len(call.body.dev_sign_pubkey) === 44)
  check('claim 的 pair_x25519_pubkey 是本机 SPKI DER', call.body.pair_x25519_pubkey === identity.ecdhPublicKey && b64len(call.body.pair_x25519_pubkey) === 44)

  check('对端设备 ID 落盘', record.peerDeviceId === 'dev_peer_alpha', record.peerDeviceId)
  check('对端 X25519 公钥落盘', loadPeer(peerDir)?.peerEcdhPublicKey === peerKeys.ecdh.publicKey)
  check('配对指纹形如 123 456', /^\d{3} \d{3}$/.test(record.pairingFingerprint), record.pairingFingerprint)
  check('配对码已核销（pairing.json 清掉）', loadPairing(peerDir) === null)

  // 两端各自算出的会话密钥必须一致（服务器从不参与）
  const mine = deriveSessionKey(identity.ecdhPrivateKey, peerKeys.ecdh.publicKey)
  const theirs = deriveSessionKey(peerKeys.ecdh.privateKey, identity.ecdhPublicKey)
  check('两端会话密钥一致', mine.equals(theirs))
  check('落盘的是密钥指纹，不是密钥本身', loadPeer(peerDir)?.keyFingerprint === keyFingerprint(mine) && !JSON.stringify(loadPeer(peerDir)).includes(mine.toString('base64')))

  // 坏码：本地先挡一次，不打服务器
  const badMock = mockFetch(() => ({ json: { ok: true } }))
  let threw = ''
  try {
    await claimPairing({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, code: '12', dataDir: peerDir, fetchImpl: badMock.impl })
  } catch (error) {
    threw = error.message
  }
  check('坏配对码本地就挡（不发请求）', threw.includes('配对码不合法') && badMock.calls.length === 0, threw)

  // 服务端没给对端公钥 → 必须报错，不能"配对成功但发不出消息"
  const noPeer = mockFetch(() => ({ json: { ok: true } }))
  threw = ''
  try {
    await claimPairing({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, code: 'ABCD2345', dataDir: peerDir, fetchImpl: noPeer.impl })
  } catch (error) {
    threw = error.message
  }
  check('响应里没有对端公钥 → 报错', threw.includes('X25519'), threw)

  // 被邀请方不应该需要 bootstrap token：服务器 claim 接口不校验
  const noTokenDir = join(root, 'peer-claim-no-token')
  const noTokenMock = mockFetch(() => ({
    json: {
      ok: true,
      peer: { device_id: 'dev_peer_nt', sign_pubkey: peerKeys.sign.publicKey, x25519_pubkey: peerKeys.ecdh.publicKey },
    },
  }))
  const noTokenRecord = await claimPairing({
    serverUrl: SERVER_WS,
    code: 'ABCD2345',
    dataDir: noTokenDir,
    fetchImpl: noTokenMock.impl,
  })
  check('claim 不传 bootstrapToken 也能完成', noTokenRecord.peerDeviceId === 'dev_peer_nt', noTokenRecord.peerDeviceId)
  check('claim 不传 token 时不发 Authorization', noTokenMock.calls[0].headers.authorization === undefined, JSON.stringify(noTokenMock.calls[0].headers))
}

// ── 5. status：三种状态 + claimed 落盘 ────────────────────────────
{
  const statusDir = join(root, 'peer-c')
  ensureIdentity({ dataDir: statusDir, serverUrl: SERVER_WS, deviceName: 'dsh-gamma' })
  const peerKeys = generateDeviceKeys()

  const pending = mockFetch(() => ({ json: { ok: true, status: 'pending' } }))
  const pendingResult = await fetchPairStatus({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, code: 'abcd2345', dataDir: statusDir, fetchImpl: pending.impl })
  check('status 用 GET', pending.calls[0].method === 'GET')
  check('status 带 ?code= 查询参数（大写）', pending.calls[0].url === `${SERVER_HTTP}${PAIR_PATHS.status}?code=ABCD2345`, pending.calls[0].url)
  check('status 带 Bearer', pending.calls[0].headers.authorization === `Bearer ${TOKEN}`)
  check('pending → 不落盘对端', pendingResult.status === 'pending' && loadPeer(statusDir) === null)

  const claimed = mockFetch(() => ({
    json: { ok: true, status: 'claimed', peer: { device_id: 'dev_peer_x', sign_pubkey: peerKeys.sign.publicKey, x25519_pubkey: peerKeys.ecdh.publicKey } },
  }))
  const claimedResult = await fetchPairStatus({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, code: 'ABCD2345', dataDir: statusDir, fetchImpl: claimed.impl })
  check('claimed → 发起方落盘对端公钥', claimedResult.status === 'claimed' && loadPeer(statusDir)?.peerDeviceId === 'dev_peer_x')
  check('claimed + record 带指纹', /^\d{3} \d{3}$/.test(claimedResult.record?.pairingFingerprint ?? ''))

  const expired = mockFetch(() => ({ json: { ok: true, status: 'expired' } }))
  const expiredResult = await fetchPairStatus({ serverUrl: SERVER_WS, bootstrapToken: TOKEN, code: 'ABCD2345', dataDir: statusDir, fetchImpl: expired.impl })
  check('expired 原样返回', expiredResult.status === 'expired')

  // 发起方靠 refreshPendingPairing 收尾
  const refreshDir = join(root, 'peer-d')
  ensureIdentity({ dataDir: refreshDir, serverUrl: SERVER_WS, deviceName: 'dsh-delta' })
  savePairing(refreshDir, { code: 'PQRS2345', deviceId: 'x', startedAt: Date.now(), expiresInSec: 300 })
  const refresh = mockFetch(() => ({
    json: { ok: true, status: 'claimed', peer: { device_id: 'dev_peer_y', sign_pubkey: peerKeys.sign.publicKey, x25519_pubkey: peerKeys.ecdh.publicKey } },
  }))
  const refreshed = await refreshPendingPairing({ dataDir: refreshDir, serverUrl: SERVER_WS, bootstrapToken: TOKEN, fetchImpl: refresh.impl })
  check('进行中的码被认领 → 自动落盘并清码', refreshed.status === 'claimed' && Boolean(loadPeer(refreshDir)) && loadPairing(refreshDir) === null)
  check('refresh 用的是本地那个码', refresh.calls[0].url.endsWith('?code=PQRS2345'))

  // 没有 token 时不可去打扰服务器，也不能把工具调用打崩
  savePairing(refreshDir, { code: 'PQRS2345', deviceId: 'x', startedAt: Date.now(), expiresInSec: 300 })
  const noTokenRefresh = await refreshPendingPairing({ dataDir: refreshDir, serverUrl: SERVER_WS, bootstrapToken: '' })
  check('没有 token 时 refresh 不炸，返回 pending_offline', noTokenRefresh.status === 'pending_offline')
}

// ── 6. 内层消息 + 文本格式 ────────────────────────────────────────
{
  check('认 dsh.peer.message', validatePeerInner({ k: 'dsh.peer.message', d: { text: '你好' } }).ok)
  check('空正文被拒', !validatePeerInner({ k: 'dsh.peer.message', d: { text: '  ' } }).ok)
  check('缺 d 被拒', !validatePeerInner({ k: 'dsh.peer.message' }).ok)
  check('sentAt 非数字被拒', !validatePeerInner({ k: 'dsh.peer.message', d: { text: 'x', sentAt: 'a' } }).ok)
  check('其余类型仍走手机通道白名单（chat.text 合法）', validatePeerInner({ k: 'chat.text', d: { text: 'x' } }).ok)
  check('不认识的 k 仍被拒（没有偷偷放宽）', !validatePeerInner({ k: 'dsh.unknown', d: {} }).ok)

  const message = makePeerMessage('一条中文消息', { sentAt: 1_700_000_000_000 })
  check('makePeerMessage 形状', message.k === 'dsh.peer.message' && message.d.text === '一条中文消息' && message.d.sentAt === 1_700_000_000_000)
  let threw = ''
  try {
    makePeerMessage('   ')
  } catch (error) {
    threw = error.message
  }
  check('makePeerMessage 拒绝空正文', threw.includes('不能为空'), threw)

  const local = formatLocalTime(Date.parse('2026-11-15T12:34:56+08:00'))
  check('时间是本地时间格式', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(local), local)
  check('收件箱文本带序号/时间/正文', formatInbox([{ ts: Date.parse('2026-11-15T12:34:56+08:00'), text: '在吗' }]).includes('1. 2026-11-15 12:34:56  在吗'))
  check('空收件箱有明确说法', formatInbox([]).includes('空的'))
}

// ── 7. claimPairingBody 纯函数（契约字段名单独锁一遍）─────────────
{
  const identity = { deviceId: 'dev_x', signPublicKey: 'SIGN', ecdhPublicKey: 'ECDH', deviceName: 'n' }
  const body = claimPairingBody({ identity, code: ' abcd-2345 ', deviceName: 'dsh-z' })
  check('claimPairingBody 只含服务端认的字段', Object.keys(body).sort().join(',') === 'code,dev_sign_pubkey,device_name,pair_x25519_pubkey', Object.keys(body).sort().join(','))
  check('claimPairingBody code 规范化', body.code === 'ABCD2345')
  check('claimPairingBody 设备名优先用参数', body.device_name === 'dsh-z')
}

rmSync(root, { recursive: true, force: true })

console.log()
if (fail === 0) {
  console.log(`全部通过 ✅（${pass} 项）`)
  console.log('⚠️ mock fetch 只证明请求形状 —— 真服务器的响应/错误码由联调和服务端测试覆盖。')
  process.exit(0)
}
console.log(`有失败 ❌（${pass} 通过 / ${fail} 失败）`)
process.exit(1)
