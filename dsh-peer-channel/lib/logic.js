/**
 * 手机通道 · 桥接逻辑（纯函数）
 *
 * **所有"决定说什么"的逻辑都在这里，`host.js` 只负责 I/O。**
 * 这样能脱离 DSH 测 —— 参考看门狗那条教训：把逻辑塞进 host.js 就没法测了。
 *
 * ## 三条设计约束（都是被真实事故教出来的）
 *
 * 1. **遥测数据必须自带时间范围与完整度**
 *    否则小星会拿"昨天的数据"当"今天"用，拿"半天数据"当"一整天"用。
 *    微信那次踩过类似的坑（注入文案误导），所以这里是硬性返回结构。
 *
 * 2. **注入文案要说清"怎么回"**
 *    它在手机上发的，回复要自动回手机。不说清的话它会去调 `wechat_push`，
 *    结果推到微信上去了（微信桥那次踩过一模一样的坑）。
 *
 * 3. **数字要带单位、要能一眼看出真假**
 *    "14520000" 没人看得懂，"4 小时 2 分"才看得懂。
 *    但**原始毫秒也要留着** —— 模型可能要算差值。
 */

import { dirname, join, sep } from 'node:path'

import { SITE_FILE_MAX_BYTES, SITE_MANIFEST_FILES_MAX } from './protocol.js'

/** 时区固定东八区。和手机上 `Asia/Shanghai` 一致，跨时区不改。 */
export const TZ_OFFSET_MS = 8 * 3600 * 1000

/** 回复长度上限（手机屏幕有限，太长要截断并明说）。 */
export const REPLY_MAX_CHARS = 1800

/**
 * 回传标记：小星这一轮"发给手机"的回复，第一行开头必须写它。
 *
 * ⚠️ **每个通道一个，互不通用**（微信是 `[[WECHAT]]`）。
 * 为什么不能共用：手机桥和微信桥跑在**同一个会话**上（都注入 session-76dabe2a），
 * 一轮正文如果两边都认，同一条回复会同时发到手机和微信 —— 而它本来只该去一个地方。
 *
 * 标记法是**放弃猜时序**换来的（见 `takeReplyBody` 的注释）。
 */
export const PHONE_REPLY_MARKER = '[[PHONE]]'

/** 老数据阈值：超过这么久没更新，标成 stale。 */
export const STALE_AFTER_MS = 24 * 3600 * 1000

// ── 时间 ────────────────────────────────────────────────────────────

/**
 * 把 epoch 毫秒转成东八区的 `YYYY-MM-DD`。
 *
 * ⚠️ **不能用 `toISOString().slice(0,10)`** —— 那是 UTC，晚上 8 点之后就会
 * 变成"明天"。这个坑在 qq 那边踩过（时间戳差一天）。
 */
export function dayKey(ts, offsetMs = TZ_OFFSET_MS) {
  const d = new Date(Number(ts) + offsetMs)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 东八区的小时（0-23）。 */
export function hourKey(ts, offsetMs = TZ_OFFSET_MS) {
  const d = new Date(Number(ts) + offsetMs)
  if (Number.isNaN(d.getTime())) return -1
  return d.getUTCHours()
}

/** 东八区的 ISO 时间串（带 `+08:00`，给模型看）。 */
export function isoShanghai(ts) {
  const d = new Date(Number(ts) + TZ_OFFSET_MS)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+08:00`
  )
}

/**
 * 某一天的数据完整度。
 *
 * - `complete` —— 已经过了那一天（数据应当齐全）
 * - `partial`  —— 就是今天，只到"现在"
 * - `stale`    —— 日期很旧（超过 2 天没新数据）
 *
 * @returns {'complete'|'partial'|'stale'|'unknown'}
 */
export function completenessOf(day, now = Date.now()) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return 'unknown'
  const today = dayKey(now)
  if (day === today) return 'partial'
  if (day > today) return 'unknown'
  // 日期比较（同为 YYYY-MM-DD，字典序 = 时间序）
  const yesterday = dayKey(now - 24 * 3600 * 1000)
  if (day === yesterday) return 'complete'
  return 'stale'
}

// ── 人类可读 ────────────────────────────────────────────────────────

/** 毫秒 → 「4 小时 2 分」/「39 分」/「8 秒」 */
export function humanDuration(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0))
  if (n < 1000) return `${n} 毫秒`
  const sec = Math.round(n / 1000)
  if (sec < 60) return `${sec} 秒`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} 分`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`
}

/** 字节 → 「290KB」/「1.2MB」 */
export function humanBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

/** 相对时间：「刚刚」/「12 分钟前」/「3 小时前」/「2 天前」 */
/** 容忍的时钟偏移（毫秒）。超过这个才认为时间戳真的不对。 */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000

export function humanAgo(ts, now = Date.now()) {
  const d = Number(now) - Number(ts)
  if (!Number.isFinite(d)) return '时间不对'
  // ⚠️ d < 0 表示「时间戳在未来」。**轻微的时钟偏移是常态** ——
  //    手机 / 服务器 / 电脑三台机器差几秒到几十秒太正常了。
  //    原来一律说「时间不对」，读起来像"设备坏了"，很误导
  //    （2026-10-23 排查日志时被这个措辞带偏过）。
  //    只有偏移大到不像时钟误差，才报异常。
  if (d < -CLOCK_SKEW_TOLERANCE_MS) return '时间不对'
  if (d < 60 * 1000) return '刚刚'
  if (d < 3600 * 1000) return `${Math.round(d / 60000)} 分钟前`
  if (d < 24 * 3600 * 1000) return `${Math.round(d / 3600000)} 小时前`
  return `${Math.round(d / 86400000)} 天前`
}

/** 一圈经纬度到「31.3412, 118.3811」 */
export function humanLatLon(lat, lon) {
  const ok = (v, max) => Number.isFinite(Number(v)) && Math.abs(Number(v)) <= max
  if (!ok(lat, 90) || !ok(lon, 180)) return '坐标非法'
  return `${Number(lat).toFixed(4)}, ${Number(lon).toFixed(4)}`
}

export function imageExtension(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (b.length >= 6 && ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii'))) return 'gif'
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  return null
}

export function attachmentFileName(name, bytes) {
  const original = String(name || 'attachment')
  const ext = imageExtension(bytes)
  if (!ext) return original
  return /\.[A-Za-z0-9]{1,8}$/.test(original) ? original.replace(/\.[A-Za-z0-9]{1,8}$/, `.${ext}`) : `${original}.${ext}`
}

// ── 斜杠命令 ────────────────────────────────────────────────────────

/**
 * 解析斜杠命令。
 *
 * **只认"整条消息就是一条命令"** —— 「我今天跑了 /status 一下」不算。
 * 这条规则是从微信桥那里继承的，为的是避免聊天里提个斜杠就误触发。
 *
 * @returns {{cmd: string, args: string} | null}
 */
export function parseCommand(text) {
  const m = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(String(text ?? '').trim())
  if (!m) return null
  return { cmd: m[1].toLowerCase(), args: (m[2] ?? '').trim() }
}

/**
 * 执行一条命令。**纯函数**：返回要回的文字，不产生副作用。
 *
 * @param {{cmd: string, args: string}} command
 * @param {{online?: boolean, lastSeen?: number|null, pendingConfirms?: number, stats?: object, killed?: boolean, now?: number}} state
 * @returns {{text: string, action?: 'none'}}
 */
export function runCommand(command, state = {}) {
  const now = state.now ?? Date.now()
  switch (command?.cmd) {
    case 'status':
      return { text: formatStatus(state, now), action: 'none' }
    case 'ping':
      return { text: `🏓 pong · 桥在线${state.online ? '（手机已连接）' : '（手机未连接）'}`, action: 'none' }
    case 'help':
      return { text: formatHelp(), action: 'none' }
    case 'stop':
    case 'resume':
      // 手机通道的 stop/resume 走文件停开关，由 host.js 执行
      return { text: '', action: command.cmd }
    default:
      return {
        text: `不认识的命令 /${command?.cmd}。可用：/status /ping /stop /resume /help`,
        action: 'none',
      }
  }
}

/** `/status` 的回复。 */
export function formatStatus(state = {}, now = Date.now()) {
  const s = state.stats ?? {}
  const lines = [
    '【手机桥】',
    `· 连接：${state.online ? '✅ 手机在线' : '⚠️ 手机未连接'}${state.lastSeen ? `（最后活动 ${humanAgo(state.lastSeen, now)}）` : ''}`,
    `· 待确认：${s.pendingConfirms ?? 0} 条${state.pendingConfirms ? ` · 待发：${state.pendingConfirms}` : ''}`,
    `· 落盘：消息 ${s.messages ?? 0} · 通知 ${s.notifications ?? 0} · 位置 ${s.locationSamples ?? 0} 条`,
    `· 使用时长 ${s.usageDays ?? 0} 天 · 步数 ${s.stepsDays ?? 0} 天`,
    `· 待发队列：${s.outbox ?? 0} 条`,
  ]
  if (state.killed) lines.push('· ⛔ 已被停用（发 /resume 恢复）')
  return lines.join('\n')
}

/** `/help`。 */
export function formatHelp() {
  return [
    '【手机桥命令】',
    '· /status —— 连接、落盘、待确认',
    '· /ping —— 只测通不通',
    '· /stop —— 停用（消息不再注入小星）',
    '· /resume —— 恢复',
    '· /help —— 这条',
    '',
    '平时直接说话就行，回复会自动发回手机。',
  ].join('\n')
}

// ── 注入给小星的文案 ────────────────────────────────────────────────

/**
 * 把一条手机消息变成要注入会话的正文。
 *
 * ⚠️ **必须写明"回复会自动回手机"** —— 微信桥那次踩过：注入文案没说清，
 * 小星就去调 `wechat_push`，把本该回微信的内容推到了错误的地方。
 *
 * ⚠️ **还必须要求它写回传标记**（2026-10-23 用户要求改的"土方法"）：
 * 桥不再认"哪一轮是手机触发的"（那个判定在真机时序下会失败，见 `takeReplyBody`），
 * 改成**让模型自己在第一行写 `[[PHONE]]`**，桥只看标记。
 * 三件事都要说清，否则它要么不写、要么担心用户看到：
 * · 为什么要写（桥靠它认"这条要发回手机"）
 * · 会被去掉（不让用户看到怪标记）
 * · 只在第一行开头（避免它插在正文中间、桥认不出）
 *
 * @param {{text?: string, imagePath?: string, attachments?: Array<{path: string, name?: string, mime?: string}>, kind: string, at?: number}} msg
 * @param {{now?: number}} [options]
 */
export function composeInjection(msg, { now = Date.now() } = {}) {
  const parts = [`【手机消息 · ${humanAgo(msg?.at ?? now, now)}】`]
  if (msg?.text) parts.push(msg.text)
  if (msg?.imagePath) parts.push(`[图片] ${msg.imagePath}（用 read_image 看）`)
  for (const attachment of msg?.attachments ?? []) {
    if (attachment.mime?.startsWith('image/')) {
      parts.push(`[图片] ${attachment.path}（用 read_image 看）`)
    } else {
      parts.push(`[文件] ${attachment.name || '附件'}：${attachment.path}`)
    }
  }
  parts.push('')
  parts.push('> 这是他在手机 App 里发的。**回复会自动发回他的手机**，不要调 wechat_push。')
  parts.push('>')
  parts.push(`> **你这一轮的最后回复必须以 \`${PHONE_REPLY_MARKER}\` 开头**（第一行只放这个标记，换行之后才是给他看的内容）。`)
  parts.push('> 标记是为了让桥知道"这条要发回手机"，它会被自动去掉、不会出现在他手机上。')
  return parts.join('\n')
}

/**
 * 把会话输出裁成能发到手机的文本。
 *
 * 手机屏幕有限，太长要截断**并明说截断了**（不能假装完整）。
 *
 * @returns {{text: string, truncated: boolean, origChars: number}}
 */
export function composeReply(text, maxChars = REPLY_MAX_CHARS) {
  const raw = String(text ?? '').trim()
  const origChars = raw.length
  if (origChars <= maxChars) return { text: raw, truncated: false, origChars }
  return {
    text: `${raw.slice(0, maxChars)}\n\n…（截断，原文 ${origChars} 字）`,
    truncated: true,
    origChars,
  }
}

// ── 遥测给模型看的结构 ──────────────────────────────────────────────
//
// ⚠️ 全部带 `range` / `timezone` / `completeness` —— 这是硬性要求，
// 因为这三样缺任何一样，模型就会误读时间范围。

function rangeOf(days, now) {
  const oldest = days.length ? days[days.length - 1].day : dayKey(now)
  const newest = days.length ? days[0].day : dayKey(now)
  return { from: `${oldest}T00:00:00+08:00`, to: `${newest}T23:59:59+08:00` }
}

/**
 * 使用时长 → 给模型的返回。
 *
 * @param {Array<{day,totalScreenMs,unlockCount,apps,hourly}>} days
 */
export function formatUsageForModel(days = [], now = Date.now()) {
  const list = Array.isArray(days) ? days : []
  return {
    range: rangeOf(list, now),
    timezone: 'Asia/Shanghai',
    completeness: list.length ? completenessOf(list[0].day, now) : 'unknown',
    unit: '毫秒',
    note: list.length && completenessOf(list[0].day, now) === 'partial' ? '今天还没过完，这是到目前为止的数据。' : null,
    days: list.map((d) => ({
      day: d.day,
      totalScreenMs: d.totalScreenMs,
      totalText: humanDuration(d.totalScreenMs),
      unlockCount: d.unlockCount ?? null,
      topApps: (d.apps ?? []).slice(0, 10).map((a) => ({
        pkg: a.pkg,
        label: a.label || a.pkg,
        ms: a.ms,
        text: humanDuration(a.ms),
      })),
      hourlyMs: d.hourly ?? [],
    })),
  }
}

/**
 * 位置 → 给模型的返回。
 *
 * ⚠️ 必须带精度（`accM`）—— 室内定位可能差几百米，
 * 不告诉模型精度，它会拿一个误差 500 米的点说"他在图书馆"。
 */
export function formatLocationForModel(samples = [], { hours = 6, now = Date.now() } = {}) {
  const list = Array.isArray(samples) ? samples : []
  const poorest = list.reduce((acc, s) => Math.max(acc, Number(s.accM) || 0), 0)
  return {
    range: { from: isoShanghai(now - hours * 3600 * 1000), to: isoShanghai(now) },
    timezone: 'Asia/Shanghai',
    completeness: list.length ? 'partial' : 'empty',
    count: list.length,
    worstAccuracyM: poorest || null,
    note:
      list.length === 0
        ? '这个时间窗内没有位置采样（可能没授权定位、或手机在 Doze 里被推迟了）。'
        : poorest > 200
          ? `⚠️ 精度较差（最差 ${Math.round(poorest)} 米），室内定位可能偏，别拿它下"在哪个房间"的结论。`
          : null,
    samples: list.map((s) => ({
      at: isoShanghai(s.ts),
      ts: s.ts,
      lat: s.lat,
      lon: s.lon,
      text: humanLatLon(s.lat, s.lon),
      accM: s.accM ?? null,
      mode: s.mode ?? null,
    })),
  }
}

/** 步数 → 给模型的返回。 */
export function formatStepsForModel(days = [], now = Date.now()) {
  const list = Array.isArray(days) ? days : []
  const total = list.reduce((a, d) => a + (Number(d.steps) || 0), 0)
  return {
    range: rangeOf(list, now),
    timezone: 'Asia/Shanghai',
    completeness: list.length ? completenessOf(list[0].day, now) : 'unknown',
    totalSteps: total,
    averageSteps: list.length ? Math.round(total / list.length) : 0,
    note:
      list.length && completenessOf(list[0].day, now) === 'partial'
        ? '今天还没过完，这是到目前为止的步数。'
        : null,
    days: list.map((d) => ({ day: d.day, steps: d.steps, hourly: d.hourly ?? [] })),
  }
}

/**
 * 设备状态 → 给模型的返回。
 *
 * `online` 由**连接状态**决定，不是由最后一条状态数据决定
 * —— 手机上一条状态可能是 3 小时前的，但它现在已经断线了。
 */
export function formatDeviceForModel({ status = null, online = false, lastSeen = null, now = Date.now() } = {}) {
  return {
    online: Boolean(online),
    lastSeen: lastSeen ? isoShanghai(lastSeen) : null,
    lastSeenText: lastSeen ? humanAgo(lastSeen, now) : null,
    timezone: 'Asia/Shanghai',
    status: status
      ? {
          at: isoShanghai(status.ts),
          batteryPct: status.batteryPct,
          charging: status.charging,
          screenOn: status.screenOn,
          network: status.network,
          doze: status.doze,
          appVersion: status.appVersion,
        }
      : null,
    note: online
      ? null
      : '手机现在**没连上**（离线/被杀后台）。消息会排队，等它上线再送；但**别指望现在能推到它屏幕上**。',
  }
}

// ── 去重指纹 ────────────────────────────────────────────────────────

/**
 * 内层消息的去重指纹。
 *
 * 为什么不用消息 `id`：`id` 已经在外层信封里被 `SeenWindow` 用了；
 * 这里再算一层是防「同一条业务消息被两端各包一次」（比如重连补投时换了新 id）。
 */
export function fingerprint(inner) {
  const k = inner?.k ?? '?'
  const d = inner?.d ?? {}
  switch (k) {
    case 'notify.confirm':
      return `${k}|${d.pushId}|${d.actionId}`
    case 'notify.dismissed':
      return `${k}|${d.pushId}|${d.how}`
    case 'telemetry.usage':
      return `${k}|${d.day}`
    case 'telemetry.steps':
      return `${k}|${d.day}`
    case 'site.bundle.ack':
      return `${k}|${d.bundleId}`
    default:
      return `${k}|${d.id ?? d.ts ?? ''}|${String(d.text ?? '').slice(0, 40)}`
  }
}

/**
 * 从 `assistant/message` 事件里取出**该发给用户的正文**。
 *
 * ## ⚠️ 这里踩过一个严重的坑（2026-10-22）
 *
 * 第一版写的是：
 *
 * ```js
 * .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
 * ```
 *
 * 多出来的 `|| typeof p.text === 'string'` 是致命的：**reasoning（思考）片段
 * 也有 `text` 字段**，于是被一起捞进去 —— 结果手机上收到的是模型的**内心独白**：
 *
 * ```
 * → 手机  chat.reply  'He says "你好" via phone app at 20:47. Reply short. Maybe brie…'
 * ```
 *
 * **判断只能认 `type === 'text'`**，不能靠"有没有 text 字段"猜。
 * 微信桥那边一直是对的，这里是照抄它的判据。
 *
 * @param {{data?: {message?: {content?: unknown}}}} event
 * @returns {string} 没有可读正文就返回 ''
 */
export function extractAssistantText(event) {
  const message = event?.data?.message
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    // ★ 只认 type === 'text'。**不要**放宽成 `|| typeof part.text === 'string'` ——
    //   那会把 reasoning 片段也当成正文发出去。
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

/** 把标记文本转义成能安全嵌进正则的字面量。 */
function escapeForRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 「标记在第一行开头」的判据。
 *
 * 允许的宽容度（都写在这里，别散到调用方）：
 * · 开头有空白 / 换行（模型常先空一行）
 * · 标记被**反引号**包住：`` `[[PHONE]]` `` 或 ```` ```[[PHONE]]``` ````（最多 3 个）
 * · 大小写不同（`[[Phone]]` 也认 —— 抄错大小写不该让整条回复丢掉）
 *
 * 捕获组 1 = 开头那串反引号，用来决定结尾要不要配平。
 */
function markerAtStart(marker) {
  // 2026-11-09：模型常把标记写成 `**[[PHONE]]**` / `> [[PHONE]]` / 反引号包住 ——
  // 只许可**紧贴开头的一小串装饰**（空白 + 最多 3 反引号 + 引用符 + 加粗/斜体），
  // 装饰后面的标记仍必须紧跟开头；中间夹了别的正文就还是判"不在开头"。
  // 捕获组 1 = 开头那串装饰，捕获组 2 = 反引号数量（决定结尾要不要配平）。
  return new RegExp('^\\s*([`*_>]{0,4}\\s*`{0,3})\\s*' + escapeForRegex(marker), 'i')
}

/**
 * 从这一轮的正文里判定「这是不是发给手机/微信的回复」，是就剥掉标记返回正文。
 *
 * ## ⚠️ 为什么用标记，而不是「回合认领」（2026-10-23 真机实测后改的）
 *
 * 之前试过认领"手机消息触发的那一轮"：注入后记下**下一个 `turn/start` 的回合号**，
 * 之后只认这个回合的 `assistant/message` 与 `turn/end`。
 * 真机（`session-76dabe2a`，turn=126）的时序是：
 *
 * ```
 * 11:02:55  turn/start   turn=126
 * 11:02:55  user/message            ← **user/message 在 turn/start 之后**
 * 11:02:59  turn/end     turn=126
 * ```
 *
 * 认领的前提是"注入那一刻之后第一个 turn/start 就是手机那一轮"，实际上有两个问题：
 *
 * · **顺序是反的**：`turn/start` 先到，`user/message` 晚 21 毫秒才到；而"认领下一个
 *   turn/start"的记号是在**注入那一刻**写的，注入又是 `await`（followup + flush）——
 *   这一轮完全可能在记号写下去之前就开了。
 * · **失败是静默的**：`turn/end` 上认领不匹配、或者"没在等回复"，两条分支都只 `return`，
 *   **一个字都不写日志** —— 手机上一条回复都收不到，日志里也查不出任何痕迹。
 *
 * （把会话日志解出来逐条对，`assistant/message` 其实**带着** `data.turn`，
 *   所以"回合号一定对不上"不是唯一解释；恰恰因为说不清，才不再猜。）
 *
 * 标记法**不猜时序**：模型自己在第一行开头写标记，桥只看"这一轮正文是不是以标记开头"。
 * 判错的代价也被限制住了 —— 没标记 = 不发 + 记一条能排查的日志（见 host.js）。
 *
 * ## 四种结果
 *
 * | why | matched | 含义 |
 * |---|---|---|
 * | `ok` | true | 认了，`body` 是剥掉标记的正文 |
 * | `empty-body` | true | 只有标记没有正文（模型空回合）→ 不发 |
 * | `marker-not-at-start` | false | 写了标记但不在开头（如 `好的。[[PHONE]]正文`）→ **不认**，当模型没遵守格式 |
 * | `no-marker` | false | 压根没有本通道的标记（定时唤醒 / 跨实例注入 / 微信那一轮） |
 *
 * @param {string} full 这一轮攒下的正文（多 step 时已按顺序拼好）
 * @param {string} marker 本通道的标记（`PHONE_REPLY_MARKER` / `WECHAT_REPLY_MARKER`）
 * @returns {{matched: boolean, body: string, why: 'ok'|'no-marker'|'marker-not-at-start'|'empty-body'}}
 */
export function takeReplyBody(full, marker) {
  const text = String(full ?? '').trim()
  const tag = String(marker ?? '')
  // 没有正文 / 没给标记：都算"没有标记"，调用方据此记日志
  if (!text || !tag) return { matched: false, body: '', why: 'no-marker' }

  const hit = markerAtStart(tag).exec(text)
  if (hit) {
    let rest = text.slice(hit[0].length)
    const deco = hit[1] ?? ''
    // 开头装饰串里的反引号数量（决定结尾要不要配平）
    const ticks = (deco.match(/`/g) || []).length
    // 成对收尾：`**[[PHONE]]**` 的收尾 `**`（只在开头装饰也带同种符号时剥，
    // 否则正文自己以 **加粗** 开头会被误吃）
    for (const sym of ['**', '__', '*', '_']) {
      if (deco.includes(sym) && rest.startsWith(sym)) {
        rest = rest.slice(sym.length)
        break
      }
    }
    if (deco.includes('>')) rest = rest.replace(/^\s*>?\s*/, '')
    if (ticks > 0) {
      // 标记被反引号包住 → 把**配平的那几个**反引号也剥掉。
      // 只剥"最多 ticks 个"而不是贪婪吃光：正文自己以行内代码开头时不会被吃掉。
      rest = rest.replace(new RegExp('^\\s*`{0,' + ticks + '}\\s*'), '')
      // 代码块写法（```` ```[[PHONE]]\n正文\n``` ````）的收尾围栏也一起剥
      rest = rest.replace(new RegExp('\\s*`{0,' + ticks + '}\\s*$'), '')
    }
    const body = rest.trim()
    // 认了但没正文 = 模型只发了标记。**不能**把空消息发到手机上（那是"已读不回"的观感）
    return body ? { matched: true, body, why: 'ok' } : { matched: true, body: '', why: 'empty-body' }
  }

  // 标记在别处 → 模型没遵守"只在第一行开头"。**不猜意图**：不认，但要让日志说清是哪一种。
  return {
    matched: false,
    body: '',
    why: new RegExp(escapeForRegex(tag), 'i').test(text) ? 'marker-not-at-start' : 'no-marker',
  }
}

/**
 * 日志里用的正文开头预览：**只截前 `max` 字**。
 *
 * 为什么必须截：整段对话灌进日志既没用又危险（私密内容落盘、文件涨得飞快）。
 * 但"有正文却一个字都没发"这种故障，**不给开头就等于没记** —— 排查时只能靠猜。
 *
 * 换行/连续空白压成单个空格，保证一条日志只占一行（多行日志 grep 起来很痛苦）。
 *
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function previewHead(text, max = 40) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!one) return ''
  return one.length <= max ? one : `${one.slice(0, max)}…`
}

// ── 站点包：省流量的推送决策 ────────────────────────────────────────
//
// ## 为什么要有这一节
//
// 手机和中继之间**按流量计费**，而站点包是 203 KB 一个的全量 zip。
// 以前不管内容变没变，每次双击「日程」/「英语」tab都推一遍 —— 一天刷十次就是 2 MB 白花。
//
// 但"省流量"和"绝不漏推"是一对矛盾：判错的代价不对称 ——
//   · 多推一次 = 浪费 203 KB（能忍）
//   · 漏推一次 = 手机上永远是旧版，而且**没有任何报错**（忍不了）
// 所以这里的每条规则都往"宁可多推"偏，除了"hash 完全相同"这一条硬证据。

/**
 * 站点包要不要推？（纯函数，可测）
 *
 * @param {string|null|undefined} metaHash 刚打出来的包的内容 hash（读不到 = null）
 * @param {string|null|undefined} lastPushedHash 上次**手机 ack 成功**记下的 hash
 * @param {{force?: boolean}} [options] `force` = 逃生口，强制全推
 * @returns {{push: boolean, reason: 'unchanged'|'changed'|'never_pushed'|'no_meta'|'forced'}}
 */
export function planBundlePush(metaHash, lastPushedHash, { force = false } = {}) {
  // 逃生口优先：手机说"强制刷新"就必须真的推，哪怕 hash 一样
  if (force) return { push: true, reason: 'forced' }

  const meta = typeof metaHash === 'string' ? metaHash.trim().toLowerCase() : ''
  // 读不到 meta（老版本打的包 / 文件坏了 / 写了一半）→ 不知道变没变。
  // **不能当成"没变化"** —— 那会永远不推。宁可全推。
  if (!meta) return { push: true, reason: 'no_meta' }

  // hash 是十六进制，大小写不敏感（PC 写小写，但别因为大小写白推一次）
  const last = typeof lastPushedHash === 'string' ? lastPushedHash.trim().toLowerCase() : ''
  // 只有"两边都是非空、且逐字相同"才敢不发。空字符串不算"相同"。
  if (last && last === meta) return { push: false, reason: 'unchanged' }
  return { push: true, reason: last ? 'changed' : 'never_pushed' }
}

/** `planBundlePush` 的布尔版（规格里点名的那个函数名）。 */
export function shouldPushBundle(metaHash, lastPushedHash, options) {
  return planBundlePush(metaHash, lastPushedHash, options).push
}

/**
 * 收到 `site.bundle.ack` 之后，`lastPushedHash` 该落成什么？（纯函数，可测）
 *
 * ## 规则只有三条，但每条都对着一个"手机会停在旧版"的事故
 *
 * 1. **ack 的 bundleId 对不上 → 什么都别动**（旧包的迟到 ack 不能替新包背书）
 * 2. **`ok !== true` → 清空**（推到一半失败/手机拒收 = 没推过，下次重推）
 * 3. **`ok === true` → 落盘这个 hash**（这才是"手机上真的是这个版本"的唯一证据）
 *
 * @param {{inFlightHash?: string|null, inFlightBundleId?: string|null, ackBundleId?: string|null, ok?: boolean}} s
 * @returns {{action: 'none'|'persist'|'clear', hash: string|null, why: string}}
 */
export function pushedHashAfterAck({ inFlightHash, inFlightBundleId, ackBundleId, ok } = {}) {
  const hash = typeof inFlightHash === 'string' ? inFlightHash.trim() : ''
  // 没在发（或这个包没有 hash：meta 读不到时照样推了）→ 没有可落的东西。
  // 注意：unset ≠ clear。这里不动盘上的旧值，等下一次 ack 再说。
  if (!hash) return { action: 'none', hash: null, why: '没有在发的包 / 这个包没有 hash，落不了' }
  if (!ackBundleId || ackBundleId !== inFlightBundleId) {
    return { action: 'none', hash: null, why: 'ack 的 bundleId 对不上（旧包的迟到 ack），不动状态' }
  }
  if (ok !== true) return { action: 'clear', hash: null, why: '手机拒收或没推完 → 当作没推过，下次重推' }
  return { action: 'persist', hash, why: '手机确认收到' }
}

/**
 * 这次 `site.refresh` 是不是在要"强制全推"？（纯函数，可测）
 *
 * 手机端现在没有这个 UI，但接口先留好 —— 以后加"强制刷新"按钮不用改 PC。
 * 三种写法都认，因为手机/规格/人手工造的 reason 未必统一：
 *   - `d.force: true`（最直接）
 *   - `d.reason: 'force'` / `'forced'` / `'pull_to_refresh?force=1'`（字符串里带 force）
 *   - `d.reason: { force: true }`（reason 是对象时）
 *
 * ⚠️ 判宽一点是**故意的**：误判成 force 只是多推 203 KB，漏判则永远推不了。
 */
export function wantsForcePush(d) {
  const yes = (v) => v === true || v === 1 || v === '1' || v === 'true'
  if (yes(d?.force)) return true
  const reason = d?.reason
  if (typeof reason === 'string') return /force/i.test(reason)
  if (reason && typeof reason === 'object') return yes(reason.force) || yes(reason.forcePush)
  return false
}

/**
 * 读 `site-bundle.meta.json` 的文本 → 规范化后的 meta（读不懂返回 null）。
 *
 * 为什么要在 host 侧再校验一遍：meta 是磁盘上的文件，可能是旧版本写的、
 * 可能是打包写了一半的。**读不懂就必须返回 null**，让调用方走"全推"分支，
 * 而不是拿一个 undefined hash 去和 lastPushedHash 比 —— 那会恰好比成"没变化"。
 *
 * ## `files` 的两种形状（2026-10-23）
 *
 * - **新**：`[{path, sha256, bytes}]` —— 字段名对齐 Android `SiteFileEntry`，
 *   增量同步靠它才知道"手机缺哪个文件、缺的那份该是什么 sha"
 * - **旧**：`['index.html', ...]` —— 老包只有路径。**能读，但 `files` 返回空数组**
 *   （没有 sha 就发不出 manifest；发出去 Android 的 `validateManifest` 会整份拒绝，
 *   然后手机卡在"每次都失败"上）。空数组会让调用方走全量 zip，老包照样能推。
 *
 * ⚠️ 只要有一项不合法就**整份作废**（`files: []`）：清单是手机判断"缺什么"的
 *    唯一依据，错一条就可能装出半个站点 —— 那还不如退回整包替换。
 *
 * @param {string|object} text
 * @returns {{hash: string, bytes: number, fileCount: number, builtAt: number|null, files: {path: string, sha256: string, bytes: number}[]}|null}
 */
export function parseBundleMeta(text) {
  let raw
  try {
    raw = typeof text === 'string' ? JSON.parse(text.replace(/^\uFEFF/, '')) : text
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const hash = typeof raw.hash === 'string' ? raw.hash.trim().toLowerCase() : ''
  // 规格：sha256 的前 16 个 hex 字符。形状不对就当读不懂。
  if (!/^[0-9a-f]{16}$/.test(hash)) return null
  const bytes = Number.isFinite(raw.bytes) && raw.bytes > 0 ? raw.bytes : 0
  const files = normalizeMetaFiles(raw.files)
  const fileCount =
    Number.isInteger(raw.fileCount) && raw.fileCount > 0
      ? raw.fileCount
      : Array.isArray(raw.files)
        ? raw.files.length
        : 0
  const builtAt = Number.isFinite(raw.builtAt) ? raw.builtAt : null
  return { hash, bytes, fileCount, builtAt, files }
}

/**
 * meta.files → 规范化的文件表（任何一项不合法 → 空数组 = 这份 meta 发不出清单）。
 *
 * @param {unknown} raw
 * @returns {{path: string, sha256: string, bytes: number}[]}
 */
function normalizeMetaFiles(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return []
  if (raw.length > SITE_MANIFEST_FILES_MAX) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    // 老 meta 是 `string[]`：认得出来（typeof === 'string'），但没有 sha → 不可用
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const path = typeof item.path === 'string' ? item.path : ''
    // 路径必须过白名单：它会被 join 到 site-bundle-files 下面去读文件
    if (validateSitePath(path) !== null) return []
    if (seen.has(path)) return []
    seen.add(path)
    const sha256 = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : ''
    if (!/^[0-9a-f]{8,64}$/.test(sha256)) return []
    const bytes = item.bytes
    // -1（未知尺寸）**不接受**：增量同步要靠它校验拼出来的字节数，
    // 不知道尺寸就等于没法确认"这个文件收全了"。新打包工具一定写真实字节数。
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > SITE_FILE_MAX_BYTES) return []
    out.push({ path, sha256, bytes })
  }
  return out
}

/**
 * 站点包状态文件的**下一个内容**（纯函数，可测）。
 *
 * 抽出来是为了让"ack 失败到底会不会把盘上的 hash 改掉"能被断言，
 * 而不是只能读日志猜。`lastPushedHash: null` 是**显式的"当作没推过"**，
 * 和"patch 里没这个字段（保持原值）"必须能区分开 —— `{...base, ...patch}` 正好做到。
 *
 * @param {object|null|undefined} current 现在盘上的内容
 * @param {object} patch 要改的字段
 * @param {number|Date} [now]
 */
export function nextPushState(current, patch, now = Date.now()) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
  return { ...base, ...(patch ?? {}), updatedAt: new Date(now).toISOString() }
}

/**
 * 推送决策 → 一行日志文案。
 *
 * 为什么要抽成函数并测它：**"没变化就不推"最大的副作用是"以后查不出为什么没推"**。
 * 日志里必须带 hash 和判定原因，否则半年后只能猜。
 *
 * @param {{push: boolean, reason: string}} plan
 * @param {{hash?: string, bytes?: number, fileCount?: number}|null} meta
 */
export function describeBundlePush(plan, meta) {
  const hash = meta?.hash ?? '未知'
  const bytes = meta?.bytes ?? 0
  const files = meta?.fileCount ?? 0
  switch (plan?.reason) {
    case 'unchanged':
      return `站点包没变化（hash ${hash}，${bytes} 字节 / ${files} 个文件），不发 —— 只回 site.up_to_date`
    case 'forced':
      return `手机要求强制全推（hash ${hash}，${bytes} 字节）`
    case 'no_meta':
      return '站点包 meta 读不到（没打包过 / 文件坏了 / 写了一半）—— 宁可全推，不能不发'
    case 'never_pushed':
      return `这个包还从没被手机确认过（hash ${hash}，${bytes} 字节）—— 全推`
    default:
      return `站点包变了（hash ${hash}，${bytes} 字节）—— 全推`
  }
}

// ── 站点**增量**同步（2026-10-23 加，安卓端 7543cf1 已实现）──────────
//
// ## 一图说清两条路的关系
//
// ```
// site.refresh { have, reason }
//      │
//      ├─ meta 读不到 / 没有原文件目录 / 老 App（不带 have）→ site.bundle.* 整包 zip（老路，原样保留）
//      ├─ have == meta.hash                                → site.up_to_date（~100 字节）
//      └─ 其余                                             → site.manifest（清单）
//                                                              │
//                                       手机自己算差集 → site.files.wanted { hash, paths }
//                                                              │
//                                           逐文件读 → 512KB 分块 → site.file*N + site.file.done
// ```
//
// ## 为什么 PC 侧不记"手机有哪些文件"
//
// 只有手机知道它本地有什么（清单 + 现场 rehash 都在它那边）。PC 记一份副本
// 就等于多一个**会过期的真相**：文件被人手改、App 被清数据、清单被删……
// PC 兜不住，而手机下一次刷新就会自报 `have`。所以 PC 只负责"给清单、给文件"，
// **一个字节的差集都不算**。

/** 未压缩原文件的目录名（和 zip / meta 同目录）。 */
export const SITE_FILES_DIR_NAME = 'site-bundle-files'

/** `site-bundle.zip` → 同目录下的 `site-bundle-files/`（打包工具和 host 共用这一个口径）。 */
export function siteFilesDirOf(zipPath) {
  return join(dirname(String(zipPath)), SITE_FILES_DIR_NAME)
}

/**
 * 清单里的相对路径校验；返回 null = 合法，否则返回人话原因。
 *
 * **这是防目录穿越的第一道门**（第二道是 `planSiteWanted` 的"必须在清单里"，
 * 第三道是 host 里 `resolve` 之后的父子目录比对）。三道都留着不是啰嗦：
 * 这条路径最终会 `join` 到磁盘上，错一次就是读任意文件。
 *
 * 规则逐条抄 Android `SiteSyncLogic.validateRelativePath`（Android 内部存储是 ext4，
 * 除 `/` 与 NUL 外都能当文件名，所以中文/空格/emoji 都放行）：
 * 拒空、拒绝对路径、拒 `..`、拒 `.`、拒空段（`a//b`）、拒反斜杠、拒控制字符、拒超长。
 *
 * @param {string} path
 * @returns {string|null}
 */
export function validateSitePath(path) {
  if (typeof path !== 'string') return 'not a string'
  if (path.length === 0) return 'empty path'
  if (path.length > 512) return `path too long (${path.length})`
  if (path.startsWith('/')) return `absolute path: ${briefPath(path)}`
  if (/^[A-Za-z]:/.test(path)) return `windows absolute path: ${briefPath(path)}`
  if (path.includes('\\')) return `backslash in path: ${briefPath(path)}`
  for (const ch of path) {
    const code = ch.codePointAt(0)
    if (code < 0x20 || code === 0x7f) return `control char in path: ${briefPath(path)}`
  }
  for (const seg of path.split('/')) {
    if (seg.length === 0) return `empty segment in path: ${briefPath(path)}`
    if (seg === '.' || seg === '..') return `dot segment in path: ${briefPath(path)}`
    if (seg.length > 255) return `segment too long: ${briefPath(path)}`
  }
  return null
}

/**
 * 把一段可能来自手机的字符串压成**能安全写进日志**的一行。
 *
 * 为什么需要：wanted 里的路径是手机可控的。带换行/控制字符的路径能伪造日志行
 * （"看起来像另一条记录"），排查时会被带偏。截断则防一条 512 字符的恶意路径刷屏。
 */
export function briefPath(value, max = 120) {
  const s = typeof value === 'string' ? value : String(value)
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f\u007f]/g, '·')
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** 两个 hash 是否同一版（空串永远不算 —— 空串是"我不知道"）。对齐 Android `isUpToDate`。 */
export function isUpToDateHash(localHash, remoteHash) {
  const l = typeof localHash === 'string' ? localHash.trim().toLowerCase() : ''
  const r = typeof remoteHash === 'string' ? remoteHash.trim().toLowerCase() : ''
  if (!l || !r) return false
  return l === r
}

/**
 * `site.refresh` 该回什么？（纯函数，可测）
 *
 * @param {{hash: string, files: object[], bytes: number, fileCount: number}|null} meta
 * @param {string|undefined} have 手机自报的本地 hash。**`undefined` = 老 App**（新 App 一定有这个字段，哪怕是空串）
 * @param {{force?: boolean, filesAvailable?: boolean}} [options]
 * @returns {{action: 'bundle'|'up_to_date'|'manifest', reason: string}}
 */
export function planSiteRefresh(meta, have, { force = false, filesAvailable = true } = {}) {
  // ① meta 读不到 / 是老格式（files 是 string[]）→ 不知道每个文件的 sha，发不出清单。
  //    **必须**退回整包 zip：这条路上"多花 200KB"总比"手机永远收不到更新"好。
  if (!meta || !meta.hash) return { action: 'bundle', reason: 'no_meta' }
  if (!Array.isArray(meta.files) || meta.files.length === 0) return { action: 'bundle', reason: 'no_files' }

  // ② 未压缩原文件目录不在（新打的包才有）→ 增量读不到内容，也只能退回整包。
  //    注意这一条要和 ① 分开记原因：日志里"少了哪个目录"和"meta 坏了"是两种修法。
  if (!filesAvailable) return { action: 'bundle', reason: 'no_files_dir' }

  // ③ `have` **缺失** = 老 App（安卓 7543cf1 之前，`SiteFrames.refresh` 还没有 have 字段）。
  //    老 App 不认识 `site.manifest`，收到会当未知类型丢掉 —— 那就等于"永远不更新"。
  //    所以按"缺字段"而不是按"空串"判老客户端：新 App 没同步过时发的是**空串**。
  if (have === undefined) return { action: 'bundle', reason: 'legacy_client' }

  // ④ 手机自报的 hash 就是当前这一版 → 只回 ~100 字节。
  //    `force` 时不认这条：那是"我怀疑本地坏了，把清单重新给我"的逃生口。
  if (!force && isUpToDateHash(have, meta.hash)) return { action: 'up_to_date', reason: 'have_matches' }

  // ⑤ 其余一律发清单（含**全部**文件）。PC 不知道手机有哪些文件，
  //    让手机自己按 sha 算差集 —— 它算完一个都不缺就不发 wanted，等于零下载。
  return { action: 'manifest', reason: force ? 'forced' : 'diff' }
}

/** `planSiteRefresh` → 一行日志（"为什么没推"必须写清，否则半年后只能猜）。 */
export function describeSiteRefresh(plan, meta, have) {
  const hash = meta?.hash ?? '未知'
  const files = meta?.files?.length ?? meta?.fileCount ?? 0
  const haveText = have === undefined ? '(老 App，不带 have)' : have === '' ? '(空串 = 没同步过)' : have
  switch (plan?.action) {
    case 'up_to_date':
      return `站点已经是这一版（hash ${hash}，手机 have=${haveText}）—— 只回 site.up_to_date`
    case 'manifest':
      return `发站点清单（hash ${hash}，${files} 个文件，手机 have=${haveText}，原因 ${plan.reason}）—— 手机自己算差集`
    case 'bundle':
      switch (plan.reason) {
        case 'no_files_dir':
          return `没有 ${SITE_FILES_DIR_NAME}/（增量读不到原文件）—— 走整包 zip`
        case 'no_files':
          return `meta 里的 files 是空的或老格式（只有路径没有 sha）—— 发不出清单，走整包 zip`
        case 'no_meta':
          return '站点包 meta 读不到（没打包过 / 文件坏了 / 写了一半）—— 走整包 zip'
        case 'legacy_client':
          return '手机不带 have（老 App 不认识 site.manifest）—— 走整包 zip'
        default:
          return `走整包 zip（${plan.reason}）`
      }
    default:
      return `站点刷新计划不明（${plan?.action}）`
  }
}

/**
 * 手机要的那些文件，能不能给？（纯函数，可测）
 *
 * **任何一条不合法就整条 wanted 作废**，不做"跳过坏的那一个继续发"：
 * 手机收到 `site.file.done` 时会要求"wanted 里每个文件都到位且校验通过"，
 * 少一个就整轮失败 —— 我们跳过坏的那一个，结果一样是失败，只是白花流量。
 *
 * @param {{wantedHash?: string, meta?: object|null, paths?: unknown, maxFiles?: number, maxBytes?: number}} req
 * @returns {{action: 'serve'|'ignore'|'reject', entries?: object[], bytes?: number, why: string}}
 */
export function planSiteWanted({ wantedHash, meta, paths, maxFiles, maxBytes } = {}) {
  // ① 没 meta = 现在没有可信的清单（刚重新打包 / 文件被删）→ **忽略**而不是拒绝：
  //    手机那边会看门狗超时后重新 refresh，那时 PC 拿到的是新 hash，天然是干净的一轮。
  if (!meta || !meta.hash || !Array.isArray(meta.files) || meta.files.length === 0) {
    return { action: 'ignore', why: '现在没有可用的站点包 meta —— 这次 wanted 作废，让手机重新 refresh' }
  }

  // ② hash 对不上 = PC 这边已经换包了，手机要的是上一版。
  //    这时按旧清单发文件，手机拼出来的站点会和它的 hash 混着 —— **必须忽略**。
  const want = typeof wantedHash === 'string' ? wantedHash.trim().toLowerCase() : ''
  if (!want || want !== meta.hash) {
    return {
      action: 'ignore',
      why: `wanted.hash=${want || '(空)'} 与当前 meta.hash=${meta.hash} 不符（PC 变过了）—— 忽略，让手机重新 refresh`,
    }
  }

  if (!Array.isArray(paths)) return { action: 'reject', why: 'paths 不是数组' }

  // 去重（保留顺序）：重复只会让同一个文件发两遍，纯浪费流量，没必要为它整条作废
  const seen = new Set()
  const uniq = []
  for (const p of paths) {
    if (typeof p !== 'string' || p.length === 0) {
      return { action: 'reject', why: `paths 里有非字符串或空项：${JSON.stringify(p)}` }
    }
    if (!seen.has(p)) {
      seen.add(p)
      uniq.push(p)
    }
  }

  const byPath = new Map(meta.files.map((f) => [f.path, f]))
  const manifestBytes = meta.files.reduce((n, f) => n + f.bytes, 0)
  // 上限默认就是"整份清单"—— 一次想要的东西不可能超过站点本身的大小。
  //
  // ⚠️ 为什么不是 `meta.bytes`（zip 的字节数）：那是**压缩后**的大小，
  //    明文总量通常大得多（deflate 对 JS/HTML 常有 3~4 倍）。拿 zip 大小当上限
  //    会把一个完全正常的 wanted 判死 —— 手机从此只能靠整包兜底。
  const limitFiles = Number.isInteger(maxFiles) && maxFiles >= 0 ? maxFiles : meta.files.length
  const limitBytes =
    Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.min(maxBytes, manifestBytes) : manifestBytes

  if (uniq.length > limitFiles) {
    return { action: 'reject', why: `一次要了 ${uniq.length} 个文件，上限 ${limitFiles}` }
  }

  const entries = []
  let bytes = 0
  for (const p of uniq) {
    // ③ 路径白名单（`..` / 绝对路径 / 反斜杠 / 控制字符）—— 先挡掉明确恶意的
    const bad = validateSitePath(p)
    if (bad) return { action: 'reject', why: `路径非法（${bad}）—— 整条作废` }
    // ④ **必须在清单里**。这一条才是防穿越的主力：只有打包时真实存在的相对路径
    //    才可能被 join 到磁盘上去读；`../../etc/passwd` 走不到这里就已经被拒了。
    const entry = byPath.get(p)
    if (!entry) return { action: 'reject', why: `路径不在清单里（整条作废）：${briefPath(p)}` }
    bytes += entry.bytes
    if (bytes > limitBytes) {
      return { action: 'reject', why: `这一批共 ${bytes} 字节，超过上限 ${limitBytes}` }
    }
    entries.push(entry)
  }

  return { action: 'serve', entries, bytes, why: '' }
}

/** `planSiteWanted` → 一行日志。 */
export function describeSiteWanted(plan, count) {
  switch (plan?.action) {
    case 'serve':
      return `站点增量：这次给 ${plan.entries.length} 个文件 / ${plan.bytes} 字节（手机要了 ${count ?? plan.entries.length} 个）`
    case 'ignore':
      return `site.files.wanted 忽略：${plan.why}`
    default:
      return `site.files.wanted 整条拒绝：${plan.why}`
  }
}

/**
 * meta → `site.manifest` 的 `d`。
 *
 * 字段名照 Android `SiteFrames.parseManifest` 取的那三个来（`path` / `sha256` / `bytes`），
 * **不多传也不少传**：多传的字段手机不看（无害但会让"到底哪些字段是协议"变模糊）。
 *
 * @param {{hash: string, files: {path: string, sha256: string, bytes: number}[]}|null} meta
 */
export function manifestFrame(meta) {
  return {
    hash: meta?.hash ?? '',
    files: (meta?.files ?? []).map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })),
  }
}

/** 给 `site.manifest` 的帧做一次自检（host 发之前跑；不合法宁可不发，也别发坏帧）。 */
export function checkManifestFrame(frame) {
  if (!frame || typeof frame.hash !== 'string' || !frame.hash) return 'hash 为空'
  if (!Array.isArray(frame.files) || frame.files.length === 0) return 'files 为空'
  if (frame.files.length > SITE_MANIFEST_FILES_MAX) return `文件太多（${frame.files.length}）`
  const seen = new Set()
  for (const f of frame.files) {
    const bad = validateSitePath(f?.path)
    if (bad) return `路径非法（${bad}）`
    if (seen.has(f.path)) return `路径重复：${f.path}`
    seen.add(f.path)
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{8,64}$/i.test(f.sha256)) return `sha256 不合法：${f.path}`
    if (!Number.isInteger(f.bytes) || f.bytes < 0) return `bytes 不合法：${f.path}`
  }
  return null
}

/** 给 host 用：`path` 解析出来之后，是不是真的还在 root 里面（第三道防穿越）。 */
export function isInsideDir(root, target) {
  const r = String(root)
  const t = String(target)
  return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep)
}


/**
 * 手机回报的 `notify.*` 消息 → `delivery.jsonl` 状态机该记的事件序列。
 *
 * ## 为什么（2026-11-06）
 *
 * 状态机的 `delivered` 只能由 `delivery_ack` 触发、`seen` 只能由 `button_confirm` 触发，
 * 但**没有任何代码写这两种事件** —— 于是每一条 push 10 分钟后都被看门狗标成
 * `undeliverable`（真实语义只是"没拿到送达证据且无备用通道"）。
 * 小星据此断言"没送到"，而手机上其实可能弹出来了。
 *
 * 手机侧要补两件事（安卓那边加）：
 *   · `notify.shown`    = 通知**真的** post 成功之后发一次（不是"准备发"时）
 *   · 已有的 `notify.confirm` / `notify.dismissed` 保持原样
 *
 * 这里只做**纯映射**，不碰 IO；host.js 拿去逐条 `recordTransition`。
 * 返回空数组 = 这条消息不改变投递状态。
 */
export function planDeliveryTransitions(kind, data) {
  const pushId = String(data?.pushId ?? '').trim()
  if (!pushId) return []
  if (kind === 'notify.shown') {
    return [{ pushId, state: 'delivered', evidence: 'phone-shown', reason: '手机已把通知显示出来' }]
  }
  if (kind === 'notify.confirm') {
    // 点得到按钮 ⇒ 通知一定显示过。所以先 delivered 再 seen（状态机要求 seen 必须跟在 delivered 之后）
    return [
      { pushId, state: 'delivered', evidence: 'phone-shown-by-confirm', reason: '他点了按钮，说明通知确实显示了' },
      { pushId, state: 'seen', evidence: 'button_confirm', reason: '点了通知上的按钮' },
    ]
  }
  if (kind === 'notify.dismissed') {
    // 划掉 = 他看见了通知（但没点按钮）；timeout = 没有任何证据，不能乱标
    if (String(data?.how ?? '') === 'swipe') {
      return [{ pushId, state: 'delivered', evidence: 'phone-swipe', reason: '他划掉了这条通知，说明看到了' }]
    }
    return []
  }
  return []
}


/**
 * 上行队列这一轮该怎么处理（纯函数，不碰 IO）。
 *
 * ## 为什么要有它（BUGS-2026-10-25 #5）
 * 老实现 `sendRaw()` 成功就删 outbox —— 那只是"写进 socket"，
 * 服务端随后可能回 `queue_full` / `too_large_to_queue` / `replay` 拒收，
 * 而 PC 已经删了 ⇒ **消息静默消失**。现在改成"收到 ack 才删"，
 * 这里的纯函数负责：哪些该发、哪些还在等 ack（先别重发）、哪些该放弃。
 *
 * @param {{items:Array<{id:string, attempts?:number, envelope?:{pending?:unknown}}>,
 *          awaitingAck:Map<string,number>, now:number,
 *          ackTimeoutMs?:number, maxAttempts?:number}} input
 * @returns {{send:string[], skip:string[], giveUp:string[], dropMalformed:string[]}}
 */
export function planOutboxFlush({ items = [], awaitingAck = new Map(), now = Date.now(), ackTimeoutMs = 20_000, maxAttempts = 5 } = {}) {
  const send = []
  const skip = []
  const giveUp = []
  const dropMalformed = []
  for (const item of items) {
    if (!item?.envelope?.pending) { dropMalformed.push(item?.id); continue }
    const sentAt = awaitingAck.get(item.id)
    if (sentAt !== undefined && now - sentAt < ackTimeoutMs) { skip.push(item.id); continue }
    if (Number(item.attempts ?? 0) >= maxAttempts) { giveUp.push(item.id); continue }
    send.push(item.id)
  }
  return { send, skip, giveUp, dropMalformed }
}
