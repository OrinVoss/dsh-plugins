/**
 * 手机通道 · 落盘层（全量数据权威库）
 *
 * **这里是"数据最终落在电脑上"那句话的实现。** 服务器只是 7 天中转，
 * 手机只是采集端 —— 真正长期保存的只在这里。
 *
 * ## 为什么用 SQLite 而不是 JSON
 *
 * 记忆（`supervisor-state.json`）那种"整体读写一次"的东西适合 JSON；
 * 但手机遥测是**按天 / 按小时 / 按包名**多维查询的（"这周抖音刷了多久"
 * "昨天几点在图书馆"），JSON 得每次全量扫，SQL 一条就出来了。
 *
 * ## 零依赖怎么做到的
 *
 * 用 Node 内置的 `node:sqlite`（Node 22+）。**不需要 `better-sqlite3`**，
 * 也就不需要编译、不需要跟着 Node 版本重装。
 * 代价：它是 experimental，启动时 Node 会打一行警告 —— **忽略即可**。
 *
 * ## 表结构与《手机通道-需求与技术规格》§7.4 逐字对应
 *
 * ## 保留策略（§7.4）
 *
 * | 表 | 保留 |
 * |---|---|
 * | messages / notifications / usage / steps | **永久**（数据量极小） |
 * | location | **1 年**（原始点太多，之后只留聚合） |
 * | device_status | **90 天** |
 */

import { mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

// ⚠️ `node:sqlite` 是 experimental，Node 会打一行 ExperimentalWarning。
//    这行警告会污染 stderr —— `test-state-memory.mjs` 有一条断言是
//    「server stderr 没有异常（只允许就绪横幅）」，于是它被误判成失败。
//    这里**只过滤这一条**，别的警告照常放行（不能把警告全局关掉）。
const __origEmitWarning = process.emitWarning
process.emitWarning = function (warning, ...rest) {
  const text = typeof warning === 'string' ? warning : warning?.message ?? ''
  if (/SQLite is an experimental feature/i.test(text)) return
  return __origEmitWarning.call(process, warning, ...rest)
}

const { DatabaseSync } = await import('node:sqlite')

/** 保留期（毫秒） */
export const RETENTION = {
  locationMs: 365 * 24 * 3600 * 1000,
  deviceStatusMs: 90 * 24 * 3600 * 1000,
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
-- ⚠️ 两个进程会同时开这个库（DSH 插件 + notify-mcp 的 phone_* 工具），
--    没有 busy_timeout 时并发写会直接 SQLITE_BUSY 报错。
--    3 秒足够 —— 我们的写都很短（单条 insert / 一次队列操作）。
PRAGMA busy_timeout = 3000;

CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  direction   TEXT NOT NULL CHECK (direction IN ('in','out')),
  kind        TEXT NOT NULL,
  text        TEXT,
  media_path  TEXT,
  attachments_json TEXT,
  ts          INTEGER NOT NULL,          -- 消息时间（对方给的）
  received_at INTEGER NOT NULL,          -- 本机落库时间
  raw_json    TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts DESC);

CREATE TABLE IF NOT EXISTS notifications (
  push_id     TEXT PRIMARY KEY,
  level       TEXT NOT NULL,
  title       TEXT,
  body        TEXT,
  tag         TEXT,
  sent_at     INTEGER NOT NULL,
  confirmed_at INTEGER,
  action_id   TEXT,
  waited_ms   INTEGER,
  outcome     TEXT,                      -- confirmed | timeout | swipe | dismissed
  how         TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_sent ON notifications(sent_at DESC);

CREATE TABLE IF NOT EXISTS mirrored (
  id          TEXT PRIMARY KEY,
  pkg         TEXT NOT NULL,
  app_label   TEXT,
  title       TEXT,
  text        TEXT,
  ts          INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mirrored_ts ON mirrored(ts DESC);

CREATE TABLE IF NOT EXISTS usage_daily (
  day             TEXT PRIMARY KEY,      -- YYYY-MM-DD（Asia/Shanghai）
  total_screen_ms INTEGER NOT NULL,
  unlock_count    INTEGER,
  received_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_app (
  day   TEXT NOT NULL,
  pkg   TEXT NOT NULL,
  label TEXT,
  ms    INTEGER NOT NULL,
  PRIMARY KEY (day, pkg)
);

CREATE TABLE IF NOT EXISTS usage_hourly (
  day  TEXT NOT NULL,
  hour INTEGER NOT NULL CHECK (hour >= 0 AND hour < 24),
  ms   INTEGER NOT NULL,
  PRIMARY KEY (day, hour)
);

CREATE TABLE IF NOT EXISTS usage_session (
  day TEXT NOT NULL,
  pkg TEXT NOT NULL,
  label TEXT,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  active_sec INTEGER NOT NULL,
  PRIMARY KEY (day, pkg, start_ts)
);
CREATE INDEX IF NOT EXISTS idx_usage_session_day ON usage_session(day, start_ts);

CREATE TABLE IF NOT EXISTS location (
  ts          INTEGER PRIMARY KEY,
  lat         REAL NOT NULL,
  lon         REAL NOT NULL,
  acc_m       REAL,
  mode        TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_location_ts ON location(ts DESC);

CREATE TABLE IF NOT EXISTS location_archive (
  day         TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  window_end   INTEGER NOT NULL,
  archive_json TEXT NOT NULL,
  generated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steps_daily (
  day         TEXT PRIMARY KEY,
  steps       INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steps_hourly (
  day  TEXT NOT NULL,
  hour INTEGER NOT NULL CHECK (hour >= 0 AND hour < 24),
  steps INTEGER NOT NULL,
  PRIMARY KEY (day, hour)
);

CREATE TABLE IF NOT EXISTS device_status (
  ts          INTEGER PRIMARY KEY,
  battery_pct INTEGER,
  charging    INTEGER,
  screen_on   INTEGER,
  network     TEXT,
  doze        INTEGER,
  app_version TEXT,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id            TEXT PRIMARY KEY,
  envelope_json TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_created ON outbox(created_at);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT
);
`

/**
 * 打开（或创建）权威库。
 *
 * @param {string} path 形如 `D:\dsh-study\phone\phone.sqlite3`
 * @returns {ReturnType<typeof makeStore>}
 */
export function openStore(path) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(SCHEMA)
  const messageColumns = db.prepare('PRAGMA table_info(messages)').all()
  if (!messageColumns.some((column) => column.name === 'attachments_json')) {
    db.exec('ALTER TABLE messages ADD COLUMN attachments_json TEXT')
  }
  return makeStore(db, path)
}

function makeStore(db, path) {
  const now = () => Date.now()

  // ── 消息 ──────────────────────────────────────────────────────
  const putMessageStmt = db.prepare(`
    INSERT INTO messages (id, direction, kind, text, media_path, attachments_json, ts, received_at, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `)

  /**
   * 落一条消息。**同 id 重复不覆盖**（幂等：重连会重投）。
   * @returns {boolean} 是否真的插入了（false = 已存在）
   */
  function putMessage({ id, direction, kind, text = null, mediaPath = null, attachments = null, ts, raw = null }) {
    if (!id) throw new Error('putMessage 缺 id')
    if (direction !== 'in' && direction !== 'out') throw new Error(`direction 只能是 in/out，拿到 ${direction}`)
    const info = putMessageStmt.run(
      String(id),
      direction,
      String(kind),
      text,
      mediaPath,
      attachments ? JSON.stringify(attachments) : null,
      Number(ts) || now(),
      now(),
      raw ? JSON.stringify(raw) : null,
    )
    return info.changes === 1
  }

  /**
   * 列消息。
   * @param {{hours?: number, since?: number, limit?: number, direction?: 'in'|'out'}} [options]
   */
  function listMessages({ hours = 24, since = null, limit = 100, direction = null } = {}) {
    const from = Number.isFinite(since) ? Number(since) : now() - Math.max(1, hours) * 3600 * 1000
    const cap = Math.min(Math.max(1, limit), 1000)
    const sql = direction
      ? `SELECT * FROM messages WHERE ts >= ? AND direction = ? ORDER BY ts DESC LIMIT ?`
      : `SELECT * FROM messages WHERE ts >= ? ORDER BY ts DESC LIMIT ?`
    const rows = direction ? db.prepare(sql).all(from, direction, cap) : db.prepare(sql).all(from, cap)
    return rows.map(mapMessage)
  }

  function mapMessage(r) {
    let attachments = []
    try {
      attachments = r.attachments_json ? JSON.parse(r.attachments_json) : []
    } catch {}
    return {
      id: r.id,
      direction: r.direction,
      kind: r.kind,
      text: r.text,
      mediaPath: r.media_path,
      attachments,
      ts: Number(r.ts),
      receivedAt: Number(r.received_at),
    }
  }

  // ── 通知与确认 ────────────────────────────────────────────────
  const putNotifStmt = db.prepare(`
    INSERT INTO notifications (push_id, level, title, body, tag, sent_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(push_id) DO UPDATE SET level=excluded.level, title=excluded.title, body=excluded.body, tag=excluded.tag
  `)

  function putNotification({ pushId, level, title = null, body = null, tag = null, sentAt = now() }) {
    if (!pushId) throw new Error('putNotification 缺 pushId')
    putNotifStmt.run(String(pushId), String(level), title, body, tag, Number(sentAt) || now())
    return true
  }

  /**
   * 记确认结果。
   * @param {'confirmed'|'timeout'|'swipe'|'dismissed'} outcome
   */
  function resolveNotification({ pushId, outcome, actionId = null, waitedMs = null, how = null }) {
    if (!['confirmed', 'timeout', 'swipe', 'dismissed'].includes(outcome)) {
      throw new Error(`outcome 不认识：${outcome}`)
    }
    const at = outcome === 'confirmed' ? now() : null
    const info = db
      .prepare(`UPDATE notifications SET confirmed_at=?, action_id=?, waited_ms=?, outcome=?, how=? WHERE push_id=?`)
      .run(at, actionId, waitedMs, outcome, how, String(pushId))
    return info.changes === 1
  }

  function listNotifications({ hours = 24, limit = 100 } = {}) {
    const from = now() - Math.max(1, hours) * 3600 * 1000
    return db
      .prepare(`SELECT * FROM notifications WHERE sent_at >= ? ORDER BY sent_at DESC LIMIT ?`)
      .all(from, Math.min(Math.max(1, limit), 500))
      .map((r) => ({
        pushId: r.push_id,
        level: r.level,
        title: r.title,
        body: r.body,
        tag: r.tag,
        sentAt: Number(r.sent_at),
        confirmedAt: r.confirmed_at == null ? null : Number(r.confirmed_at),
        actionId: r.action_id,
        waitedMs: r.waited_ms == null ? null : Number(r.waited_ms),
        outcome: r.outcome,
        how: r.how,
      }))
  }

  /** 还没回结果的确认（`/status` 和 phone_status 用）。 */
  function pendingConfirms() {
    return db
      .prepare(`SELECT push_id, level, title, sent_at FROM notifications WHERE outcome IS NULL AND level IN ('confirm','fullscreen') ORDER BY sent_at DESC LIMIT 50`)
      .all()
      .map((r) => ({ pushId: r.push_id, level: r.level, title: r.title, sentAt: Number(r.sent_at) }))
  }

  // ── 镜像通知 ──────────────────────────────────────────────────
  function putMirrored({ id, pkg, appLabel = null, title = null, text = null, ts = now() }) {
    if (!id) throw new Error('putMirrored 缺 id')
    const info = db
      .prepare(`INSERT INTO mirrored (id, pkg, app_label, title, text, ts, received_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(String(id), String(pkg), appLabel, title, text, Number(ts) || now(), now())
    return info.changes === 1
  }

  function listMirrored({ hours = 24, limit = 100 } = {}) {
    const from = now() - Math.max(1, hours) * 3600 * 1000
    return db
      .prepare(`SELECT * FROM mirrored WHERE ts >= ? ORDER BY ts DESC LIMIT ?`)
      .all(from, Math.min(Math.max(1, limit), 500))
      .map((r) => ({ id: r.id, pkg: r.pkg, appLabel: r.app_label, title: r.title, text: r.text, ts: Number(r.ts) }))
  }

  // ── 使用时长 ──────────────────────────────────────────────────
  function upsertUsage({ day, totalScreenMs, unlockCount = null, apps = [], hourly = [] }) {
    assertDay(day)
    db.prepare(
      `INSERT INTO usage_daily (day, total_screen_ms, unlock_count, received_at) VALUES (?,?,?,?)
       ON CONFLICT(day) DO UPDATE SET total_screen_ms=excluded.total_screen_ms,
         unlock_count=COALESCE(excluded.unlock_count, usage_daily.unlock_count), received_at=excluded.received_at`,
    ).run(day, Math.max(0, Math.round(Number(totalScreenMs) || 0)), unlockCount, now())

    if (Array.isArray(apps) && apps.length) {
      const st = db.prepare(
        `INSERT INTO usage_app (day, pkg, label, ms) VALUES (?,?,?,?)
         ON CONFLICT(day, pkg) DO UPDATE SET ms=excluded.ms, label=COALESCE(excluded.label, usage_app.label)`,
      )
      for (const a of apps.slice(0, 30)) {
        if (!a?.pkg) continue
        st.run(day, String(a.pkg), a.label ?? null, Math.max(0, Math.round(Number(a.ms) || 0)))
      }
    }
    if (Array.isArray(hourly) && hourly.length) {
      const st = db.prepare(
        `INSERT INTO usage_hourly (day, hour, ms) VALUES (?,?,?)
         ON CONFLICT(day, hour) DO UPDATE SET ms=excluded.ms`,
      )
      for (let h = 0; h < Math.min(24, hourly.length); h++) {
        st.run(day, h, Math.max(0, Math.round(Number(hourly[h]) || 0)))
      }
    }
    return true
  }

  function upsertUsageSessions(list, fallbackDay = null) {
    if (!Array.isArray(list)) throw new Error('upsertUsageSessions 需要数组')
    const stmt = db.prepare(`INSERT INTO usage_session
      (day, pkg, label, start_ts, end_ts, active_sec) VALUES (?,?,?,?,?,?)
      ON CONFLICT(day, pkg, start_ts) DO UPDATE SET label=excluded.label,
        end_ts=excluded.end_ts, active_sec=excluded.active_sec`)
    let count = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of list.slice(0, 2000)) {
        const day = item?.day ?? fallbackDay
        assertDay(day)
        const startTs = Number(item?.startTs)
        const endTs = Number(item?.endTs)
        const activeSec = Number(item?.activeSec)
        if (!item?.pkg || !Number.isSafeInteger(startTs) || !Number.isSafeInteger(endTs) || endTs <= startTs) {
          throw new Error('usage_session 缺 pkg/startTs/endTs 或区间非法')
        }
        if (!Number.isSafeInteger(activeSec) || activeSec !== Math.round((endTs - startTs) / 1000)) {
          throw new Error('usage_session.activeSec 与区间不一致')
        }
        stmt.run(day, String(item.pkg), item.label ?? String(item.pkg), startTs, endTs, activeSec)
        count += 1
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return count
  }

  function listUsageSessions(day) {
    assertDay(day)
    return db.prepare(`SELECT day, pkg, label, start_ts, end_ts, active_sec
      FROM usage_session WHERE day = ? ORDER BY start_ts, pkg`).all(day).map((row) => ({
      day: row.day,
      pkg: row.pkg,
      label: row.label,
      startTs: Number(row.start_ts),
      endTs: Number(row.end_ts),
      activeSec: Number(row.active_sec),
    }))
  }

  function getUsage({ days = 1 } = {}) {
    const n = Math.min(Math.max(1, Number(days) || 1), 90)
    const rows = db.prepare(`SELECT * FROM usage_daily ORDER BY day DESC LIMIT ?`).all(n)
    return rows.map((r) => {
      const apps = db
        .prepare(`SELECT pkg, label, ms FROM usage_app WHERE day = ? ORDER BY ms DESC LIMIT 15`)
        .all(r.day)
        .map((a) => ({ pkg: a.pkg, label: a.label, ms: Number(a.ms) }))
      const hourly = new Array(24).fill(0)
      for (const h of db.prepare(`SELECT hour, ms FROM usage_hourly WHERE day = ?`).all(r.day)) {
        hourly[Number(h.hour)] = Number(h.ms)
      }
      return {
        day: r.day,
        totalScreenMs: Number(r.total_screen_ms),
        unlockCount: r.unlock_count == null ? null : Number(r.unlock_count),
        apps,
        hourly,
      }
    })
  }

  // ── 位置 ──────────────────────────────────────────────────────
  function putLocations(samples) {
    if (!Array.isArray(samples) || !samples.length) return 0
    const st = db.prepare(
      `INSERT INTO location (ts, lat, lon, acc_m, mode, received_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(ts) DO NOTHING`,
    )
    let n = 0
    for (const s of samples.slice(0, 500)) {
      const ts = Number(s?.ts)
      const lat = Number(s?.lat)
      const lon = Number(s?.lon)
      if (!Number.isFinite(ts) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue
      n += st.run(ts, lat, lon, Number(s.accM) || null, s.mode ?? null, now()).changes
    }
    return n
  }

  function listLocations({ hours = 6, limit = 200 } = {}) {
    const from = now() - Math.max(1, hours) * 3600 * 1000
    return db
      .prepare(`SELECT * FROM location WHERE ts >= ? ORDER BY ts DESC LIMIT ?`)
      .all(from, Math.min(Math.max(1, limit), 1000))
      .map((r) => ({ ts: Number(r.ts), lat: Number(r.lat), lon: Number(r.lon), accM: r.acc_m == null ? null : Number(r.acc_m), mode: r.mode }))
  }

  function listLocationsRange({ from = 0, to = Number.MAX_SAFE_INTEGER, limit = 10000 } = {}) {
    return db.prepare(`SELECT * FROM location WHERE ts >= ? AND ts < ? ORDER BY ts ASC LIMIT ?`)
      .all(Number(from), Number(to), Math.min(Math.max(1, limit), 10000))
      .map((r) => ({ ts: Number(r.ts), lat: Number(r.lat), lon: Number(r.lon), accM: r.acc_m == null ? null : Number(r.acc_m), mode: r.mode }))
  }

  function putLocationArchive(archive) {
    assertDay(archive?.day)
    const from = Date.parse(archive.range?.from)
    const to = Date.parse(archive.range?.to)
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error('归档缺有效时间窗')
    db.prepare(`INSERT INTO location_archive (day, window_start, window_end, archive_json, generated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(day) DO UPDATE SET window_start=excluded.window_start, window_end=excluded.window_end,
        archive_json=excluded.archive_json, generated_at=excluded.generated_at`)
      .run(archive.day, from, to, JSON.stringify(archive), now())
    return archive
  }

  function getLocationArchive(day) {
    assertDay(day)
    const row = db.prepare(`SELECT archive_json FROM location_archive WHERE day=?`).get(day)
    if (!row) return null
    try { return JSON.parse(row.archive_json) } catch { return null }
  }

  // ── 步数 ──────────────────────────────────────────────────────
  function upsertSteps({ day, steps, hourly = [] }) {
    assertDay(day)
    db.prepare(
      `INSERT INTO steps_daily (day, steps, received_at) VALUES (?,?,?)
       ON CONFLICT(day) DO UPDATE SET steps=excluded.steps, received_at=excluded.received_at`,
    ).run(day, Math.max(0, Math.round(Number(steps) || 0)), now())
    if (Array.isArray(hourly) && hourly.length) {
      const st = db.prepare(
        `INSERT INTO steps_hourly (day, hour, steps) VALUES (?,?,?)
         ON CONFLICT(day, hour) DO UPDATE SET steps=excluded.steps`,
      )
      for (let h = 0; h < Math.min(24, hourly.length); h++) {
        st.run(day, h, Math.max(0, Math.round(Number(hourly[h]) || 0)))
      }
    }
    return true
  }

  function getSteps({ days = 7 } = {}) {
    const n = Math.min(Math.max(1, Number(days) || 7), 90)
    return db
      .prepare(`SELECT * FROM steps_daily ORDER BY day DESC LIMIT ?`)
      .all(n)
      .map((r) => {
        const hourly = new Array(24).fill(0)
        for (const h of db.prepare(`SELECT hour, steps FROM steps_hourly WHERE day = ?`).all(r.day)) {
          hourly[Number(h.hour)] = Number(h.steps)
        }
        return { day: r.day, steps: Number(r.steps), hourly }
      })
  }

  // ── 设备状态 ──────────────────────────────────────────────────
  function putDeviceStatus({ ts = now(), batteryPct = null, charging = null, screenOn = null, network = null, doze = null, appVersion = null }) {
    db.prepare(
      `INSERT INTO device_status (ts, battery_pct, charging, screen_on, network, doze, app_version, received_at)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(ts) DO NOTHING`,
    ).run(
      Number(ts) || now(),
      intOrNull(batteryPct),
      boolOrNull(charging),
      boolOrNull(screenOn),
      network,
      boolOrNull(doze),
      appVersion,
      now(),
    )
    return true
  }

  /** 最近一条设备状态 —— `phone_status` 的核心。 */
  function latestDeviceStatus() {
    const r = db.prepare(`SELECT * FROM device_status ORDER BY ts DESC LIMIT 1`).get()
    if (!r) return null
    return {
      ts: Number(r.ts),
      batteryPct: r.battery_pct == null ? null : Number(r.battery_pct),
      charging: r.charging == null ? null : Boolean(r.charging),
      screenOn: r.screen_on == null ? null : Boolean(r.screen_on),
      network: r.network,
      doze: r.doze == null ? null : Boolean(r.doze),
      appVersion: r.app_version,
    }
  }

  // ── 待发队列（PC → 手机）──────────────────────────────────────
  function enqueue(envelope) {
    const id = envelope?.id
    if (!id) throw new Error('enqueue 缺信封 id')
    const info = db
      .prepare(`INSERT INTO outbox (id, envelope_json, created_at) VALUES (?,?,?) ON CONFLICT(id) DO NOTHING`)
      .run(String(id), JSON.stringify(envelope), now())
    return info.changes === 1
  }

  function dequeue(limit = 50) {
    return db
      .prepare(`SELECT * FROM outbox ORDER BY created_at LIMIT ?`)
      .all(Math.min(Math.max(1, limit), 500))
      .map((r) => ({ id: r.id, envelope: JSON.parse(r.envelope_json), attempts: Number(r.attempts) }))
  }

  function dropFromQueue(ids) {
    if (!Array.isArray(ids) || !ids.length) return 0
    const st = db.prepare(`DELETE FROM outbox WHERE id = ?`)
    let n = 0
    for (const id of ids) n += st.run(String(id)).changes
    return n
  }

  function markAttempt(id, error = null) {
    db.prepare(`UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?`).run(error, String(id))
  }

  function outboxSize() {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM outbox`).get().n)
  }

  // ── kv（seq 游标、配对信息、最后同步时间）────────────────────
  function get(k) {
    const r = db.prepare(`SELECT v FROM kv WHERE k = ?`).get(String(k))
    if (!r) return null
    try {
      return JSON.parse(r.v)
    } catch {
      return r.v
    }
  }

  function set(k, v) {
    db.prepare(`INSERT INTO kv (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run(String(k), JSON.stringify(v))
    return true
  }

  // ── 统计（phone_status 用）────────────────────────────────────
  function stats() {
    const count = (sql) => Number(db.prepare(sql).get().n)
    return {
      messages: count(`SELECT COUNT(*) AS n FROM messages`),
      notifications: count(`SELECT COUNT(*) AS n FROM notifications`),
      pendingConfirms: count(`SELECT COUNT(*) AS n FROM notifications WHERE outcome IS NULL AND level IN ('confirm','fullscreen')`),
      mirrored: count(`SELECT COUNT(*) AS n FROM mirrored`),
      locationSamples: count(`SELECT COUNT(*) AS n FROM location`),
      usageDays: count(`SELECT COUNT(*) AS n FROM usage_daily`),
      stepsDays: count(`SELECT COUNT(*) AS n FROM steps_daily`),
      outbox: count(`SELECT COUNT(*) AS n FROM outbox`),
      dbPath: path,
    }
  }

  // ── 保留期清理 ────────────────────────────────────────────────
  /**
   * 按保留策略清理。**幂等、可重复调**（服务每天跑一次）。
   * @returns {{location: number, deviceStatus: number}}
   */
  function prune() {
    const t = now()
    const loc = db.prepare(`DELETE FROM location WHERE ts < ?`).run(t - RETENTION.locationMs)
    const dev = db.prepare(`DELETE FROM device_status WHERE ts < ?`).run(t - RETENTION.deviceStatusMs)
    return { location: loc.changes, deviceStatus: dev.changes }
  }

  function close() {
    try {
      db.close()
    } catch {
      /* 已经关了 */
    }
  }

  return {
    path,
    raw: db,
    putMessage,
    listMessages,
    putNotification,
    resolveNotification,
    listNotifications,
    pendingConfirms,
    putMirrored,
    listMirrored,
    upsertUsage,
    upsertUsageSessions,
    listUsageSessions,
    getUsage,
    putLocations,
    listLocations,
    listLocationsRange,
    putLocationArchive,
    getLocationArchive,
    upsertSteps,
    getSteps,
    putDeviceStatus,
    latestDeviceStatus,
    enqueue,
    dequeue,
    dropFromQueue,
    markAttempt,
    outboxSize,
    get,
    set,
    stats,
    prune,
    close,
  }
}

function assertDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`day 必须是 YYYY-MM-DD，拿到 ${JSON.stringify(day)}`)
  }
}

const intOrNull = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null)
const boolOrNull = (v) => (v == null ? null : v ? 1 : 0)

/** 数据库文件是否存在（不创建）。 */
export function storeExists(path) {
  return existsSync(path)
}
