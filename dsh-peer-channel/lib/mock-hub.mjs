/**
 * 假服务器 + 假手机（**测试专用，不参与生产**）
 *
 * 用途：在外包的 Go 服务器和 Android App 还没到位之前，**把电脑端整条链跑通**。
 *
 * 这是一个**内存版**的中继服务器：不监听端口、不走 TCP，
 * 直接把两端的 socket 对象对接起来。好处是：
 *
 * - 快（毫秒级完成"连接 → 握手 → 收发 → 断线 → 重连"）
 * - 稳（没有端口冲突、没有防火墙、不会因为本机环境失败）
 * - **协议逻辑是真的**（握手验签、seq 校验、离线队列、投递去重全都照规格实现）
 *
 * ⚠️ 但它**不验证 WebSocket 传输层**（RFC 6455 帧、TLS）。
 * 那块由真服务器的集成测试覆盖 —— 这里只保证"协议逻辑对"。
 */

import { randomBytes } from 'node:crypto'

import { makeEnvelope, makeId, parseFrame, validateEnvelope } from './protocol.js'
import { openMessage, sealMessage, signChallenge, verifyChallenge } from './crypto.js'

/**
 * 建一个内存中继服务器。
 *
 * @param {{now?: () => number, maxOfflinePerDevice?: number}} [options]
 */
export function createHub({ now = () => Date.now(), maxOfflinePerDevice = 1000, ackFrames = true } = {}) {
  /** deviceId → { role, signPublicKey, endpoint, lastSeq, queue, peer } */
  const devices = new Map()

  function device(id) {
    return devices.get(id) ?? null
  }

  function register({ deviceId, role, signPublicKey, peer = null }) {
    if (!deviceId) throw new Error('register 缺 deviceId')
    if (!signPublicKey) throw new Error('register 缺 signPublicKey')
    devices.set(deviceId, { deviceId, role, signPublicKey, endpoint: null, lastSeq: 0, queue: [], peer })
    return devices.get(deviceId)
  }

  function pair(a, b) {
    const da = device(a)
    const db = device(b)
    if (!da || !db) throw new Error('pair 前要先 register 两端')
    da.peer = b
    db.peer = a
  }

  function sendTo(dev, envelope) {
    if (!dev?.endpoint) return false
    dev.endpoint._deliver(JSON.stringify(envelope))
    return true
  }

  function deliverOrQueue(targetId, envelope) {
    const target = device(targetId)
    if (!target) return false
    if (target.endpoint) {
      sendTo(target, envelope)
      return true
    }
    if (target.queue.length >= maxOfflinePerDevice) {
      target.queue.shift() // 丢了最老的（对应规格的 queue_full 策略）
    }
    target.queue.push(envelope)
    return true
  }

  function flushQueue(dev) {
    if (!dev.endpoint || !dev.queue.length) return 0
    const items = dev.queue.splice(0, dev.queue.length)
    for (const env of items) sendTo(dev, env)
    return items.length
  }

  /**
   * 服务器发的帧。
   *
   * ⚠️ **非握手帧必须带 from/to/seq/ts**（规格 §4.2）——
   * 第一版我偷懒只发了 `{v,id,type,payload}`，结果对端校验不通过，
   * 全部当"坏帧"丢掉了，症状是「presence 收不到、ack 收不到」。
   * **真服务器也要按这个来，否则联调时就是一片"没反应"。**
   */
  let serverSeq = 0
  function serverFrame(type, to, payload = {}) {
    return makeEnvelope({ type, from: 'server', to, seq: ++serverSeq, payload })
  }

  function fail(dev, code, detail) {
    sendTo(dev, serverFrame('error', dev.deviceId, { code, detail }))
  }

  /** 处理一帧客户端发来的数据。 */
  function fromClient(devId, raw) {
    const dev = device(devId)
    if (!dev) return
    const parsed = parseFrame(raw, { now: now() })
    if (!parsed.ok) return fail(dev, parsed.code, parsed.detail)
    const env = parsed.envelope

    switch (env.type) {
      case 'auth': {
        const { deviceId, sig } = env.payload ?? {}
        if (deviceId !== devId) return fail(dev, 'bad_sig', 'deviceId 与连接身份不符')
        if (!dev.nonce) return fail(dev, 'bad_sig', '没发过 hello')
        const ok = verifyChallenge(dev.signPublicKey, dev.nonce, sig)
        if (!ok) {
          sendTo(dev, serverFrame('auth_fail', devId, { reason: 'bad_sig' }))
          dev.endpoint?._close(4001)
          return
        }
        dev.lastSeq = Math.max(dev.lastSeq, Number(env.seq) || 0)
        sendTo(dev, serverFrame('auth_ok', devId, { deviceId, serverTime: now() }))
        dev.authed = true
        // 通知对端：我上线了
        if (dev.peer && device(dev.peer)) {
          sendTo(device(dev.peer), serverFrame('presence', dev.peer, { deviceId, online: true, lastSeen: now() }))
        }
        flushQueue(dev)
        return
      }
      case 'ping':
        sendTo(dev, serverFrame('pong', devId))
        return
      case 'pong':
        return
      case 'ack':
        return
      case 'relay': {
        if (!dev.authed) return fail(dev, 'bad_sig', '未认证')
        // seq 严格递增
        const seq = Number(env.seq)
        if (!Number.isInteger(seq) || seq <= dev.lastSeq) {
          return fail(dev, 'replay', `seq ${seq} <= ${dev.lastSeq}`)
        }
        dev.lastSeq = seq
        const target = dev.peer
        if (!target) return fail(dev, 'not_paired', '没有配对设备')
        // 回 ack：表示"服务器收到了"（`ackFrames:false` 用于测 PC 端「等 ack 才删 outbox」）
        if (ackFrames) sendTo(dev, serverFrame('ack', devId, { ackId: env.id }))
        deliverOrQueue(target, env)
        return
      }
      default:
        return fail(dev, 'bad_frame', `不处理 ${env.type}`)
    }
  }

  return {
    register,
    pair,
    device,
    /** 建一个端点（给 relay 的 createSocket 用）。 */
    connect(deviceId) {
      const dev = device(deviceId)
      if (!dev) throw new Error(`没有注册设备 ${deviceId}`)
      let handlers = {}
      const endpoint = {
        send(data) {
          // 异步投递，模拟真实网络（避免同步递归）
          queueMicrotask(() => fromClient(deviceId, data))
        },
        close() {
          endpoint._close(1000)
        },
        setHandlers(h) {
          handlers = h
          // 连上后服务器主动发 hello
          queueMicrotask(() => {
            h.onopen?.()
            dev.nonce = randomBytes(32).toString('base64')
            queueMicrotask(() => {
              endpoint._deliver(
                JSON.stringify(serverFrame('hello', deviceId, { serverTime: now(), nonce: dev.nonce })),
              )
            })
          })
        },
        _deliver(data) {
          handlers.onmessage?.(data)
        },
        _close(code = 1000) {
          const wasAuthed = dev.authed
          dev.endpoint = null
          dev.authed = false
          handlers.onclose?.(code, '')
          // 告诉对端"我下线了"（真服务器也要这么做）
          if (wasAuthed && dev.peer && device(dev.peer)) {
            sendTo(device(dev.peer), serverFrame('presence', dev.peer, { deviceId, online: false, lastSeen: now() }))
          }
        },
      }
      dev.endpoint = endpoint
      dev.authed = false
      return endpoint
    },
    /** 强制断开某台设备（模拟网络断/被杀后台）。 */
    kick(deviceId) {
      device(deviceId)?.endpoint?._close(4000)
    },
    /** 某台设备待投递的条数（模拟服务器上的离线队列）。 */
    queueSize(deviceId) {
      return device(deviceId)?.queue.length ?? 0
    },
    /** 已注册设备数。 */
    get deviceCount() {
      return devices.size
    },
  }
}

/**
 * 假手机：会完整走完握手，并能收发业务消息。
 *
 * 有了它，**电脑端不用等外包的 App 就能测完整链路**。
 *
 * @param {ReturnType<typeof createHub>} hub
 * @param {{deviceId: string, signPrivateKey: string, sessionKey: Buffer, onInner?: Function, now?: Function}} spec
 */
export function createMockPhone(hub, { deviceId, signPrivateKey, sessionKey, onInner = () => {}, now = () => Date.now() }) {
  const socket = hub.connect(deviceId)
  let ready = false
  let seq = 0
  const received = []

  function nextSeq() {
    return ++seq
  }

  function sendRaw(env) {
    socket.send(JSON.stringify(env))
  }

  socket.setHandlers({
    onopen: () => {},
    onmessage: (raw) => {
      const parsed = parseFrame(raw, { now: now() })
      if (!parsed.ok) return
      const env = parsed.envelope
      if (env.type === 'hello') {
        sendRaw(
          makeEnvelope({
            type: 'auth',
            from: 'android',
            to: 'server',
            seq: nextSeq(),
            payload: { deviceId, role: 'android', sig: signChallenge(signPrivateKey, env.payload.nonce) },
          }),
        )
        return
      }
      if (env.type === 'auth_ok') {
        ready = true
        return
      }
      if (env.type === 'ping') {
        sendRaw(makeEnvelope({ type: 'pong' }))
        return
      }
      if (env.type === 'relay') {
        let inner
        try {
          inner = openMessage(sessionKey, env.payload, env)
        } catch {
          return
        }
        received.push(inner)
        sendRaw(makeEnvelope({ type: 'ack', from: 'android', to: 'server', payload: { ackId: env.id } }))
        onInner(inner, env)
      }
    },
    onclose: () => {
      ready = false
    },
    onerror: () => {},
  })

  return {
    /** 发一条业务消息（手机 → 电脑方向）。 */
    send(inner) {
      const env = makeEnvelope({ type: 'relay', from: 'android', to: 'pc', seq: nextSeq(), payload: undefined })
      env.payload = sealMessage(sessionKey, inner, env)
      sendRaw(env)
      return env.id
    },
    get ready() {
      return ready
    },
    get received() {
      return received
    },
    disconnect() {
      socket._close(4000)
    },
    reconnect() {
      // 用 hub 重连（模拟 App 重新连上）
      const again = hub.connect(deviceId)
      socket.setHandlers = again.setHandlers.bind(again)
      again.setHandlers({
        onopen: () => {},
        onmessage: (raw) => {
          const parsed = parseFrame(raw, { now: now() })
          if (!parsed.ok) return
          const env = parsed.envelope
          if (env.type === 'hello') {
            sendRaw(
              makeEnvelope({
                type: 'auth',
                from: 'android',
                to: 'server',
                seq: nextSeq(),
                payload: { deviceId, role: 'android', sig: signChallenge(signPrivateKey, env.payload.nonce) },
              }),
            )
          } else if (env.type === 'auth_ok') {
            ready = true
          } else if (env.type === 'relay') {
            let inner
            try {
              inner = openMessage(sessionKey, env.payload, env)
            } catch {
              return
            }
            received.push(inner)
            sendRaw(makeEnvelope({ type: 'ack', from: 'android', to: 'server', payload: { ackId: env.id } }))
            onInner(inner, env)
          }
        },
        onclose: () => {
          ready = false
        },
        onerror: () => {},
      })
    },
  }
}
