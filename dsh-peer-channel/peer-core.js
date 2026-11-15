/**
 * DSH ↔ DSH 对等通道 · 纯逻辑层（不认识 DSH，只认识对等协议）
 *
 * 和手机通道的分工一样：**这一层负责能测的东西** —— 身份文件、配对 HTTP 的形状、
 * 会话密钥推导、收件箱读写、给人看的文本。`host.js` 才碰 `ctx`。
 *
 * ## 复用了什么（**不重写协议**）
 *
 * | 能力 | 来自 |
 * |---|---|
 * | Ed25519 / X25519 生成、HKDF 会话密钥、AES-256-GCM | `./lib/crypto.js` |
 * | 设备 ID 推导（`dev_` + SHA-256 前 12 hex）、配对码规范化 | `./lib/pairing.js` |
 * | 内层消息白名单 | `./lib/protocol.js`（对等通道额外认 `dsh.peer.message`） |
 * | 落盘（outbox / seq / kv / messages） | `./lib/store.js` |
 *
 * ⚠️ 跨目录 import 是**故意**的：对等通道就是手机通道的同一条加密/队列实现，
 * 复制一份迟早会漂移（改一边忘一边，症状是"密码算得出、消息解不开"）。
 * 本包已把依赖的 crypto/protocol/relay/store 复制到 ./lib，**自包含**，
 * 不再依赖 study-kit 里的 `dsh-xiaoxing-phone`。
 *
 * ## 与手机通道的三处不同
 *
 * 1. 角色：`dsh` / `dsh`（手机是 `pc` / `android`）；
 * 2. 配对接口：`/v1/dsh/pair/*`（**独立关系**，不碰 PC↔手机）；
 * 3. 内层消息类型：`dsh.peer.message`，`d = { text, sentAt }`。
 *
 * ## 文件布局（全在 dataDir 下，**不进 git**）
 *
 * ```
 * identity.json   本机身份（含私钥，0600）—— 生成后不再变
 * peer.json       对端公钥 + 指纹（配对成功后才有）
 * pairing.json    进行中的配对码（拿到就写，成功即删）
 * peer.sqlite3    outbox / seq / kv / 收到的消息
 * ```
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  deriveSessionKey,
  generateDeviceKeys,
  keyFingerprint,
  pairingFingerprint,
} from './lib/crypto.js'
import { deviceIdFromSignPubkey, looksLikeCode, normalizeCode } from './lib/pairing.js'
import { validateInner } from './lib/protocol.js'
import { openStore } from './lib/store.js'

/** 设备角色（服务端 `devices.role` 已加 `dsh`）。 */
export const PEER_ROLE = 'dsh'

/** 内层消息类型：服务器不解密、不认识，只按 paired_with 投递。 */
export const PEER_MESSAGE_KIND = 'dsh.peer.message'

/** 单条正文上限（字符）。手机通道整帧上限 4 MB，这里远低于它，避免超长正文撑爆离线队列。 */
export const PEER_MAX_TEXT_CHARS = 32_000

/** seq 落盘键。手机通道是 `phone.seq`，这里分开，免得两条通道互相顶号。 */
export const PEER_SEQ_KEY = 'peer.seq'

/** DSH 配对三接口（服务端 `pair.go` 已实现，**不要走 `/v1/pair/*`**）。 */
export const PAIR_PATHS = {
  start: '/v1/dsh/pair/start',
  claim: '/v1/dsh/pair/claim',
  status: '/v1/dsh/pair/status',
}

/** dataDir 里的文件名。 */
export const FILES = {
  identity: 'identity.json',
  peer: 'peer.json',
  pairing: 'pairing.json',
  db: 'peer.sqlite3',
}

/** 默认落盘目录（本机；**不写 git、不传服务器**）。 */
export const DEFAULT_DATA_DIR = 'D:\\dsh-study\\peer-channel'

// ── 地址换算 ────────────────────────────────────────────────────────

/**
 * 配对接口用的是 HTTP；配置里给的是中继的 wss 地址。这里两向换算。
 *
 * `wss://host/v1/ws` → `https://host`；
 * `https://host` → `wss://host/v1/ws`。
 */
export function httpBaseOf(serverUrl) {
  const raw = String(serverUrl ?? '').trim()
  if (!raw) throw new Error('缺 serverUrl（形如 wss://host/v1/ws）')
  let base = raw.replace(/\/+$/, '')
  base = base.replace(/\/v1\/ws$/i, '').replace(/\/v1$/i, '')
  base = base.replace(/^ws(s?):\/\//i, 'http$1://')
  if (!/^https?:\/\//i.test(base)) {
    throw new Error(`serverUrl 既不像是 ws(s) 也不像是 http(s)：${raw}`)
  }
  return base.replace(/\/+$/, '')
}

/** `https://host` / `http://host/v1` → `wss://host/v1/ws`。已经是 ws 地址就只补路径。 */
export function wsUrlOf(serverUrl) {
  const raw = String(serverUrl ?? '').trim()
  if (!raw) throw new Error('缺 serverUrl（形如 wss://host/v1/ws）')
  let base = raw.replace(/\/+$/, '').replace(/^http(s?):\/\//i, 'ws$1://')
  if (!/^wss?:\/\//i.test(base)) {
    throw new Error(`serverUrl 换算不出 ws 地址：${raw}`)
  }
  if (!/\/v1\/ws$/i.test(base)) base = `${base.replace(/\/v1$/i, '')}/v1/ws`
  return base
}

// ── 落盘小工具 ──────────────────────────────────────────────────────

/** dataDir 下各文件的绝对路径。 */
export function pathsOf(dataDir = DEFAULT_DATA_DIR) {
  const dir = String(dataDir ?? '').trim()
  if (!dir) throw new Error('缺 dataDir（身份/私钥放哪）')
  return {
    dir,
    identityFile: join(dir, FILES.identity),
    peerFile: join(dir, FILES.peer),
    pairingFile: join(dir, FILES.pairing),
    dbFile: join(dir, FILES.db),
  }
}

function readJsonFile(file) {
  if (!existsSync(file)) return null
  try {
    // BOM 容错：Windows 上手工改过的文件常带 BOM，JSON.parse 会直接炸
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function writeJsonFile(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  // 0600：私钥文件不给同机其他用户读
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return file
}

// ── 身份（本机密钥对）──────────────────────────────────────────────

/** 本机身份；文件不存在 / 不完整时返回 null。 */
export function loadIdentity(dataDir = DEFAULT_DATA_DIR) {
  const identity = readJsonFile(pathsOf(dataDir).identityFile)
  if (!identity) return null
  if (!identity.deviceId || !identity.signPrivateKey || !identity.ecdhPrivateKey) return null
  return identity
}

/** 写身份（校验必备字段，避免把半截文件写进正式目录）。 */
export function saveIdentity(dataDir, identity) {
  if (!identity?.deviceId) throw new Error('saveIdentity 缺 deviceId')
  for (const field of ['signPublicKey', 'signPrivateKey', 'ecdhPublicKey', 'ecdhPrivateKey']) {
    if (!identity[field]) throw new Error(`saveIdentity 缺 ${field}`)
  }
  return writeJsonFile(pathsOf(dataDir).identityFile, identity)
}

/**
 * 读身份；没有就现生成一份并落盘。
 *
 * **配对失败也不能丢密钥** —— 重新生成会导致服务端 `UpsertDevice` 撞公钥冲突
 * （`device_conflict`），症状是"码拿到了，就是认领不了"。
 */
export function ensureIdentity({ dataDir = DEFAULT_DATA_DIR, serverUrl = '', deviceName = '', now = () => Date.now() } = {}) {
  const existing = loadIdentity(dataDir)
  if (existing) {
    let dirty = false
    if (serverUrl && existing.serverUrl !== serverUrl) {
      existing.serverUrl = serverUrl
      dirty = true
    }
    if (deviceName && existing.deviceName !== deviceName) {
      existing.deviceName = deviceName
      dirty = true
    }
    if (dirty) saveIdentity(dataDir, existing)
    return existing
  }

  const keys = generateDeviceKeys()
  const identity = {
    role: PEER_ROLE,
    deviceId: deviceIdFromSignPubkey(keys.sign.publicKey),
    signPublicKey: keys.sign.publicKey,
    signPrivateKey: keys.sign.privateKey,
    ecdhPublicKey: keys.ecdh.publicKey,
    ecdhPrivateKey: keys.ecdh.privateKey,
    deviceName: deviceName || PEER_ROLE,
    serverUrl: String(serverUrl ?? ''),
    createdAt: new Date(now()).toISOString(),
  }
  saveIdentity(dataDir, identity)
  return identity
}

// ── 对端（peer 公钥 + 指纹）────────────────────────────────────────

export function loadPeer(dataDir = DEFAULT_DATA_DIR) {
  const peer = readJsonFile(pathsOf(dataDir).peerFile)
  if (!peer?.peerEcdhPublicKey) return null
  return peer
}

/**
 * 把对端公钥落盘。
 *
 * **只验证算得出会话密钥，不把密钥本身写进文件** —— 和手机通道 `saveCreds` 同一口径：
 * 启动时重算，避免两份不一致。
 */
export function adoptPeer({ dataDir = DEFAULT_DATA_DIR, identity, peer, now = () => Date.now() } = {}) {
  if (!identity?.ecdhPrivateKey) throw new Error('adoptPeer 缺本机身份')
  if (!peer?.x25519Pubkey) throw new Error('对端没给 X25519 公钥，算不出会话密钥')

  // 公钥格式不对会在这里抛（x25519 SPKI DER 44 字节 / raw 32 字节）
  const sessionKey = deriveSessionKey(identity.ecdhPrivateKey, peer.x25519Pubkey)
  const record = {
    peerDeviceId: peer.deviceId ?? null,
    peerSignPublicKey: peer.signPubkey ?? null,
    peerEcdhPublicKey: peer.x25519Pubkey,
    pairedAt: new Date(now()).toISOString(),
    pairingFingerprint: pairingFingerprint(identity.ecdhPublicKey, peer.x25519Pubkey),
    keyFingerprint: keyFingerprint(sessionKey),
  }
  writeJsonFile(pathsOf(dataDir).peerFile, record)
  return record
}

/** 解绑（重新配对前清掉旧对端）。 */
export function clearPeer(dataDir = DEFAULT_DATA_DIR) {
  const { peerFile } = pathsOf(dataDir)
  if (!existsSync(peerFile)) return false
  writeJsonFile(peerFile, {})
  return true
}

// ── 进行中的配对码 ─────────────────────────────────────────────────

export function loadPairing(dataDir = DEFAULT_DATA_DIR) {
  const pairing = readJsonFile(pathsOf(dataDir).pairingFile)
  if (!pairing?.code) return null
  return pairing
}

export function savePairing(dataDir, pairing) {
  if (!pairing?.code) throw new Error('savePairing 缺 code')
  return writeJsonFile(pathsOf(dataDir).pairingFile, pairing)
}

export function clearPairing(dataDir = DEFAULT_DATA_DIR) {
  const { pairingFile } = pathsOf(dataDir)
  if (!existsSync(pairingFile)) return false
  writeJsonFile(pairingFile, {})
  return true
}

// ── 配对 HTTP ───────────────────────────────────────────────────────

/** `POST /v1/dsh/pair/start` 的请求体（字段名和服务端 `startPairReq` 一致）。 */
export function startPairingBody({ identity, deviceName = '' } = {}) {
  if (!identity) throw new Error('startPairingBody 缺 identity')
  return {
    device_id: identity.deviceId,
    sign_pubkey: identity.signPublicKey,
    x25519_pubkey: identity.ecdhPublicKey,
    device_name: String(deviceName || identity.deviceName || PEER_ROLE),
  }
}

/** `POST /v1/dsh/pair/claim` 的请求体（字段名和服务端 `claimReq` 一致）。 */
export function claimPairingBody({ identity, code, deviceName = '' } = {}) {
  if (!identity) throw new Error('claimPairingBody 缺 identity')
  return {
    code: normalizeCode(code),
    device_name: String(deviceName || identity.deviceName || PEER_ROLE),
    dev_sign_pubkey: identity.signPublicKey,
    pair_x25519_pubkey: identity.ecdhPublicKey,
  }
}

/** 从服务端响应里挑对端公钥；`peer` / `dsh` 两种字段名都认（和手机侧的容错口径一致）。 */
export function pickPeerFromResponse(json) {
  const raw = json?.peer ?? json?.dsh ?? null
  if (!raw) return null
  const pick = (...names) => {
    for (const name of names) {
      if (typeof raw[name] === 'string' && raw[name]) return raw[name]
    }
    return null
  }
  return {
    deviceId: raw.device_id ?? raw.deviceId ?? null,
    signPubkey: pick('sign_pubkey', 'signPubkey'),
    x25519Pubkey: pick('x25519_pubkey', 'x25519Pubkey', 'pair_x25519_pubkey'),
  }
}

async function httpJson(fetchImpl, url, { method = 'GET', token, body, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { ok: response.ok, status: response.status, text, json }
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`请求超时（${timeoutMs}ms）：${url}`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 发起 DSH 配对 → 8 位码。
 *
 * @param {object} options
 * @param {string} options.serverUrl wss://host/v1/ws（或 http(s) 基址）
 * @param {string} options.bootstrapToken 服务端 config.yaml 里的首次配对令牌（发起方必需）
 * @param {string} [options.deviceName]
 * @param {string} [options.dataDir]
 * @param {Function} [options.fetchImpl]
 * @returns {Promise<{code: string, deviceId: string, expiresInSec: number, httpBase: string}>}
 */
export async function startPairing({
  serverUrl,
  bootstrapToken,
  deviceName = '',
  dataDir = DEFAULT_DATA_DIR,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  now = () => Date.now(),
} = {}) {
  if (!bootstrapToken) throw new Error('缺首次配对令牌（服务端 config.yaml 里的 bootstrap token）')
  const httpBase = httpBaseOf(serverUrl)
  const identity = ensureIdentity({ dataDir, serverUrl, deviceName, now })

  const response = await httpJson(fetchImpl, `${httpBase}${PAIR_PATHS.start}`, {
    method: 'POST',
    token: bootstrapToken,
    body: startPairingBody({ identity, deviceName }),
    timeoutMs,
  })
  if (!response.ok) {
    throw new Error(`dsh/pair/start 失败：HTTP ${response.status} ${String(response.text ?? '').slice(0, 200)}`)
  }
  const code = normalizeCode(response.json?.code)
  if (!looksLikeCode(code)) {
    throw new Error(`服务端给的配对码不合法：${JSON.stringify(response.json?.code)}`)
  }
  const expiresInSec = Number(response.json?.expires_in_sec) || 300
  // 服务端 `dshStart` 会 ClearDshPairing(本机) —— 本地也必须跟着解绑，
  // 否则 status 还显示"已配对"，send 却拿着旧会话密钥发，服务器只会回 not_paired。
  clearPeer(dataDir)
  savePairing(dataDir, {
    code,
    role: PEER_ROLE,
    deviceId: identity.deviceId,
    startedAt: now(),
    expiresInSec,
  })
  return { code, deviceId: identity.deviceId, expiresInSec, httpBase }
}

/**
 * 认领配对码（**被邀请方**）。服务器认领接口不校验 Bearer，因此不需要 bootstrap token。
 *
 * @param {string} [options.bootstrapToken] 兼容旧调用；可不传，传了也会带上
 * @returns {Promise<{peerDeviceId: string|null, pairingFingerprint: string, keyFingerprint: string, peer: object}>}
 */
export async function claimPairing({
  serverUrl,
  bootstrapToken,
  code,
  deviceName = '',
  dataDir = DEFAULT_DATA_DIR,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  now = () => Date.now(),
} = {}) {
  if (!looksLikeCode(code)) throw new Error(`配对码不合法：${JSON.stringify(code)}（8 位，去掉 0/O/1/I/L）`)
  const httpBase = httpBaseOf(serverUrl)
  const identity = ensureIdentity({ dataDir, serverUrl, deviceName, now })

  const response = await httpJson(fetchImpl, `${httpBase}${PAIR_PATHS.claim}`, {
    method: 'POST',
    token: bootstrapToken || undefined,
    body: claimPairingBody({ identity, code, deviceName }),
    timeoutMs,
  })
  if (!response.ok) {
    throw new Error(`dsh/pair/claim 失败：HTTP ${response.status} ${String(response.text ?? '').slice(0, 200)}`)
  }
  const peer = pickPeerFromResponse(response.json)
  if (!peer?.x25519Pubkey) throw new Error('认领成功但服务端没返回对端 X25519 公钥 —— 无法建立 E2E')
  const record = adoptPeer({ dataDir, identity, peer, now })
  clearPairing(dataDir)
  return { ...record, peer }
}

/**
 * 查配对状态（**发起方**轮询；`claimed` 时把对端公钥落盘）。
 *
 * @returns {Promise<{status: 'pending'|'claimed'|'expired'|'unknown', peer: object|null, record: object|null}>}
 */
export async function fetchPairStatus({
  serverUrl,
  bootstrapToken,
  code,
  dataDir = DEFAULT_DATA_DIR,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  now = () => Date.now(),
} = {}) {
  if (!bootstrapToken) throw new Error('缺首次配对令牌（服务端 config.yaml 里的 bootstrap token）')
  const httpBase = httpBaseOf(serverUrl)
  const response = await httpJson(
    fetchImpl,
    `${httpBase}${PAIR_PATHS.status}?code=${encodeURIComponent(normalizeCode(code))}`,
    { method: 'GET', token: bootstrapToken, timeoutMs },
  )
  if (!response.ok) throw new Error(`dsh/pair/status 失败：HTTP ${response.status}`)

  const status = String(response.json?.status ?? 'unknown')
  const peer = pickPeerFromResponse(response.json)
  let record = null
  if (status === 'claimed' && peer?.x25519Pubkey) {
    const identity = loadIdentity(dataDir)
    if (identity) {
      record = adoptPeer({ dataDir, identity, peer, now })
      clearPairing(dataDir)
    }
  }
  return { status, peer, record }
}

/**
 * `dsh_peer_status` 用：本地有未完成的配对码就顺手查一次服务器。
 *
 * 发起方**没有单独的 pair-poll 工具**（工具面就 5 个），所以配对靠这条收尾：
 * 对方认领后，发起方下一次 `dsh_peer_status` 就能拿到对端公钥。
 */
export async function refreshPendingPairing({
  dataDir = DEFAULT_DATA_DIR,
  serverUrl = '',
  bootstrapToken = '',
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const pairing = loadPairing(dataDir)
  if (!pairing?.code) return { status: 'idle', pairing: null, record: null }
  const identity = loadIdentity(dataDir)
  const effectiveServer = serverUrl || identity?.serverUrl || ''
  if (!bootstrapToken || !effectiveServer) {
    return { status: 'pending_offline', pairing, record: null, reason: '缺 serverUrl 或 bootstrapToken，查不了服务器' }
  }
  const result = await fetchPairStatus({ serverUrl: effectiveServer, bootstrapToken, code: pairing.code, dataDir, fetchImpl, now })
  if (result.status === 'expired') {
    // 过期码留着没意义，清掉；单人可重来
    clearPairing(dataDir)
  }
  return { ...result, pairing }
}

// ── 内层消息 ────────────────────────────────────────────────────────

/**
 * 对等通道的内层消息校验器。
 *
 * **只额外认 `dsh.peer.message`**，其余类型交给手机通道的白名单 ——
 * 别在仓库里维护两套"哪些内层类型合法"。
 */
export function validatePeerInner(inner) {
  if (inner && typeof inner === 'object' && inner.k === PEER_MESSAGE_KIND) {
    const d = inner.d
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      return { ok: false, code: 'bad_frame', detail: 'dsh.peer.message 的 d 必须是对象' }
    }
    if (typeof d.text !== 'string' || !d.text.trim()) {
      return { ok: false, code: 'bad_frame', detail: 'dsh.peer.message 缺 d.text（非空字符串）' }
    }
    if (d.text.length > PEER_MAX_TEXT_CHARS) {
      return {
        ok: false,
        code: 'bad_frame',
        detail: `dsh.peer.message 正文 ${d.text.length} 字，超过上限 ${PEER_MAX_TEXT_CHARS}`,
      }
    }
    if (d.sentAt !== undefined && !Number.isFinite(d.sentAt)) {
      return { ok: false, code: 'bad_frame', detail: 'dsh.peer.message 的 d.sentAt 必须是毫秒时间戳' }
    }
    return { ok: true }
  }
  return validateInner(inner)
}

/** 组装一条对等消息（`dsh_peer_send` 用）。 */
export function makePeerMessage(text, { sentAt = Date.now() } = {}) {
  const body = String(text ?? '')
  if (!body.trim()) throw new Error('消息正文不能为空')
  if (body.length > PEER_MAX_TEXT_CHARS) throw new Error(`消息正文 ${body.length} 字，超过上限 ${PEER_MAX_TEXT_CHARS}`)
  return { k: PEER_MESSAGE_KIND, d: { text: body, sentAt: Number(sentAt) } }
}

// ── 收件箱（复用手机通道 messages 表）──────────────────────────────

/** 打开对等通道的落盘库（outbox / seq / kv / messages）。 */
export function openPeerStore(dataDir = DEFAULT_DATA_DIR) {
  const { dbFile } = pathsOf(dataDir)
  mkdirSync(dirname(dbFile), { recursive: true })
  return openStore(dbFile)
}

/**
 * 把收到的内层消息落盘。
 *
 * **用信封 id 当消息主键**：`messages` 表的 PK 冲突是 `DO NOTHING`，
 * 所以重连重投 / 进程重启后补投都不会写出重复的两条
 * （relay 的 `SeenWindow` 只在内存里，重启会丢）。
 *
 * @returns {boolean} 是否真的新插入
 */
export function recordInbound(store, inner, { envelopeId = '', peerDeviceId = '', now = () => Date.now() } = {}) {
  if (!store) throw new Error('recordInbound 缺 store')
  const verdict = validatePeerInner(inner)
  if (!verdict.ok) throw new Error(`收到不合法的对等消息：${verdict.detail}`)
  if (inner.k !== PEER_MESSAGE_KIND) return false

  const d = inner.d
  const id = String(envelopeId || `peer-in-${now()}-${Math.random().toString(16).slice(2, 10)}`)
  return store.putMessage({
    id,
    direction: 'in',
    kind: PEER_MESSAGE_KIND,
    text: String(d.text),
    ts: Number(d.sentAt) || now(),
    raw: { from: peerDeviceId || null, envelopeId: id, sentAt: d.sentAt ?? null },
  })
}

/**
 * 读最近收到的消息。
 *
 * @param {object} store openPeerStore() 的结果
 * @param {{limit?: number, hours?: number, now?: () => number}} [options]
 *        `hours=0` = 不限时间（全历史里最近 limit 条）
 */
export function readInbox(store, { limit = 20, hours = 0, now = () => Date.now() } = {}) {
  if (!store) throw new Error('readInbox 缺 store')
  const cap = Math.min(Math.max(1, Number(limit) || 20), 200)
  const since = Number(hours) > 0 ? now() - Number(hours) * 3600_000 : 0
  return store
    .listMessages({ since, limit: cap, direction: 'in' })
    .map((row) => ({ id: row.id, text: row.text ?? '', ts: row.ts, receivedAt: row.receivedAt }))
}

// ── 给人 / 给模型的文本 ─────────────────────────────────────────────

/** 本地时间 `YYYY-MM-DD HH:mm:ss`（别用 UTC：用户看到的时间必须是他的表）。 */
export function formatLocalTime(ts) {
  const date = new Date(Number(ts))
  if (!Number.isFinite(date.getTime())) return '(时间不明)'
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

function oneLine(text, maxChars = 500) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat
}

/** 收件箱文本。 */
export function formatInbox(entries) {
  if (!Array.isArray(entries) || !entries.length) return '收件箱是空的（还没收到过对端消息）'
  const lines = entries.map(
    (entry, index) => `${index + 1}. ${formatLocalTime(entry.ts)}  ${oneLine(entry.text)}`,
  )
  return `最近 ${entries.length} 条对端消息（新 → 旧）：\n${lines.join('\n')}`
}

/**
 * `dsh_peer_status` 的正文。
 *
 * @param {object} state
 * @param {object|null} state.identity
 * @param {object|null} state.peer
 * @param {object|null} state.pairing 进行中的配对码（loadPairing）
 * @param {{state?: string, online?: boolean}|null} state.relay
 * @param {number} state.outbox 待发条数
 * @param {number} state.inbox 已收条数
 * @param {string} state.serverUrl
 */
export function composeStatus({ identity = null, peer = null, pairing = null, relay = null, outbox = 0, inbox = 0, serverUrl = '' } = {}) {
  const lines = ['DSH 对等通道状态']
  if (!identity) {
    lines.push('· 身份：**还没有**（第一次 dsh_peer_pair_start / dsh_peer_pair_claim 时自动生成）')
  } else {
    lines.push(`· 身份：${identity.deviceId}${identity.deviceName ? `（${identity.deviceName}）` : ''}`)
  }
  lines.push(`· 服务器：${serverUrl || identity?.serverUrl || '**未配置**'}`)
  if (peer) {
    lines.push(`· 配对：已配对 ↔ ${peer.peerDeviceId ?? '(对端未报 id)'}`)
    if (peer.pairingFingerprint) lines.push(`· 指纹：${peer.pairingFingerprint}（两端应一致，可人工核对）`)
    if (peer.keyFingerprint) lines.push(`· 会话密钥：已就绪（${peer.keyFingerprint}）`)
    if (peer.pairedAt) lines.push(`· 配对时间：${formatLocalTime(Date.parse(peer.pairedAt))}`)
  } else {
    lines.push('· 配对：**未配对**（发起：dsh_peer_pair_start；被邀请：dsh_peer_pair_claim）')
  }
  if (pairing?.code) {
    lines.push(`· 进行中的配对码：${pairing.code}（${Math.round((Number(pairing.expiresInSec) || 300) / 60)} 分钟内有效，等对端认领）`)
  }
  const relayState = relay?.state ?? 'idle'
  lines.push(`· 连接：${relayState}${relay?.online ? '（在线）' : '（离线 —— 消息会进 outbox，重连后补投）'}`)
  lines.push(`· 待发（outbox）：${Number(outbox) || 0} 条`)
  lines.push(`· 已收（inbox）：${Number(inbox) || 0} 条`)
  return lines.join('\n')
}
