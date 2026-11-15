/**
 * 手机通道 · 端到端加密
 *
 * **这一层只做密码学，不认识消息内容。** 上层（protocol.js）负责信封和字段。
 *
 * ## 方案（与《手机通道-需求与技术规格》§3 逐字对应）
 *
 * ```
 * 设备身份    Ed25519      —— 认证挑战用，私钥在 Android Keystore / PC 本地
 * 密钥协商    X25519       —— 配对时一次性
 * 会话密钥    HKDF-SHA256  —— 从 X25519 共享秘密导出 32 字节
 * 消息加密    AES-256-GCM  —— 每条独立 12 字节随机 nonce
 * ```
 *
 * ## 三个容易做错、做错就联调不通的地方
 *
 * 1. **HKDF 的 salt / info 必须两端一模一样**
 *    `salt = "xiaoxing-phone-v1"`、`info = "msg"`。差一个字节，两边算出的
 *    密钥就不同，症状是「解密失败」但**看不出为什么**。
 *
 * 2. **AAD 必须带外层信封的字段**
 *    AAD = `"<v>|<from>|<to>|<seq>|relay"`。
 *    不加 AAD 的话，攻击者可以把 A 消息的密文挪到 B 消息的信封里（拼接攻击），
 *    虽然解出来内容还是原文，但**消息的来源/顺序就被篡改了**。
 *
 * 3. **GCM 的 tag 是 16 字节，必须跟密文一起存**
 *    密文布局固定为 `nonce(12) ‖ ciphertext ‖ tag(16)`，
 *    这样一条 base64 字符串就够，不用分开传三个字段。
 *
 * ## 密钥的存储格式
 *
 * 公钥：SPKI DER → base64（X25519 和 Ed25519 都用这个格式）
 * 私钥：PKCS8 DER → base64
 *
 * 用 DER 而不是 JWK，是因为 Node 的 `createPrivateKey` / `createPublicKey`
 * 对 DER 的直接支持最稳，不用处理 base64url 的 `-_` 转换。
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto'

/** 协议标识。写进 HKDF salt 和认证挑战前缀 —— 换版本要一起换。 */
export const PROTOCOL_ID = 'xiaoxing-phone-v1'

/** HKDF 参数。**两端必须一致**（见文件头第 1 条）。 */
export const HKDF_SALT = PROTOCOL_ID
export const HKDF_INFO = 'msg'

/** nonce / tag 长度。AES-GCM 标准值，别改。 */
export const NONCE_BYTES = 12
export const TAG_BYTES = 16
export const KEY_BYTES = 32

// ── 密钥生成与导出 ──────────────────────────────────────────────────

/**
 * 生成一副设备密钥。
 *
 * @returns {{ sign: {publicKey: string, privateKey: string}, ecdh: {publicKey: string, privateKey: string} }}
 *          公钥/私钥都是 base64(DER)
 */
export function generateDeviceKeys() {
  const signPair = generateKeyPairSync('ed25519')
  const ecdhPair = generateKeyPairSync('x25519')
  return {
    sign: exportPair(signPair),
    ecdh: exportPair(ecdhPair),
  }
}

function exportPair({ publicKey, privateKey }) {
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
}

/** base64(DER) → KeyObject。Ed25519 / X25519 通用。 */
export function importPublicKey(b64) {
  return createPublicKey({ key: Buffer.from(String(b64), 'base64'), type: 'spki', format: 'der' })
}

export function importPrivateKey(b64) {
  return createPrivateKey({ key: Buffer.from(String(b64), 'base64'), type: 'pkcs8', format: 'der' })
}

// ── 配对：协商会话密钥 ──────────────────────────────────────────────

/**
 * 用我的 X25519 私钥 + 对方的 X25519 公钥，算出会话密钥。
 *
 * **两边各自算，服务器永远看不到这个密钥。**
 *
 * @param {string} myEcdhPrivateKey base64(PKCS8 DER)
 * @param {string} peerEcdhPublicKey base64(SPKI DER)
 * @returns {Buffer} 32 字节 AES-256 密钥
 */
export function deriveSessionKey(myEcdhPrivateKey, peerEcdhPublicKey) {
  const shared = diffieHellman({
    privateKey: importPrivateKey(myEcdhPrivateKey),
    publicKey: importPublicKey(peerEcdhPublicKey),
  })
  // ⚠️ 参数顺序：hkdfSync(digest, ikm, salt, info, keylen)
  return Buffer.from(hkdfSync('sha256', shared, Buffer.from(HKDF_SALT), Buffer.from(HKDF_INFO), KEY_BYTES))
}

/** 密钥指纹，用来人工核对两端算出的密钥是否一致。 */
export function keyFingerprint(key) {
  if (!Buffer.isBuffer(key) || key.length === 0) return ''
  // SHA-256 前 4 字节的十六进制 —— 够核对、不泄漏密钥本身
  return createHash('sha256').update(key).digest('hex').slice(0, 8)
}

export function pairingFingerprint(pcX25519Pubkey, phoneX25519Pubkey) {
  const raw = (value) => {
    const bytes = Buffer.from(String(value), 'base64')
    if (bytes.length === 32) return bytes
    if (bytes.length === 44) return bytes.subarray(12)
    throw new Error(`X25519 公钥应是 raw 32B 或 SPKI 44B，拿到 ${bytes.length}B`)
  }
  const keys = [raw(pcX25519Pubkey), raw(phoneX25519Pubkey)].sort(Buffer.compare)
  const digest = createHash('sha256').update(keys[0]).update(keys[1]).digest()
  const digits = String(digest.readUIntBE(0, 3) % 1_000_000).padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

// ── 消息加解密 ──────────────────────────────────────────────────────

/**
 * 构造 AAD（附加认证数据）。
 *
 * 把外层信封里**服务器能看到、能篡改**的字段绑进密文 ——
 * 服务器改了任何一个字段，解密就会失败。
 *
 * @param {{v:number, from:string, to:string, seq:number, type?:string}} header
 */
export function buildAad(header) {
  const type = header?.type ?? 'relay'
  return Buffer.from(`${header.v}|${header.from}|${header.to}|${header.seq}|${type}`, 'utf8')
}

/**
 * 加密一条内层消息。
 *
 * @param {Buffer} key deriveSessionKey() 的结果
 * @param {object} inner 内层消息 `{ k, d }`
 * @param {{v:number, from:string, to:string, seq:number, type?:string}} header 外层信封
 * @returns {string} base64( nonce ‖ ciphertext ‖ tag )
 */
export function sealMessage(key, inner, header) {
  assertKey(key)
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(buildAad(header))
  const plaintext = Buffer.from(JSON.stringify(inner), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([nonce, ciphertext, tag]).toString('base64')
}

/**
 * 解密一条内层消息。**认证失败会抛**，不会返回半个对象。
 *
 * @returns {{k: string, d: object}}
 */
export function openMessage(key, payloadB64, header) {
  assertKey(key)
  const raw = Buffer.from(String(payloadB64 ?? ''), 'base64')
  if (raw.length < NONCE_BYTES + TAG_BYTES) {
    throw new Error(`密文太短（${raw.length} 字节）—— 至少 ${NONCE_BYTES + TAG_BYTES}`)
  }
  const nonce = raw.subarray(0, NONCE_BYTES)
  const tag = raw.subarray(raw.length - TAG_BYTES)
  const ciphertext = raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES)

  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(buildAad(header))
  decipher.setAuthTag(tag)
  let plaintext
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch (error) {
    // GCM 认证失败：密钥不对 / 密文被改 / AAD 不一致。三种原因不区分，
    // 区分了反而给攻击者信息。
    throw new Error('解密失败（密钥不对 / 密文被篡改 / 信封字段被改）')
  }
  const inner = JSON.parse(plaintext.toString('utf8'))
  if (!inner || typeof inner !== 'object' || typeof inner.k !== 'string') {
    throw new Error('解出来的不是合法内层消息（缺 k 字段）')
  }
  return inner
}

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`会话密钥必须是 ${KEY_BYTES} 字节的 Buffer（拿到 ${key?.length ?? typeof key}）`)
  }
}

// ── 设备认证（Ed25519 签名挑战）─────────────────────────────────────

/**
 * 认证挑战的待签字节。
 *
 * **必须带协议前缀** —— 防止这个签名被挪去签别的东西（跨协议签名复用）。
 *
 * @param {string} nonce 服务器 `hello` 帧里的 base64 nonce
 */
export function challengeBytes(nonce) {
  return Buffer.from(`${PROTOCOL_ID}|${nonce}`, 'utf8')
}

/**
 * 签认证挑战。
 *
 * @param {string} signPrivateKey base64(PKCS8 DER)
 * @param {string} nonce base64
 * @returns {string} base64 签名
 */
export function signChallenge(signPrivateKey, nonce) {
  const key = importPrivateKey(signPrivateKey)
  return sign(null, challengeBytes(nonce), key).toString('base64')
}

/**
 * 验认证挑战。**失败返回 false，不抛**（服务端要统一回 auth_fail）。
 *
 * @param {string} signPublicKey base64(SPKI DER)
 * @param {string} nonce base64
 * @param {string} signatureB64 base64
 */
export function verifyChallenge(signPublicKey, nonce, signatureB64) {
  try {
    return verify(
      null,
      challengeBytes(nonce),
      importPublicKey(signPublicKey),
      Buffer.from(String(signatureB64 ?? ''), 'base64'),
    )
  } catch {
    return false
  }
}

// ── 自检用的固定向量（给两端对照）────────────────────────────────────
//
// 联调最怕的是"两边算法都写了但结果不同"。下面这组固定向量能让 Android
// 和 PC 各自算出同一个值，对不上就是参数错了，不用猜。
//
// 用法：`node -e "import('./crypto.js').then(m=>console.log(m.selfTestVectors()))"`

export function selfTestVectors() {
  // 固定私钥（绝不能用于生产，只是测试向量）
  const fixedX25519Priv = Buffer.from(
    '302e020100300506032b656e04220420' + '01'.repeat(32),
    'hex',
  )
  const fixedX25519Peer = Buffer.from(
    '302a300506032b656e032100' + '02'.repeat(32),
    'hex',
  )
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      diffieHellman({
        privateKey: createPrivateKey({ key: fixedX25519Priv, type: 'pkcs8', format: 'der' }),
        publicKey: createPublicKey({ key: fixedX25519Peer, type: 'spki', format: 'der' }),
      }),
      Buffer.from(HKDF_SALT),
      Buffer.from(HKDF_INFO),
      KEY_BYTES,
    ),
  )
  const header = { v: 1, from: 'pc', to: 'android', seq: 1, type: 'relay' }
  return {
    protocolId: PROTOCOL_ID,
    hkdfSalt: HKDF_SALT,
    hkdfInfo: HKDF_INFO,
    sessionKeyHex: key.toString('hex'),
    aadHex: buildAad(header).toString('hex'),
  }
}
