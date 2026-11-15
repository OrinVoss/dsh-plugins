/**
 * 手机通道 · 配对（PC 侧）
 *
 * ## 一次配对的完整时序
 *
 * ```
 * ① PC：POST /v1/pair/start   （带首次配对令牌）
 *      body: { device_id, sign_pubkey, x25519_pubkey }
 *      → { ok, code:"ABCD2345", expires_in_sec }
 *
 * ② 手机上输这 8 位码（或扫二维码）
 *      POST /v1/pair/claim
 *      body: { code, device_name, dev_sign_pubkey, pair_x25519_pubkey }
 *      → { ok, pc:{ device_id, sign_pubkey, x25519_pubkey } }
 *      （**这个响应结构由 Android 实现方定，已对齐**）
 *
 * ③ PC：GET /v1/pair/status?code=ABCD2345
 *      → { ok, status:"claimed", phone:{ device_id, sign_pubkey, x25519_pubkey } }
 *
 * ④ PC 本地算会话密钥（**服务器从不参与密钥协商，也永远看不到它**）：
 *      shared = X25519(pc_x25519_priv, phone_x25519_pub)
 *      e2e_key = HKDF-SHA256(shared, salt="xiaoxing-phone-v1", info="msg")
 *    → 写 device.json
 * ```
 *
 * ## 为什么配对码要短（8 位）且 5 分钟过期
 *
 * 它是**一次性人肉信道**（从电脑屏幕看到手机屏幕上）。太长没人愿意输，
 * 不过期则被偷看到的码可以事后冒用。8 位大小写不敏感字母数字 ≈ 40 位熵，
 * 加上 3 次失败锁 10 分钟，够挡在线爆破。
 *
 * ## 这个模块可以被测
 *
 * 所有网络调用走注入的 `fetchImpl`，所以 `test-pairing.mjs` 用本地 http 服务
 * 就能跑完整时序，**不需要真的 Go 服务器**。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { deriveSessionKey, generateDeviceKeys, keyFingerprint, pairingFingerprint } from './crypto.js'

/** 配对码格式（服务端生成，这里只做校验）。 */
export const CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/

/**
 * 从 Ed25519 公钥（base64 SPKI DER）推导设备 ID。
 *
 * ⚠️ **这里踩过一个坑（2026-10-22）**：原来是
 *
 *     `dev_${base64解码后的前 8 字节 hex}`
 *
 * 而 Ed25519 的 SPKI DER 前缀是**固定常量** `302a300506032b65`（`30 2a 30 05 06 03 2b 65 70`）
 * —— 于是**每台电脑都得到同一个 deviceId**，服务器上必然撞车。
 *
 * 撞车的后果很隐蔽：服务器 `UpsertDevice` 撞车时**不更新公钥**
 * （`if 公钥不同 { return ErrConflict }`），而 `pair.go` 只打了条警告没覆盖，
 * 于是服务器一直用**第一次注册的旧公钥**验签 → WSS 认证永远 `bad_sig`。
 * 症状是"配对成功、连得上、就是认证失败"，很难往 deviceId 上想。
 *
 * 现在用**和服务器 `keys.DeviceIDFromSignPubkey` 完全相同的规则**：
 * 裸 32 字节公钥的 SHA-256，取十六进制前 12 位。这样：
 *   ① 每把密钥得到唯一 ID；
 *   ② 就算服务器改成"自己推导"，两边算出来也一样。
 */
export function deviceIdFromSignPubkey(signPubkeyB64) {
  const der = Buffer.from(String(signPubkeyB64), 'base64')
  // Ed25519 SPKI DER 固定 44 字节，最后 32 字节就是公钥本体
  if (der.length !== 44) {
    throw new Error(`Ed25519 SPKI DER 应该是 44 字节，拿到 ${der.length} —— 公钥格式不对`)
  }
  const raw = der.subarray(der.length - 32)
  return `dev_${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`
}

/**
 * 规范化配对码：去空白、转大写。
 *
 * 去掉了易混字符 `0O1IL`，所以校验用 `[A-HJ-NP-Z2-9]`。
 */
export function normalizeCode(raw) {
  return String(raw ?? '')
    .replace(/[\s-]/g, '')
    .toUpperCase()
}

/** 配对码看起来合法吗（不检查服务端是否还有效）。 */
export function looksLikeCode(raw) {
  return CODE_RE.test(normalizeCode(raw))
}

/** 从服务器响应里挑一组公钥；字段名容错（snake_case / camelCase 都认）。 */
function pickPubkey(obj, ...keys) {
  for (const k of keys) {
    if (obj && typeof obj[k] === 'string' && obj[k]) return obj[k]
  }
  return null
}

/**
 * 发起配对。
 *
 * @param {object} options
 * @param {string} options.server 形如 `https://host` 或 `https://host/v1`
 * @param {string} options.token 首次配对令牌（服务端 config 里配的那个）
 * @param {{sign: {publicKey:string, privateKey:string}, ecdh: {publicKey:string, privateKey:string}}} [options.keys]
 *        不给就现生成（推荐：一次生成、配对失败也别丢，见 CLI 的用法）
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{code: string, deviceId: string, keys: object, expiresInSec: number}>}
 */
export async function startPairing({ server, token, keys, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  if (!server) throw new Error('缺 server')
  if (!token) throw new Error('缺首次配对令牌（服务端 config.yaml 里那个）')
  const deviceKeys = keys ?? generateDeviceKeys()
  const deviceId = deviceIdFromSignPubkey(deviceKeys.sign.publicKey)

  const base = server.replace(/\/v1\/?$/, '').replace(/\/$/, '')
  const response = await httpJson(fetchImpl, `${base}/v1/pair/start`, {
    method: 'POST',
    token,
    body: {
      device_id: deviceId,
      sign_pubkey: deviceKeys.sign.publicKey,
      x25519_pubkey: deviceKeys.ecdh.publicKey,
    },
    timeoutMs,
  })
  if (!response.ok) throw new Error(`pair/start 失败：${response.status} ${response.text?.slice(0, 200) ?? ''}`)

  const code = normalizeCode(response.json?.code)
  if (!looksLikeCode(code)) throw new Error(`服务端给的配对码不合法：${JSON.stringify(response.json?.code)}`)
  return {
    code,
    deviceId,
    keys: deviceKeys,
    expiresInSec: Number(response.json?.expires_in_sec) || 300,
  }
}

/**
 * 查配对状态（PC 侧轮询）。
 *
 * @returns {Promise<{status: 'pending'|'claimed'|'expired'|'unknown', phone: null | {deviceId:string, signPubkey:string, x25519Pubkey:string}}>}
 */
export async function pollPairing({ server, token, code, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  const base = server.replace(/\/v1\/?$/, '').replace(/\/$/, '')
  const response = await httpJson(fetchImpl, `${base}/v1/pair/status?code=${encodeURIComponent(normalizeCode(code))}`, {
    method: 'GET',
    token,
    timeoutMs,
  })
  if (!response.ok) throw new Error(`pair/status 失败：${response.status}`)
  const status = String(response.json?.status ?? 'unknown')
  const p = response.json?.phone
  const phone = p
    ? {
        deviceId: p.device_id ?? p.deviceId ?? null,
        signPubkey: pickPubkey(p, 'sign_pubkey', 'signPubkey'),
        x25519Pubkey: pickPubkey(p, 'x25519_pubkey', 'x25519Pubkey', 'pair_x25519_pubkey'),
      }
    : null
  return { status, phone }
}

/**
 * 一直轮询到配对完成或超时。
 *
 * @param {object} options
 * @param {number} [options.timeoutMs] 总超时（默认 = 码的有效期）
 * @param {number} [options.intervalMs]
 * @param {(state: object) => void} [options.onTick] 每秒回调一次（CLI 用来打点）
 */
export async function waitForPairing({ server, token, code, timeoutMs = 300_000, intervalMs = 2000, onTick, fetchImpl, now = () => Date.now() }) {
  const started = now()
  let last = null
  while (now() - started < timeoutMs) {
    let result
    try {
      result = await pollPairing({ server, token, code, fetchImpl })
    } catch (error) {
      onTick?.({ kind: 'error', error: error?.message ?? String(error) })
      await sleep(intervalMs)
      continue
    }
    last = result
    onTick?.({ kind: 'status', ...result, waitedMs: now() - started })
    if (result.status === 'claimed' && result.phone?.x25519Pubkey) return result
    if (result.status === 'expired') throw new Error('配对码过期了 —— 重新跑一次配对')
    if (result.status === 'unknown') throw new Error('服务端不认识这个配对码 —— 可能被清理了，重新来')
    await sleep(intervalMs)
  }
  throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒还没配对完成（最后状态：${last?.status ?? '没查到'}）`)
}

/**
 * 组装并写入凭据文件。
 *
 * @param {object} options
 * @param {string} options.server wss 地址（wss://host/v1/ws）
 * @param {string} options.deviceId
 * @param {object} options.keys startPairing 返回的 keys
 * @param {{deviceId:string, signPubkey:string, x25519Pubkey:string}} options.phone
 * @param {string} options.credsFile
 * @returns {{credsPath: string, fingerprint: string}}
 */
export function saveCreds({ server, deviceId, keys, phone, credsFile }) {
  if (!phone?.x25519Pubkey) throw new Error('对方没给 X25519 公钥，算不出会话密钥')
  // ⚠️ 只**验证**能算出来，不把结果存进文件 —— 启动时重算，避免两份不一致
  const e2eKey = deriveSessionKey(keys.ecdh.privateKey, phone.x25519Pubkey)
  const sessionKeyFingerprint = keyFingerprint(e2eKey)
  const fingerprint = pairingFingerprint(keys.ecdh.publicKey, phone.x25519Pubkey)

  const creds = {
    serverUrl: server,
    deviceId,
    signPublicKey: keys.sign.publicKey,
    signPrivateKey: keys.sign.privateKey,
    ecdhPublicKey: keys.ecdh.publicKey,
    ecdhPrivateKey: keys.ecdh.privateKey,
    peerDeviceId: phone.deviceId ?? null,
    peerSignPublicKey: phone.signPubkey ?? null,
    peerEcdhPublicKey: phone.x25519Pubkey,
    pairedAt: new Date().toISOString(),
    pairingFingerprint: fingerprint,
    keyFingerprint: sessionKeyFingerprint,
  }
  mkdirSync(dirname(credsFile), { recursive: true })
  writeFileSync(credsFile, JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 })
  return { credsPath: credsFile, fingerprint }
}

/** 读凭据（不校验，只给 CLI 的 `--status` 用）。 */
export function readCreds(credsFile) {
  if (!existsSync(credsFile)) return null
  try {
    return JSON.parse(readFileSync(credsFile, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/** 给人看的凭据摘要（**绝不打印私钥**）。 */
export function describeCreds(creds) {
  if (!creds) return { exists: false }
  const mask = (s) => (typeof s === 'string' && s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : '(短)')
  return {
    exists: true,
    serverUrl: creds.serverUrl,
    deviceId: creds.deviceId,
    peerDeviceId: creds.peerDeviceId ?? null,
    pairedAt: creds.pairedAt ?? null,
    fingerprint: creds.pairingFingerprint ?? creds.keyFingerprint ?? null,
    signPublicKey: mask(creds.signPublicKey),
    ecdhPublicKey: mask(creds.ecdhPublicKey),
    peerEcdhPublicKey: mask(creds.peerEcdhPublicKey),
    hasPrivateKeys: Boolean(creds.signPrivateKey && creds.ecdhPrivateKey),
  }
}

// ── 小工具 ──────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function httpJson(fetchImpl, url, { method = 'GET', token, body, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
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
