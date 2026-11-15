/**
 * 手机通道 · 连接层（WSS 客户端）
 *
 * **这一层不认识 DSH，也不认识业务** —— 它只负责：
 * 连上去、握手认证、心跳、重连、收发帧、加解密、离线排队。
 *
 * 分成这样是为了**能测**：`createSocket` 可注入，测试里换成内存管道，
 * 不用真起服务器就能验握手 / 重连 / 离线补投（参考看门狗那条教训：
 * 逻辑塞进 host.js 就没法测了）。
 *
 * ## 状态机
 *
 * ```
 *   idle ──start()──▶ connecting ──open──▶ handshaking ──auth_ok──▶ ready
 *                        ▲                     │                      │
 *                        │                     └──auth_fail──▶ closed   │
 *                        │                                            │
 *                        └──────── reconnect（指数退避）◀── 断线/心跳超时 ┘
 * ```
 *
 * ## 三条容易写错的地方
 *
 * 1. **`seq` 必须落盘** —— 重连后重置会被服务端当成重放拒掉。
 *    存在 store 的 kv 里（键 `phone.seq`）。
 * 2. **离线时消息要进 outbox，不是丢弃** —— 手机没上线时小星推的通知
 *    等它上线还得送到。outbox 在 store 里，进程重启也不丢。
 * 3. **心跳是双向的** —— 我们发 `ping`，也要对服务端的 `ping` 回 `pong`。
 *    只发不收的话，服务端认为我们死了。
 *
 * ## 角色参数化（2026-11-15，DSH↔DSH 对等通道）
 *
 * 这个文件里原本把 `from: 'pc'` / `to: 'android'` / auth 的 `role: 'pc'`
 * 和 kv 键 `phone.seq` 写死了。对等通道（`plugins/dsh-peer-channel`）
 * 要的是 `dsh`/`dsh` 和它自己的 seq 键，所以这四样做成参数：
 *
 * | 参数 | 默认 | 手机通道 | 对等通道 |
 * |---|---|---|---|
 * | `role` | `'pc'` | `pc` | `dsh` |
 * | `peerRole` | `'android'` | `android` | `dsh` |
 * | `seqKey` | `'phone.seq'` | `phone.seq` | `peer.seq` |
 * | `validateInner` | protocol.js 的 | 36 种内层类型 | 额外认 `dsh.peer.message` |
 *
 * **默认值一个字没改**，所以手机通道行为不变（有测试锁着）。
 * `to: 'server'` 不参数化 —— 那永远是服务器。
 */

import { randomBytes } from 'node:crypto'

import {
  makeEnvelope,
  parseFrame,
  SeqCounter,
  SeenWindow,
  makeId,
  validateInner, TS_WINDOW_QUEUED_MS, ERROR_CODES} from './protocol.js'
import { openMessage, sealMessage, signChallenge, verifyChallenge } from './crypto.js'
import { planOutboxFlush } from './logic.js'

export const STATE = {
  IDLE: 'idle',
  CONNECTING: 'connecting',
  HANDSHAKING: 'handshaking',
  READY: 'ready',
  CLOSED: 'closed',
}

/** 服务端多久没任何帧就算它死了。 */
export const SILENCE_TIMEOUT_MS = 60_000

/**
 * 默认 socket 工厂：用 Node 内置的 WebSocket（undici）。
 * 测试里可以注入一个内存实现。
 *
 * @param {string} url
 * @returns {{send:(d:string)=>void, close:()=>void, setHandlers:(h:object)=>void}}
 */
export function defaultCreateSocket(url) {
  const ws = new WebSocket(url)
  const state = { handlers: {} }
  ws.addEventListener('open', () => state.handlers.onopen?.())
  ws.addEventListener('message', (ev) => state.handlers.onmessage?.(String(ev.data)))
  ws.addEventListener('close', (ev) => state.handlers.onclose?.(ev?.code ?? 1006, ev?.reason ?? ''))
  ws.addEventListener('error', () => state.handlers.onerror?.(new Error('websocket error')))
  return {
    send: (d) => ws.send(d),
    close: () => {
      try {
        ws.close()
      } catch {
        /* 已经关了 */
      }
    },
    setHandlers: (h) => {
      state.handlers = h
    },
  }
}

/**
 * 创建一个中继客户端。
 *
 * @param {object} options
 * @param {string} options.url wss://...
 * @param {{deviceId:string, signPrivateKey:string, signPublicKey:string}} options.identity
 * @param {Buffer} options.sessionKey 32 字节 E2E 会话密钥
 * @param {object} options.store store.js 的实例（用于 seq / outbox / kv）
 * @param {(inner: object) => void} [options.onInner] 收到内层消息（已解密、已校验）
 * @param {(online: boolean, detail?: object) => void} [options.onPresence]
 * @param {(level: string, message: string, detail?: object) => void} [options.onLog]
 * @param {(factory: Function) => void} [options.createSocket] 测试注入
 * @param {number} [options.heartbeatIntervalMs]
 * @param {number} [options.reconnectMinMs]
 * @param {number} [options.reconnectMaxMs]
 * @param {number} [options.silenceTimeoutMs]
 * @param {() => number} [options.now]
 * @param {string} [options.role] 本方角色（外层 `from` + auth `role`）。默认 `'pc'`
 * @param {string} [options.peerRole] 对端角色（外层 `to`）。默认 `'android'`
 * @param {string} [options.seqKey] seq 落盘的 kv 键。默认 `'phone.seq'`（对等通道用 `'peer.seq'`）
 * @param {(inner: object) => {ok: boolean, detail?: string}} [options.validateInner]
 *        内层消息校验器。默认 protocol.js 的 `validateInner`（36 种）；对等通道传自己的
 */
export function createRelay(options) {
  const {
    url,
    identity,
    sessionKey,
    store,
    onInner = () => {},
    onPresence = () => {},
    onLog = () => {},
    now = () => Date.now(),
    /** 本方角色：外层 `from` 与 auth 帧的 `role`。默认 pc（手机通道）。 */
    role = 'pc',
    /** 对端角色：加密信封的 `to`。默认 android（手机通道）。 */
    peerRole = 'android',
    /** seq 落盘键。**手机通道写死过 `phone.seq`，这里保持默认不变**。 */
    seqKey = 'phone.seq',
    /** 内层消息校验器（对等通道会多认一种 `dsh.peer.message`）。 */
    validateInner: validateInnerFn = validateInner,
    heartbeatIntervalMs = 30_000,
    reconnectMinMs = 1000,
    reconnectMaxMs = 60_000,
    silenceTimeoutMs = SILENCE_TIMEOUT_MS,
  /**
   * 握手超时。**做成可配是为了能测**：真实值 10 秒，测试里调成几十毫秒
   * 才能复现「socket 打开了但握手一直没完成」这条路径 ——
   * 2026-10-27 的重连风暴就是从这里开始炸的（超时 + onclose 各排一次重连）。
   */
  handshakeTimeoutMs = 10_000,
  } = options

  const createSocket = options.createSocket ?? defaultCreateSocket

  if (!url) throw new Error('createRelay 缺 url')
  if (!identity?.deviceId || !identity?.signPrivateKey) throw new Error('createRelay 缺设备身份')
  if (!Buffer.isBuffer(sessionKey) || sessionKey.length !== 32) throw new Error('createRelay 缺会话密钥（32 字节）')
  if (!store) throw new Error('createRelay 缺 store')
  // 角色写错（空串 / undefined）会直接变成服务端 `bad_sig`，半夜排查会很痛苦 —— 这里先挡
  if (typeof role !== 'string' || !role) throw new Error(`createRelay 的 role 必须是非空字符串（拿到 ${JSON.stringify(role)}）`)
  if (typeof peerRole !== 'string' || !peerRole) throw new Error(`createRelay 的 peerRole 必须是非空字符串（拿到 ${JSON.stringify(peerRole)}）`)
  if (typeof validateInnerFn !== 'function') throw new Error('createRelay 的 validateInner 必须是函数')

  // seq 落盘：重连不能重置
  const startSeq = Number(store.get(seqKey) ?? 1) || 1
  const seq = new SeqCounter(startSeq)
  const seen = new SeenWindow(500)

  let state = STATE.IDLE
  let socket = null
  let heartbeatTimer = null
  let reconnectTimer = null
  let silenceTimer = null
  let backoff = reconnectMinMs
  let stopped = false
  let online = false
  let lastFrameAt = 0
  let pendingHelloNonce = null
  let reconnectAttempts = 0
  let handshakeTimer = null   // 握手超时（以前没存下来 → clearTimers() 清不掉）
  /**
   * socket 代号：每次 `connect()` 递增。
   *
   * 旧 socket 的 `onopen/onmessage/onclose/onerror` 回调**一律用代号过滤掉** ——
   * 不然后台还活着的旧 socket 关闭时会再触发一次 `scheduleReconnect()`，
   * 一个变两个、两个变四个（2026-10-27 重连风暴的另一半原因）。
   */
  let sockGen = 0

  const log = (level, message, detail) => {
    try {
      onLog(level, message, detail)
    } catch {
      /* 日志不能反过来搞崩连接 */
    }
  }

  function nextSeq() {
    const v = seq.next()
    store.set(seqKey, seq.peek())
    return v
  }

  /**
   * 把一条内层消息包成密文信封。
   *
   * ⚠️ 2026-11-06：`envelopeId` 可选 —— 重投时**复用 outbox 里那个 id**，
   * 这样接收端按 `env.id` 去重（`seen.check`）才认得出"这是刚才那条的重投"。
   * 之前每次重投都新生成 id → 同一条消息会被当成两条处理。
   * （`seq` 仍然每次新分配，防重放那条规矩不变。）
   */
  function wrap(inner, envelopeId) {
    const envelope = makeEnvelope({
      type: 'relay',
      from: role,
      to: peerRole,
      seq: nextSeq(),
      payload: undefined,
    })
    if (envelopeId) envelope.id = String(envelopeId)
    envelope.payload = sealMessage(sessionKey, inner, envelope)
    return envelope
  }

  /** 直接发一个信封（不加密，用于握手/心跳/ack）。 */
  function sendRaw(envelope) {
    if (!socket) return false
    try {
      socket.send(JSON.stringify(envelope))
      return true
    } catch (error) {
      log('warn', '发送失败', { error: error?.message })
      return false
    }
  }

  /**
   * 发一条业务消息。**离线时自动进 outbox**，上线后补投。
   *
   * @returns {{queued: boolean, id: string}}
   */
  function send(inner) {
    const verdict = validateInnerFn(inner)
    if (!verdict.ok) throw new Error(`内层消息不合法：${verdict.detail}`)

    // 在线：立刻分配 seq + 加密 + 发
    if (state === STATE.READY) {
      const envelope = wrap(inner)
      if (sendRaw(envelope)) return { queued: false, id: envelope.id }
    }

    // ⚠️ **离线时存的是「内层消息」，不是密封好的信封**。
    //
    // 为什么必须这样（2026-10-22 踩的坑）：
    //   如果入队时就分配 seq 并加密，重连时 `auth` 帧会消耗一个**更大的** seq，
    //   服务端把 `lastSeq` 推到那个值之后，队列里那条**旧 seq** 的信封
    //   就会被判成重放（`seq <= lastSeq`）—— **补投永远失败，而且看起来像网络问题**。
    //   测试 e2e 里「重连后上行 outbox 自动补投」就是这个用例抓出来的。
    const item = { id: makeId(), pending: inner }
    store.enqueue(item)
    return { queued: true, id: item.id }
  }

  /**
   * 上行队列：连接就绪后按顺序投，**收到服务端 `ack` 才从 outbox 删除**。
   *
   * ## 修的是什么（BUGS-2026-10-25 #5）
   * 原来 `sendRaw()` 一返回真就 `dropFromQueue()` —— 那只是"写进了 socket"，
   * 服务端随后完全可能回 `queue_full` / `too_large_to_queue` / `replay` 拒掉这条，
   * 而 PC 早就把它删了 ⇒ **消息静默消失**（`relay.js:319` 那句注释
   * 「可以安全丢 outbox，但我们在发送时就丢了」就是这个 bug 的自白）。
   *
   * 现在：发出去只记"等待 ack"，服务端 `ack{ackId}` 到了才删。
   * · 超时（`ACK_TIMEOUT_MS`）没等到 → 下次 flush 重投
   * · 重投复用同一个信封 id（接收端按 id 去重，不会重复处理）
   * · 重试 `MAX_SEND_ATTEMPTS` 次仍无 ack → 放弃并 warn（防毒消息卡死队列）
   */
  const ACK_TIMEOUT_MS = 20_000
  const MAX_SEND_ATTEMPTS = 5
  /** outboxId → 上次发出时间（毫秒）。只在内存里；重连时清空。 */
  let awaitingAck = new Map()

  function flushOutbox() {
    if (state !== STATE.READY) return 0
    const items = store.dequeue(50)
    if (!items.length) return 0
    const now = Date.now()
    const plan = planOutboxFlush({
      items, awaitingAck, now, ackTimeoutMs: ACK_TIMEOUT_MS, maxAttempts: MAX_SEND_ATTEMPTS,
    })
    const drop = [...plan.dropMalformed, ...plan.giveUp]
    for (const id of plan.giveUp) {
      awaitingAck.delete(id)
      log('warn', `上行 ${id} 尝试 ${MAX_SEND_ATTEMPTS} 次仍无 ack → 放弃（服务端最近一次 error 见上）`)
    }
    const byId = new Map(items.map((item) => [item.id, item]))
    let sent = 0
    for (const id of plan.send) {
      const item = byId.get(id)
      // ★ 复用 outbox id 当信封 id：重投能被接收端按 id 去重
      const envelope = wrap(item.envelope.pending, item.id)
      if (!sendRaw(envelope)) break
      awaitingAck.set(item.id, now)
      store.markAttempt?.(item.id)
      sent++
    }
    if (drop.length) store.dropFromQueue(drop)
    if (sent) log('info', `上行投递 ${sent} 条（等 ack 中 ${awaitingAck.size} 条）`)
    return sent
  }

  // ── 握手 ────────────────────────────────────────────────────────
  function beginAuth(nonce) {
    pendingHelloNonce = nonce
    state = STATE.HANDSHAKING
    const sig = signChallenge(identity.signPrivateKey, nonce)
    sendRaw(
      makeEnvelope({
        type: 'auth',
        from: role,
        to: 'server',
        seq: nextSeq(),
        payload: { deviceId: identity.deviceId, role, sig },
      }),
    )
  }

  function onReady() {
    state = STATE.READY
    backoff = reconnectMinMs
    reconnectAttempts = 0
    log('info', '已连上服务器并完成认证')
    flushOutbox()
    // via:'local' = **本机**中继就绪 / 断开（不是手机掉线）
    onPresence(true, { via: 'local', event: 'ready' })
  }

  // ── 收帧 ────────────────────────────────────────────────────────
  function handleFrame(raw) {
    lastFrameAt = now()
    // ⚠️ 2026-10-24：用**补投窗口**（7 天），不是 5 分钟。
    // 离线期间的消息补投时 ts 是旧的，用 5 分钟窗会把它们全判成 replay 丢掉
    // （实测：`坏帧（replay）：ts 与本机差 525 秒` 连续刷屏）。
    // 防重放靠服务端 seq 严格递增 + 下面 relay 分支里的 SeenWindow 去重，不靠 ts。
    const parsed = parseFrame(raw, { now: now(), maxAgeMs: TS_WINDOW_QUEUED_MS })
    if (!parsed.ok) {
      log('warn', `坏帧（${parsed.code}）：${parsed.detail}`)
      return
    }
    const env = parsed.envelope

    switch (env.type) {
      case 'hello': {
        const nonce = env.payload?.nonce
        if (typeof nonce !== 'string' || !nonce) {
          log('warn', 'hello 里没有 nonce，断开')
          closeSocket()
          return
        }
        beginAuth(nonce)
        return
      }
      case 'auth_ok': {
        onReady()
        return
      }
      case 'auth_fail': {
        const reason = env.payload?.reason ?? 'unknown'
        log('error', `认证失败：${reason}`)
        // 认证失败不重连（凭据错了，重连一万次也一样）
        stopped = true
        closeSocket()
        return
      }
      case 'ping': {
        sendRaw(makeEnvelope({ type: 'pong', from: role, to: 'server' }))
        return
      }
      case 'pong':
        return
      case 'ack': {
        // 服务端确认收到我们的上行 —— **这才是**可以安全删 outbox 的时刻（BUGS #5）
        const ackId = String(env.payload?.ackId ?? '')
        if (!ackId) return
        awaitingAck.delete(ackId)
        if (store.dropFromQueue([ackId])) log('info', `上行已确认 ${ackId}`)
        return
      }
      case 'presence': {
        const who = env.payload?.deviceId
        if (who && who !== identity.deviceId) {
          // via:'server' = **服务端通知**的对端在线状态（这才是真的"手机掉线/回来了"）
          onPresence(Boolean(env.payload?.online), { ...(env.payload ?? {}), via: 'server' })
        }
        return
      }
      case 'error': {
        const code = String(env.payload?.code ?? 'unknown')
        const detail = String(env.payload?.detail ?? '')
        // ⚠️ 2026-11-06：`too_large_to_queue` 是服务端离线队列的 64KB 上限拒收
        // （BUGS #6）。原来 `ERROR_CODES` 里没有这个码，PC 收到也不认识、只当普通 warn ——
        // 用户侧表现就是"离线发图，消息没了，也不知道为什么"。
        const known = ERROR_CODES?.has?.(code)
        log('warn', `服务端错误 ${code}${known ? '' : '（未在 ERROR_CODES 里登记）'}：${detail}`)
        return
      }
      case 'relay': {
        if (!seen.check(env.id)) {
          // 重投的重复消息：回 ack 但不重复处理
          sendRaw(makeEnvelope({ type: 'ack', from: role, to: 'server', payload: { ackId: env.id } }))
          return
        }
        let inner
        try {
          inner = openMessage(sessionKey, env.payload, env)
        } catch (error) {
          log('warn', `解密失败（丢弃）：${error?.message}`)
          return
        }
        const verdict = validateInnerFn(inner)
        if (!verdict.ok) {
          log('warn', `内层不合法（丢弃）：${verdict.detail}`)
          return
        }
        // 先回 ack（让服务端可以删离线队列），再交给上层处理
        sendRaw(makeEnvelope({ type: 'ack', from: role, to: 'server', payload: { ackId: env.id } }))
        try {
          onInner(inner, env)
        } catch (error) {
          log('error', `处理内层消息时抛了：${error?.message}`)
        }
        return
      }
      default:
        log('warn', `不处理的帧类型：${env.type}`)
    }
  }

  // ── 连接生命周期 ────────────────────────────────────────────────
  function clearTimers() {
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    if (silenceTimer) clearInterval(silenceTimer)
    // ⚠️⚠️ 这两个**必须**一起清 —— 2026-10-27 的重连风暴就是这里漏了：
    //   `scheduleReconnect()` 以为 `clearTimers()` 会取消上一个重连定时器，
    //   结果只是把 `reconnectTimer` 变量覆盖掉，**旧定时器还在跑**。
    //   于是：一次连接失败 → 排一个定时器 → 旧定时器也到点 → 又 connect
    //   → 又多一个 socket → 又多一次失败……**指数爆炸**。
    //   实测炸到 **43448 次重连 / 492 MB 日志**，服务器还被我们自己的连接打满。
    if (reconnectTimer) clearTimeout(reconnectTimer)
    if (handshakeTimer) clearTimeout(handshakeTimer)
    heartbeatTimer = null
    silenceTimer = null
    reconnectTimer = null
    handshakeTimer = null
  }

  function closeSocket() {
    clearTimers()
    if (socket) {
      try {
        socket.close()
      } catch {
        /* 已经关了 */
      }
      socket = null
    }
    if (online) {
      online = false
      onPresence(false, { via: 'local', event: 'closeSocket' })
    }
  }

  function scheduleReconnect() {
    if (stopped) return
    // 第二道闸：已经排了一个重连，就不要再排（防同一 tick 内被多个回调重复触发）
    if (reconnectTimer) return
    clearTimers()
    const delay = Math.min(backoff, reconnectMaxMs)
    // ±20% 抖动：避免多个客户端同时重连打爆服务器
    const jittered = Math.round(delay * (0.8 + Math.random() * 0.4))
    reconnectAttempts++
    log('info', `将在 ${jittered} 毫秒后重连（第 ${reconnectAttempts} 次）`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, jittered)
    if (typeof reconnectTimer?.unref === 'function') reconnectTimer.unref()
    backoff = Math.min(backoff * 2, reconnectMaxMs)
  }

  function connect() {
    if (stopped) return
    clearTimers()
    // 旧 socket 必须显式关掉：留着它就会继续走自己的回调，
    // 再触发一次 scheduleReconnect —— 一个变两个。
    if (socket) {
      try { socket.close() } catch { /* 已经关了 */ }
      socket = null
    }
    const gen = ++sockGen
    state = STATE.CONNECTING
    lastFrameAt = now()

    let sock
    try {
      sock = createSocket(url)
    } catch (error) {
      log('error', `建连接失败：${error?.message}`)
      state = STATE.CLOSED
      scheduleReconnect()
      return
    }
    socket = sock

    sock.setHandlers({
      onopen: () => {
        if (gen !== sockGen) return
        log('info', 'TCP/TLS 已连上，等服务器 hello')
        state = STATE.HANDSHAKING
        startHeartbeat()
      },
      onmessage: (data) => {
        if (gen !== sockGen) return
        try {
          handleFrame(data)
        } catch (error) {
          log('error', `处理帧时抛了：${error?.message}`)
        }
      },
      onclose: (code, reason) => {
        if (gen !== sockGen) return   // 旧 socket 的关闭事件，忽略
        const wasReady = state === STATE.READY
        state = STATE.CLOSED
        socket = null
        clearTimers()
        if (online) {
          online = false
          awaitingAck = new Map() // 断线了就别等旧 ack 了，重连后立即重投
          onPresence(false, { via: 'local', event: 'onclose', code })
        }
        if (stopped) {
          log('info', `已主动停止（code=${code}）`)
          return
        }
        log('warn', `连接断开（code=${code}${reason ? '，' + reason : ''}${wasReady ? '' : '，握手未完成'}）`)
        scheduleReconnect()
      },
      onerror: (error) => {
        if (gen !== sockGen) return
        log('warn', `socket 错误：${error?.message ?? error}`)
      },
    })

    // 握手超时：10 秒还没 ready 就当失败。
    // ⚠️ 以前这个定时器**没存下来** → clearTimers() 清不掉，
    //    每次 connect 都留一个，到点就再触发一次重连（风暴的第三个来源）。
    handshakeTimer = setTimeout(() => {
      if (gen !== sockGen) return
      if (state === STATE.HANDSHAKING || state === STATE.CONNECTING) {
        log('warn', '握手超时，断开重连')
        closeSocket()
        state = STATE.CLOSED
        scheduleReconnect()
      }
    }, handshakeTimeoutMs)
    handshakeTimer.unref?.()
  }

  function startHeartbeat() {
    heartbeatTimer = setInterval(() => {
      if (state === STATE.READY) {
        sendRaw(makeEnvelope({ type: 'ping', from: role, to: 'server' }))
      }
    }, heartbeatIntervalMs)
    heartbeatTimer.unref?.()

    silenceTimer = setInterval(() => {
      if (state === STATE.READY && now() - lastFrameAt > silenceTimeoutMs) {
        log('warn', `${Math.round(silenceTimeoutMs / 1000)} 秒没有任何帧 —— 判定连接已死，主动断开重连`)
        closeSocket()
        state = STATE.CLOSED
        scheduleReconnect()
      }
    }, Math.min(15_000, silenceTimeoutMs))
    silenceTimer.unref?.()
  }

  // ── 对外 ────────────────────────────────────────────────────────
  return {
    start() {
      stopped = false
      backoff = reconnectMinMs
      state = STATE.IDLE
      connect()
    },
    stop() {
      stopped = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = null
      closeSocket()
      state = STATE.CLOSED
    },
    send,
    /**
     * 把 outbox 里的待发消息投出去。
     *
     * **为什么需要外部调用**：`notify-mcp` 的 `phone_push` 是**另一个进程**，
     * 它只能往共用的 SQLite 队列里塞消息；真正发出去要靠这边的 tick 去 flush。
     */
    flush() {
      return flushOutbox()
    },
    /** 主动上报在线状态变化（例如从别处知道手机上线了）。 */
    setOnline(v, detail = {}) {
      online = Boolean(v)
      onPresence(online, detail)
    },
    get state() {
      return state
    },
    get online() {
      return online
    },
    get pending() {
      return store.outboxSize()
    },
    /** 测试用：直接喂一帧，不走 socket。 */
    __handleFrame: handleFrame,
    /** 测试用：当前 seq。 */
    __seq: () => seq.peek(),
  }
}
