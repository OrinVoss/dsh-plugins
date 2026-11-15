/**
 * 手机通道 · 协议层
 *
 * **这一层是"两端逐字一致"的那部分** —— 字段名、类型、取值范围全部在这里定义。
 * 《手机通道-需求与技术规格》§4 是它的文字版；**代码和文档不一致时以本文档为准，
 * 但改了必须同步两边**（`tools/check-doc-facts.mjs` 会查内层消息类型表）。
 *
 * ## 两层结构
 *
 * ```
 * 外层信封（服务器可见、可路由、不加密）
 *   { v, id, type, from, to, seq, ts, payload }
 *                     ↓ type === 'relay' 时 payload 是密文
 * 内层消息（端到端加密，服务器看不到）
 *   { k, d }
 * ```
 *
 * ## 为什么校验写得这么啰嗦
 *
 * 外包方和我是两个 AI，**没有共同的"心照不宣"**。字段少一个、类型差一点，
 * 联调时症状都是"没反应"或"解密失败"，很难定位。
 * 与其在联调时猜，不如在入口就把**具体哪个字段错了**报出来。
 */

import { createHash, randomBytes } from 'node:crypto'

// ── 常量 ────────────────────────────────────────────────────────────

/** 协议版本。不兼容的改动必须 +1。 */
export const PROTOCOL_VERSION = 1

/** 单帧上限。超过就 `payload_too_large`。 */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024

/** 时间窗：与本机时间差超过这个就拒绝（防重放）。 */
export const TS_WINDOW_MS = 5 * 60 * 1000

/**
 * 「补投消息」的 ts 允许窗口 = 离线队列 TTL（7 天）。
 *
 * ⚠️ 2026-10-24 修的真 bug：离线期间手机发的消息先落端上 outbox、
 * 或落服务端离线队列，**补投时 ts 还是当时那个**。
 * 接收端原来用 5 分钟的 `TS_WINDOW_MS` 校验 → 全部判成 `replay` 丢掉：
 *
 *     [relay:warn] 坏帧（replay）：ts 与本机差 525 秒，超过 300 秒
 *     （连续 6 条，全是补投的）
 *
 * **等于「离线超过 5 分钟的消息永远收不到」。**
 *
 * 为什么放宽是安全的：真正的防重放靠两道**更强**的机制 ——
 *   ① 服务端 `UPDATE devices SET last_seq=? WHERE last_seq<?`（seq 严格递增，按设备）
 *   ② 接收端 `SeenWindow(500)` 按信封 id 去重（relay.js 里 `seen.check(env.id)`）
 * `ts` 窗口只是"时钟偏移"的旁证，不该拿它当丢消息的理由。
 */
export const TS_WINDOW_QUEUED_MS = 7 * 24 * 60 * 60 * 1000

/** 发送方 `seq` 必须严格递增；接收方保留最近这么多个消息 id 去重。 */
export const SEEN_WINDOW = 500

/** 站点包分块上限（原始字节）。base64 之后约 1.33 倍。 */
// ⚠️ 2026-10-23：256 KB → **64 KB**（和 `SITE_CHUNK_MAX_BYTES` 一起降）。
// 大帧在移动网络上会把整条连接拖死 —— 详见 Protocol.kt 里那段注释。
export const SITE_CHUNK_BYTES = 64 * 1024

/** 站点包整体上限。 */
export const SITE_BUNDLE_MAX_BYTES = 8 * 1024 * 1024

// ── 站点增量同步的常量（2026-10-23 加，安卓端 7543cf1 已实现）──────
//
// ⚠️ 下面四个数字**必须和 Android `core/protocol/Protocol.kt` 里那组一模一样**，
//    因为它们决定"手机收不收得下"，不是 PC 自己说了算：
//      · `SITE_CHUNK_MAX_BYTES` —— 手机 `onFileChunk` 超过就整轮失败
//      · `SITE_FILE_MAX_BYTES`  —— 手机 `validateManifest` 超过就整份清单拒绝
//      · `SITE_CHUNKS_MAX`      —— 手机 `assembleFile` 超过就当畸形
//      · `SITE_SHA_HEX`         —— 手机只比 sha256 的前 16 个 hex

/** 单块**解码后**的上限（协议两端必须一致，见 Protocol.kt 的 `SITE_CHUNK_MAX_BYTES`）。
 *  ⚠️ 2026-10-23：512 KB → 64 KB。大帧会把连接拖死（见 Protocol.kt 注释）。 */
export const SITE_CHUNK_MAX_BYTES = 64 * 1024

/** 单文件上限（Protocol.kt:64 `SITE_FILE_MAX_BYTES = 24L * 1024 * 1024`）。 */
export const SITE_FILE_MAX_BYTES = 24 * 1024 * 1024

/** 单文件分块数上限（Protocol.kt:67 `SITE_CHUNKS_MAX = 4096`）。 */
export const SITE_CHUNKS_MAX = 4096

/** 内容哈希只比前这么多个 hex（Protocol.kt:58 `SITE_SHA_HEX = 16`）。 */
export const SITE_SHA_HEX = 16

/** 一份清单最多这么多个文件（Android `SiteSyncLogic.MAX_MANIFEST_FILES`）。 */
export const SITE_MANIFEST_FILES_MAX = 20_000

/** api 代理：允许的 method。 */
export const API_METHODS = new Set(['GET', 'POST'])

/** api 代理：body / 响应上限。 */
export const API_BODY_MAX_BYTES = 1024 * 1024
export const API_RESPONSE_MAX_BYTES = 2 * 1024 * 1024

/** 外层信封的 type 全表。 */
export const ENVELOPE_TYPES = new Set([
  'hello',
  'auth',
  'auth_ok',
  'auth_fail',
  'ping',
  'pong',
  'ack',
  'relay',
  'presence',
  'error',
])

/** 内层消息 `k` 全表（36 种）。**新增必须同步规格书 §4.6。** */
export const INNER_TYPES = new Set([
  // F2 聊天
  'chat.text',
  'chat.image',
  'chat.reply',
  'chat.command',
  'chat.command_result',
  // 「正在输入中」指示（2026-10-22 加，安卓端 26f1579 已实现）
  // 纯指示，不改变任何已有消息流程
  'chat.typing',
  // F1 通知与确认
  'notify.push',
  // ⚠️ 2026-11-07：安卓侧补了「通知真的显示出来之后」发的回执，但 PC 侧白名单没跟着加 ——
  // 手机发了、`host.js` 的 case 也写好了，结果**卡在协议校验这一层被静默丢弃**：
  //   `[relay:warn] 内层不合法（丢弃）：内层 k 不认识：notify.shown`
  // 典型的「每一段都写完了，但链路上有一个闸门没开」。
  'notify.shown',
  'notify.confirm',
  'notify.dismissed',
  'notify.mirror',
  // F3/F5 遥测
  'telemetry.usage',
  'telemetry.usage.session',
  'telemetry.location',
  'telemetry.steps',
  'telemetry.device',
  // F4 别玩手机
  'guard.escalate',
  'guard.say',
  'guard.outcome',
  'supervision.state',
  'supervision.verdict',
  'supervision.escape',
  'supervision.ack',
  'supervision.request',
  // F8 网站
  'site.bundle.begin',
  'site.bundle.chunk',
  'site.bundle.end',
  'site.bundle.ack',
  'site.refresh',
  // 站点包没变化时的"空回执"（PC → 手机）。
  // 为什么加它：中继按流量计费，全量包 203 KB；没变化时只回这 ~100 字节，
  // 双击「日程」/「英语」tab从"每次都花 203 KB"变成"基本不花钱"。
  'site.up_to_date',
  // F8 站点**增量**同步（2026-10-23 加，安卓端 7543cf1 已实现）。
  //
  // 为什么在整包 zip 之外再加一条：整包 203 KB，而一次改版常常只动一两个文件；
  // 中继按流量计费，能只传差异就只传差异。
  // ⚠️ 但 `site.bundle.*` **一条都不删** —— 老 App 只认它，meta 坏了也靠它兜底。
  //
  //   site.manifest       PC → 手机：整份文件清单（path + sha256 前16hex + bytes）
  //   site.files.wanted   手机 → PC：缺/不符的文件路径（空列表就**不发**）
  //   site.file           PC → 手机：单个文件的一个分块（512KB 上限）
  //   site.file.done      PC → 手机：这一批发完了（手机据此原子提交）
  'site.manifest',
  'site.files.wanted',
  'site.file',
  'site.file.done',
  'api.request',
  'api.response',
])

/** 错误码全表（§4.7 逐字对应）。 */
export const ERROR_CODES = new Set([
  'bad_frame',
  'bad_version',
  'bad_sig',
  'unknown_device',
  'revoked',
  'replay',
  'not_paired',
  'target_offline',
  'queue_full',
  'payload_too_large',
  // ⚠️ 2026-11-06 补：服务端离线队列的 64KB 上限拒收会用这个码（hub.go:352）。
  // 原来这里没有它 → PC 收到也不认识，用户看到的就是「离线发图，消息没了也没报错」。
  'too_large_to_queue',
  'internal',
])

/** 通知级别（§4.6 notify.push）。 */
export const NOTIFY_LEVELS = new Set(['toast', 'sticky', 'banner', 'fullscreen', 'confirm'])

// ── 工具 ────────────────────────────────────────────────────────────

/**
 * 生成消息 id：**时间有序**（ULID 的思路，但只借前 48 位时间戳）。
 *
 * 为什么不用 UUIDv4：日志里按 id 排序就能得到大致时间顺序，排查时省事。
 *
 * @param {number} [now]
 */
export function makeId(now = Date.now()) {
  const time = now.toString(36).padStart(9, '0').slice(-9)
  return `${time}${randomBytes(8).toString('hex')}`
}

/** 数字是否为正整数。 */
const isPosInt = (v) => typeof v === 'number' && Number.isInteger(v) && v > 0

/** 非空字符串。 */
const isStr = (v) => typeof v === 'string' && v.length > 0

/** 非负整数（0 是合法的：空文件、chunkIdx 0、bytes 0 都要能过）。 */
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0

/** 纯粹的 JSON 对象（数组 / null 都不算）。 */
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/**
 * 是不是"内容哈希"的形状：8~64 个 hex。
 *
 * 为什么下限是 8 而不是 16：Android `shaMatches` 的规则是「一端 16 位、另一端
 * 完整 64 位也比公共前缀」。PC 只产 16 位，但校验放宽到 8~64 是为了**将来换口径
 * 时不至于把合法清单判死**（判死 = 手机永远收不到清单 = 永远停在旧版）。
 */
const isShaHex = (v) => typeof v === 'string' && /^[0-9a-f]{8,64}$/i.test(v)

/** base64 字符串最多这么多个字符才能解出 `maxBytes` 个字节（含 padding 余量）。 */
const base64MaxChars = (maxBytes) => Math.ceil(maxBytes / 3) * 4

/**
 * base64 字符串**解码后**的字节数（不解码就能算，省一次 700KB 的分配）。
 *
 * ⚠️ 不能用 `len * 3 / 4` 糊弄：512KB（末尾有 `=` 补位）和 512KB+1 字节
 *    的 base64 长度**完全一样**（都是 699052 字符），只按长度卡会把两个都放行，
 *    或者把合法的 512KB 误杀。必须扣掉 padding。
 */
const base64DecodedBytes = (s) => {
  const len = s.length
  if (len === 0) return 0
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0
  // len 不是 4 的倍数时（畸形）向上取整，宁可多算 —— 这里只想拦"太大"的
  return Math.floor((len + 3) / 4) * 3 - pad
}

/** 粗略的字节长度（UTF-8 字符串才准，Buffer 直接长度）。 */
export function byteLength(v) {
  if (v == null) return 0
  if (Buffer.isBuffer(v)) return v.length
  return Buffer.byteLength(String(v), 'utf8')
}

// ── 外层信封 ────────────────────────────────────────────────────────

/**
 * 校验一个外层信封。**返回第一个错误的原因，不做修复。**
 *
 * @param {any} env
 * @param {{now?: number, maxAgeMs?: number}} [options]
 * @returns {{ok: true, envelope: object} | {ok: false, code: string, detail: string}}
 */
export function validateEnvelope(env, { now = Date.now(), maxAgeMs = TS_WINDOW_MS } = {}) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return { ok: false, code: 'bad_frame', detail: '信封不是对象' }
  }
  if (env.v !== PROTOCOL_VERSION) {
    return { ok: false, code: 'bad_version', detail: `v=${env.v}，本端只支持 ${PROTOCOL_VERSION}` }
  }
  if (!isStr(env.id)) return { ok: false, code: 'bad_frame', detail: 'id 缺失或不是字符串' }
  if (!ENVELOPE_TYPES.has(env.type)) {
    return { ok: false, code: 'bad_frame', detail: `type 不认识：${env.type}` }
  }
  // auth / hello 是握手帧，握手前还没有 seq，允许缺
  const handshake = env.type === 'hello' || env.type === 'auth_ok' || env.type === 'auth_fail'
  if (!handshake) {
    if (!isStr(env.from)) return { ok: false, code: 'bad_frame', detail: 'from 缺失' }
    if (!isStr(env.to)) return { ok: false, code: 'bad_frame', detail: 'to 缺失' }
    if (!isPosInt(env.seq)) return { ok: false, code: 'bad_frame', detail: 'seq 必须是正整数' }
    if (!isPosInt(env.ts)) return { ok: false, code: 'bad_frame', detail: 'ts 必须是正整数（epoch 毫秒）' }
    const drift = Math.abs(now - env.ts)
    if (drift > maxAgeMs) {
      return { ok: false, code: 'replay', detail: `ts 与本机差 ${Math.round(drift / 1000)} 秒，超过 ${maxAgeMs / 1000} 秒` }
    }
  }
  if (env.type === 'relay' && !isStr(env.payload)) {
    return { ok: false, code: 'bad_frame', detail: 'relay 的 payload 必须是密文字符串' }
  }
  const size = byteLength(JSON.stringify(env))
  if (size > MAX_FRAME_BYTES) {
    return { ok: false, code: 'payload_too_large', detail: `帧 ${size} 字节，上限 ${MAX_FRAME_BYTES}` }
  }
  return { ok: true, envelope: env }
}

/**
 * 组装一个外层信封（自动补 v / id / ts）。
 *
 * @param {{type: string, from?: string, to?: string, seq?: number, payload?: any}} spec
 */
export function makeEnvelope(spec) {
  const env = {
    v: PROTOCOL_VERSION,
    id: makeId(),
    type: spec.type,
    from: spec.from,
    to: spec.to,
    seq: spec.seq,
    ts: spec.ts ?? Date.now(),
    payload: spec.payload ?? {},
  }
  // 去掉 undefined 字段，避免 JSON 里出现 null 混乱
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  return env
}

/**
 * 解析一帧原始文本。**返回结构化结果，不抛异常**（服务端不能让坏帧搞崩）。
 *
 * @param {string|Buffer} raw
 * @param {{now?: number, maxAgeMs?: number}} [options]
 */
export function parseFrame(raw, options = {}) {
  const bytes = byteLength(raw)
  if (bytes > MAX_FRAME_BYTES) {
    return { ok: false, code: 'payload_too_large', detail: `帧 ${bytes} 字节，上限 ${MAX_FRAME_BYTES}` }
  }
  let parsed
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
  } catch (error) {
    return { ok: false, code: 'bad_frame', detail: `JSON 解析失败：${error.message}` }
  }
  return validateEnvelope(parsed, options)
}

// ── 发送序号与去重 ──────────────────────────────────────────────────

/**
 * 每端各自的发送序号。
 *
 * ⚠️ **重连后不能重置** —— 服务端记得上次的 seq，重置会被当成重放拒掉。
 * 所以要落盘（PC 端存进 kv 表；服务端给它自己用）。
 */
export class SeqCounter {
  #next

  constructor(start = 1) {
    this.#next = Math.max(1, Math.floor(start))
  }

  /** 取下一个 seq 并自增。 */
  next() {
    return this.#next++
  }

  /** 当前将要发出的 seq（不自增）。 */
  peek() {
    return this.#next
  }

  /** 重连时把服务端告知的"你上次到哪了"同步回来。 */
  syncTo(lastAcceptedSeq) {
    if (Number.isInteger(lastAcceptedSeq) && lastAcceptedSeq >= this.#next) {
      this.#next = lastAcceptedSeq + 1
    }
  }
}

/**
 * 按消息 id 去重（长轮询 / 重连会重投）。
 *
 * 只记最近 `SEEN_WINDOW` 个，内存恒定。
 */
export class SeenWindow {
  #order = []
  #set = new Set()

  constructor(size = SEEN_WINDOW) {
    this.size = Math.max(1, size)
  }

  /** 第一次见到返回 true；重复返回 false。 */
  check(id) {
    if (!isStr(id)) return false
    if (this.#set.has(id)) return false
    this.#set.add(id)
    this.#order.push(id)
    if (this.#order.length > this.size) {
      const old = this.#order.shift()
      this.#set.delete(old)
    }
    return true
  }

  get length() {
    return this.#set.size
  }
}

// ── 内层消息校验 ────────────────────────────────────────────────────

/**
 * 校验内层消息的 `k` 和必填字段。
 *
 * **只校验"必须有"，不校验"必须没有"** —— 多传字段不算错（向后兼容）。
 *
 * @returns {{ok: true, inner: object} | {ok: false, code: string, detail: string}}
 */
export function validateInner(inner) {
  if (!inner || typeof inner !== 'object') {
    return { ok: false, code: 'bad_frame', detail: '内层消息不是对象' }
  }
  if (!INNER_TYPES.has(inner.k)) {
    return { ok: false, code: 'bad_frame', detail: `内层 k 不认识：${inner.k}（共 ${INNER_TYPES.size} 种合法值）` }
  }
  const d = inner.d
  if (!d || typeof d !== 'object') {
    return { ok: false, code: 'bad_frame', detail: '内层 d 必须是对象' }
  }

  const require = (fields) => {
    for (const f of fields) {
      if (d[f] === undefined || d[f] === null) {
        return { ok: false, code: 'bad_frame', detail: `${inner.k} 缺字段 d.${f}` }
      }
    }
    return null
  }

  let err = null
  switch (inner.k) {
    case 'chat.text':
      err = require(['text'])
      break
    case 'chat.image':
      if (d.attachments !== undefined) {
        if (!Array.isArray(d.attachments) || d.attachments.length === 0) {
          err = { ok: false, code: 'bad_frame', detail: 'chat.image.attachments 必须是非空数组' }
        } else {
          for (const [index, attachment] of d.attachments.entries()) {
            if (!attachment || typeof attachment !== 'object' || !attachment.mime || !attachment.data) {
              err = { ok: false, code: 'bad_frame', detail: `chat.image.attachments[${index}] 缺 mime/data` }
              break
            }
          }
        }
      } else {
        err = require(['mime', 'data'])
      }
      break
    case 'chat.reply':
      err = require(['text'])
      break
    case 'chat.command':
      err = require(['cmd'])
      break
    case 'chat.command_result':
      err = require(['cmd', 'text'])
      break
    case 'chat.typing':
      err = require(['typing'])
      if (!err && typeof d.typing !== 'boolean') {
        err = { ok: false, code: 'bad_frame', detail: 'chat.typing.typing 必须是布尔' }
      }
      break
    case 'notify.push':
      err = require(['pushId', 'level', 'title'])
      if (!err && !NOTIFY_LEVELS.has(d.level)) {
        err = { ok: false, code: 'bad_frame', detail: `notify.push.level 不认识：${d.level}` }
      }
      break
    case 'notify.shown':
      // 手机在 `NotificationManager.notify()` 成功之后发；`ts` 可选（PC 侧不依赖它）
      err = require(['pushId'])
      break
    case 'notify.confirm':
      err = require(['pushId', 'actionId'])
      break
    case 'notify.dismissed':
      err = require(['pushId', 'how'])
      break
    case 'notify.mirror':
      err = require(['pkg'])
      break
    case 'telemetry.usage':
      err = require(['day', 'totalScreenMs'])
      break
    case 'telemetry.usage.session': {
      err = require(['day', 'sessions'])
      if (err) break
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d.day) || !Array.isArray(d.sessions) || d.sessions.length > 2000) {
        err = { ok: false, code: 'bad_frame', detail: 'telemetry.usage.session 需要合法 day 和不超过 2000 条的 sessions' }
        break
      }
      for (let i = 0; i < d.sessions.length; i++) {
        const s = d.sessions[i]
        const valid = isPlainObject(s) && isStr(s.pkg) && isStr(s.label)
          && isPosInt(s.startTs) && isPosInt(s.endTs) && s.endTs > s.startTs
          && isPosInt(s.activeSec) && s.activeSec === Math.round((s.endTs - s.startTs) / 1000)
        if (!valid) {
          err = { ok: false, code: 'bad_frame', detail: `telemetry.usage.session.sessions[${i}] 字段或时间区间非法` }
          break
        }
      }
      break
    }
    case 'telemetry.location':
      err = require(['samples'])
      break
    case 'telemetry.steps':
      err = require(['day', 'steps'])
      break
    case 'telemetry.device':
      require([])
      break
    case 'guard.escalate':
      err = require(['level', 'pkg'])
      break
    case 'guard.say':
      err = require(['text'])
      break
    case 'guard.outcome':
      err = require(['level', 'outcome'])
      break
    case 'supervision.state':
      err = require(['actionId', 'level', 'scope', 'reasonCode', 'headline', 'detail', 'data', 'issuedAt'])
      if (!err && (!isStr(d.actionId) || !['ok', 'remind', 'warn', 'gate_app', 'block_all'].includes(d.level) || !isPlainObject(d.data) || !isPosInt(d.issuedAt))) {
        err = { ok: false, code: 'bad_frame', detail: 'supervision.state 字段或 level/issuedAt 非法' }
      }
      break
    case 'supervision.verdict':
      err = require(['requestId', 'verdict', 'grantMinutes', 'reason', 'expiresAt'])
      if (!err && (!isStr(d.requestId) || !['pass', 'reduce', 'deny'].includes(d.verdict) || !isNonNegInt(d.grantMinutes))) {
        err = { ok: false, code: 'bad_frame', detail: 'supervision.verdict 字段非法' }
      }
      break
    case 'supervision.escape':
      err = require(['kind', 'scope', 'ts', 'holdMs'])
      if (!err && (d.kind !== 'escape_confirmed' || !isPosInt(d.ts) || !isPosInt(d.holdMs))) {
        err = { ok: false, code: 'bad_frame', detail: 'supervision.escape 字段非法' }
      }
      break
    case 'supervision.ack':
      err = require(['actionId', 'state', 'ts'])
      if (!err && (!['shown', 'closed', 'unavailable'].includes(d.state) || (d.overlay !== undefined && typeof d.overlay !== 'boolean'))) {
        err = { ok: false, code: 'bad_frame', detail: 'supervision.ack 字段非法' }
      }
      break
    case 'supervision.request':
      err = require(['requestId', 'kind', 'app', 'minutes', 'reason', 'ts'])
      if (!err && (!isStr(d.requestId) || !['entertainment', 'emergency', 'appeal'].includes(d.kind) || !isPosInt(d.minutes) || !isStr(d.reason) || !isPosInt(d.ts))) {
        err = { ok: false, code: 'bad_frame', detail: 'supervision.request 字段非法' }
      }
      break
    case 'site.bundle.begin':
      err = require(['bundleId', 'totalBytes', 'chunks', 'sha256'])
      break
    case 'site.bundle.chunk':
      err = require(['bundleId', 'index', 'data'])
      break
    case 'site.bundle.end':
      err = require(['bundleId'])
      break
    case 'site.bundle.ack':
      err = require(['bundleId', 'ok'])
      break
    case 'site.refresh':
      err = require(['reason'])
      break
    case 'site.up_to_date':
      // 必填只有 hash（手机拿它和自己缓存的 hash 比，一致就别再等了）。
      // bytes / files 是给手机显示「已是最新（203 KB / 12 个文件）」用的，可选。
      err = require(['hash'])
      if (!err && typeof d.hash !== 'string') {
        err = { ok: false, code: 'bad_frame', detail: 'site.up_to_date.hash 必须是字符串' }
      }
      if (!err && d.bytes !== undefined && d.bytes !== null && typeof d.bytes !== 'number') {
        err = { ok: false, code: 'bad_frame', detail: 'site.up_to_date.bytes 必须是数字' }
      }
      // ⚠️ 这里的 files 是**文件个数**（数字），不是 meta 里的路径字符串数组。
      //    两者同名不是笔误：手机界面只要一个数，路径数组留在 PC 侧 meta 里。
      if (!err && d.files !== undefined && d.files !== null && typeof d.files !== 'number') {
        err = { ok: false, code: 'bad_frame', detail: 'site.up_to_date.files 必须是数字（文件个数）' }
      }
      break
    // ── 站点增量同步 ──────────────────────────────────────────────
    // 这四个**只校验形状**：路径能不能用（防穿越）/ 要的文件在不在清单里 /
    // 字节数对不对，全在 logic.js 的纯函数里（`planSiteWanted` 等），各自有单测。
    // 分开的好处：这里管"帧畸形"，那里管"业务拒绝"，两件事的失败处置也不同。
    case 'site.manifest': {
      err = require(['hash', 'files'])
      if (err) break
      if (!isShaHex(d.hash)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.manifest.hash 必须是 8~64 个 hex' }
        break
      }
      if (!Array.isArray(d.files)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.manifest.files 必须是数组' }
        break
      }
      if (d.files.length === 0) {
        err = { ok: false, code: 'bad_frame', detail: 'site.manifest.files 是空的（Android validateManifest 会整份拒绝）' }
        break
      }
      if (d.files.length > SITE_MANIFEST_FILES_MAX) {
        err = { ok: false, code: 'bad_frame', detail: `site.manifest 有 ${d.files.length} 个文件，上限 ${SITE_MANIFEST_FILES_MAX}` }
        break
      }
      for (let i = 0; i < d.files.length; i++) {
        const why = validateSiteFileEntry(d.files[i], `site.manifest.files[${i}]`)
        if (why) {
          err = { ok: false, code: 'bad_frame', detail: why }
          break
        }
      }
      break
    }
    case 'site.files.wanted': {
      // ⚠️ Android 的 `SiteFrames.wanted()` 会**冗余带一个 `type` 字段**
      //    （SiteFrames.kt:87 的注释说"冗余但无害"）。校验只要求"必须有"，
      //    不要求"必须没有" —— 所以这个 type 天然被容忍，见下方用例。
      err = require(['hash', 'paths'])
      if (err) break
      if (!isShaHex(d.hash)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.files.wanted.hash 必须是 8~64 个 hex' }
        break
      }
      if (!Array.isArray(d.paths)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.files.wanted.paths 必须是数组' }
        break
      }
      if (d.paths.length > SITE_MANIFEST_FILES_MAX) {
        err = { ok: false, code: 'bad_frame', detail: `site.files.wanted 要了 ${d.paths.length} 个文件，上限 ${SITE_MANIFEST_FILES_MAX}` }
        break
      }
      for (let i = 0; i < d.paths.length; i++) {
        if (!isStr(d.paths[i])) {
          // 空串/非字符串一律拒：它不可能是清单里的路径，让它进到读文件那一步没有意义
          err = { ok: false, code: 'bad_frame', detail: `site.files.wanted.paths[${i}] 不是非空字符串` }
          break
        }
      }
      break
    }
    case 'site.file': {
      err = require(['hash', 'path', 'sha256', 'bytes', 'chunkIdx', 'chunks', 'data'])
      if (err) break
      if (!isShaHex(d.hash)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.file.hash 必须是 8~64 个 hex' }
        break
      }
      if (!isStr(d.path)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.file.path 必须是非空字符串' }
        break
      }
      if (!isShaHex(d.sha256)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.file.sha256 必须是 8~64 个 hex' }
        break
      }
      if (!isNonNegInt(d.bytes) || d.bytes > SITE_FILE_MAX_BYTES) {
        err = { ok: false, code: 'bad_frame', detail: `site.file.bytes 非法（${d.bytes}），上限 ${SITE_FILE_MAX_BYTES}` }
        break
      }
      if (!Number.isInteger(d.chunks) || d.chunks < 1 || d.chunks > SITE_CHUNKS_MAX) {
        err = { ok: false, code: 'bad_frame', detail: `site.file.chunks 必须是 1~${SITE_CHUNKS_MAX} 的整数（拿到 ${d.chunks}）` }
        break
      }
      if (!Number.isInteger(d.chunkIdx) || d.chunkIdx < 0 || d.chunkIdx >= d.chunks) {
        err = { ok: false, code: 'bad_frame', detail: `site.file.chunkIdx 越界（${d.chunkIdx}/${d.chunks}）` }
        break
      }
      if (typeof d.data !== 'string') {
        err = { ok: false, code: 'bad_frame', detail: 'site.file.data 必须是 base64 字符串' }
        break
      }
      // 分块上限按**解码后**算（手机也是解码后再比）：
      // 不先卡长度的话，一个 4MB 的帧能塞进 3MB 的"分块"，手机解出来才拒，白花流量。
      if (byteLength(d.data) > base64MaxChars(SITE_CHUNK_MAX_BYTES) + 4 || base64DecodedBytes(d.data) > SITE_CHUNK_MAX_BYTES) {
        err = { ok: false, code: 'payload_too_large', detail: `site.file.data 超过一块（解码后 > ${SITE_CHUNK_MAX_BYTES} 字节）` }
      }
      break
    }
    case 'site.file.done': {
      err = require(['hash'])
      if (!err && !isShaHex(d.hash)) {
        err = { ok: false, code: 'bad_frame', detail: 'site.file.done.hash 必须是 8~64 个 hex' }
      }
      break
    }
    case 'api.request':
      err = validateApiRequest(d)
      break
    case 'api.response':
      err = require(['reqId', 'status'])
      break
    default:
      // INNER_TYPES 已覆盖，走不到这
      break
  }
  return err ?? { ok: true, inner }
}

/**
 * 校验清单里的一项（形状对齐 Android `SiteFrames.parseManifest` 取的那三个字段：
 * `path` / `sha256` / `bytes`）。
 *
 * @returns {string|null} null = 合法，否则是人话原因
 */
export function validateSiteFileEntry(entry, where = 'site.manifest.files[]') {
  if (!isPlainObject(entry)) return `${where} 不是对象`
  if (!isStr(entry.path)) return `${where}.path 缺失或不是字符串`
  if (!isShaHex(entry.sha256)) return `${where}.sha256 必须是 8~64 个 hex（拿到 ${JSON.stringify(entry.sha256)}）`
  if (!isNonNegInt(entry.bytes) || entry.bytes > SITE_FILE_MAX_BYTES) {
    return `${where}.bytes 必须是非负整数且 ≤ ${SITE_FILE_MAX_BYTES}（拿到 ${JSON.stringify(entry.bytes)}）`
  }
  return null
}

/**
 * 校验 api 代理请求（白名单）。
 *
 * **这是唯一允许"手机让电脑做事"的入口**，所以卡得很死：
 * 只 GET/POST、只 /api/ 开头、不许 `..`、不许绝对 URL、body 有上限。
 */
export function validateApiRequest(d) {
  if (!isStr(d.path)) return { ok: false, code: 'bad_frame', detail: 'api.request.path 缺失' }
  if (!API_METHODS.has(String(d.method || '').toUpperCase())) {
    return { ok: false, code: 'bad_frame', detail: `api.request.method 只允许 GET/POST，拿到 ${d.method}` }
  }
  if (!d.path.startsWith('/api/')) {
    return { ok: false, code: 'bad_frame', detail: `api.request.path 必须以 /api/ 开头，拿到 ${d.path}` }
  }
  if (d.path.includes('..') || d.path.startsWith('//') || /^[a-z]+:/i.test(d.path)) {
    return { ok: false, code: 'bad_frame', detail: `api.request.path 非法（含 .. / // / 协议头）：${d.path}` }
  }
  if (byteLength(d.body) > API_BODY_MAX_BYTES) {
    return { ok: false, code: 'payload_too_large', detail: `api.request.body 超过 ${API_BODY_MAX_BYTES} 字节` }
  }
  return { ok: true }
}

// ── 站点包重组 ──────────────────────────────────────────────────────

/**
 * 站点包分块重组器。
 *
 * 手机收到 `site.bundle.begin` → 若干 `chunk` → `end`，拼回完整 zip 并校验 sha256。
 * **任一步不对就整包作废**（保留旧版本），不做"部分可用"。
 */
export class BundleAssembler {
  #state = new Map() // bundleId → { meta, parts: Map<index, Buffer>, bytes }

  /**
   * 喂一条内层消息，返回状态。
   *
   * @returns {{status: 'begun'|'progress'|'complete'|'discarded'|'ignored', detail?: string, bundleId?: string, buffer?: Buffer, meta?: object}}
   */
  feed(inner) {
    const d = inner?.d ?? {}
    const id = d.bundleId
    if (!isStr(id)) return { status: 'ignored', detail: '没有 bundleId' }

    if (inner.k === 'site.bundle.begin') {
      const total = Number(d.totalBytes) || 0
      const chunks = Number(d.chunks) || 0
      if (total <= 0 || chunks <= 0) {
        return { status: 'discarded', bundleId: id, detail: 'totalBytes / chunks 非法' }
      }
      if (total > SITE_BUNDLE_MAX_BYTES) {
        return { status: 'discarded', bundleId: id, detail: `整包 ${total} 字节，超过上限 ${SITE_BUNDLE_MAX_BYTES}` }
      }
      this.#state.set(id, { meta: d, parts: new Map(), bytes: 0 })
      return { status: 'begun', bundleId: id, meta: d }
    }

    const st = this.#state.get(id)
    if (!st) return { status: 'ignored', bundleId: id, detail: '没收到 begin，忽略 chunk/end' }

    if (inner.k === 'site.bundle.chunk') {
      const index = Number(d.index)
      if (!Number.isInteger(index) || index < 0 || index >= st.meta.chunks) {
        this.#state.delete(id)
        return { status: 'discarded', bundleId: id, detail: `chunk index ${d.index} 越界（共 ${st.meta.chunks} 块）` }
      }
      const buf = Buffer.from(String(d.data ?? ''), 'base64')
      if (buf.length > SITE_CHUNK_BYTES) {
        this.#state.delete(id)
        return { status: 'discarded', bundleId: id, detail: `分块 ${buf.length} 字节，超过 ${SITE_CHUNK_BYTES}` }
      }
      if (st.parts.has(index)) {
        this.#state.delete(id)
        return { status: 'discarded', bundleId: id, detail: `分块 ${index} 重复` }
      }
      st.parts.set(index, buf)
      st.bytes += buf.length
      if (st.bytes > st.meta.totalBytes + 1024 * 1024) {
        this.#state.delete(id)
        return { status: 'discarded', bundleId: id, detail: '累计字节远超声明大小' }
      }
      return { status: 'progress', bundleId: id, detail: `${st.parts.size}/${st.meta.chunks}` }
    }

    if (inner.k === 'site.bundle.end') {
      this.#state.delete(id)
      if (st.parts.size !== st.meta.chunks) {
        return { status: 'discarded', bundleId: id, detail: `只收到 ${st.parts.size}/${st.meta.chunks} 块` }
      }
      const ordered = []
      for (let i = 0; i < st.meta.chunks; i++) ordered.push(st.parts.get(i))
      const buffer = Buffer.concat(ordered)
      if (buffer.length !== st.meta.totalBytes) {
        return { status: 'discarded', bundleId: id, detail: `拼出 ${buffer.length} 字节，声明 ${st.meta.totalBytes}` }
      }
      const actual = createHash('sha256').update(buffer).digest('hex')
      if (actual !== String(st.meta.sha256).toLowerCase()) {
        return { status: 'discarded', bundleId: id, detail: 'sha256 不符（包被改或传坏了）' }
      }
      return { status: 'complete', bundleId: id, buffer, meta: st.meta }
    }

    return { status: 'ignored', bundleId: id }
  }

  /** 放弃一个包（超时清理用）。 */
  drop(bundleId) {
    return this.#state.delete(bundleId)
  }

  get pending() {
    return this.#state.size
  }
}

/**
 * 把一个 Buffer 切成站点包分块（PC 端发时用）。
 *
 * @param {Buffer} buffer
 * @returns {string[]} base64 分块
 */
export function splitBundle(buffer, chunkBytes = SITE_CHUNK_BYTES) {
  const out = []
  for (let off = 0; off < buffer.length; off += chunkBytes) {
    out.push(buffer.subarray(off, Math.min(off + chunkBytes, buffer.length)).toString('base64'))
  }
  return out.length ? out : ['']
}

/** 站点包的 sha256（十六进制小写）。 */
export function bundleSha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

// ── 站点增量：内容哈希与分块 ────────────────────────────────────────

/**
 * 单个文件的**裸内容哈希**：`sha256(文件内容)` 的前 16 个 hex。
 *
 * ⚠️⚠️ 这里千万**不能**沿用 `hashBundleEntries` 的算法 —— 那个算的是
 * `sha256(relpath + '\0' + content)`（用 `\0` 防"路径+内容"边界撞车），
 * 是**打包哈希**的组成方式，不是 per-file 内容哈希。
 * Android 的 `SiteSyncLogic.sha256Prefix16(file.readBytes())` 只哈希内容本身，
 * 两边口径不一致的后果是：**每一个文件都 sha 不符 → 每次刷新都全量重下**，
 * 而且日志看起来完全正常（"本地命中 0，需要 8"）。
 *
 * @param {Buffer|Uint8Array} buffer 文件内容
 * @returns {string} 16 个小写 hex
 */
export function siteSha16(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, SITE_SHA_HEX)
}

/**
 * 把一份文件内容切成 `site.file` 的分块（base64）。
 *
 * 直接复用整包那套 `splitBundle`（同样的 base64 口径、空文件给 `['']` 一块），
 * 只是**块大小换成 512KB** —— 手机 `onFileChunk` 解码后超过这个数就整轮失败。
 *
 * @param {Buffer} buffer
 * @returns {string[]} base64 分块（至少一块）
 */
export function splitSiteFile(buffer) {
  return splitBundle(buffer, SITE_CHUNK_MAX_BYTES)
}

/**
 * 重组一个文件的所有分块（**和 Android `SiteSyncLogic.assembleFile` 逐条对齐**）。
 *
 * 返回 null = 缺块/多块/下标越界/总字节不符 —— **绝不返回半截数据**。
 * PC 侧平时不发文件只收文件，但有它才能把"分块能拼回原文件"写成断言
 * （否则"分块正确"只能靠真机肉眼验）。
 *
 * @param {Map<number, Buffer>} parts chunkIdx → 内容
 * @param {{chunks: number, bytes: number}} spec
 * @returns {Buffer|null}
 */
export function assembleFileChunks(parts, { chunks, bytes } = {}) {
  if (!Number.isInteger(chunks) || chunks < 1 || chunks > SITE_CHUNKS_MAX) return null
  if (!Number.isInteger(bytes) || bytes < 0 || bytes > SITE_FILE_MAX_BYTES) return null
  if (!(parts instanceof Map) || parts.size !== chunks) return null
  const ordered = []
  let total = 0
  for (let i = 0; i < chunks; i++) {
    const part = parts.get(i)
    if (!Buffer.isBuffer(part)) return null
    total += part.length
    ordered.push(part)
  }
  if (total !== bytes) return null
  return Buffer.concat(ordered, total)
}
