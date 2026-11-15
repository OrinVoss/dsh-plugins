#!/usr/bin/env node
/**
 * relay.js 角色参数化 · 回归自检
 *
 * 验两件事，缺一不可：
 *
 *   A. **手机通道零退化**：不传新参数时，认证 role、信封 from/to、seq 落盘键
 *      必须还是 `pc` / `android` / `phone.seq`，而且内层白名单里**没有**
 *      `dsh.peer.message`（对等通道的类型不许漏进手机通道）。
 *   B. **对等通道能用**：传 `role=dsh` / `peerRole=dsh` / `seqKey=peer.seq` /
 *      自定义 `validateInner` 时，认证与信封都对，seq 写自己的键。
 *
 * 用一个记录帧的假 socket，不连真服务器 —— 这里验的是"写出去的信封长什么样"。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { deriveSessionKey, generateDeviceKeys, openMessage } from './lib/crypto.js'
import { makeEnvelope } from './lib/protocol.js'
import { createRelay } from './lib/relay.js'
import { openStore } from './lib/store.js'
import { makePeerMessage, validatePeerInner } from './peer-core.js'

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

/** 记录所有写出去的帧的假 socket。 */
function makeProbe() {
  const sent = []
  let handlers = {}
  return {
    sent,
    socket: {
      send(data) {
        sent.push(JSON.parse(data))
      },
      close() {},
      setHandlers(h) {
        handlers = h
      },
    },
    open: () => handlers.onopen?.(),
    receive: (env) => handlers.onmessage?.(JSON.stringify(env)),
    last: (type) => [...sent].reverse().find((env) => env.type === type),
  }
}

/** 连上并完成认证；返回 { relay, probe }。 */
async function connectReady(options) {
  const probe = makeProbe()
  const relay = createRelay({
    url: 'ws://probe',
    createSocket: () => probe.socket,
    heartbeatIntervalMs: 60_000,
    silenceTimeoutMs: 120_000,
    reconnectMinMs: 10,
    reconnectMaxMs: 20,
    ...options,
  })
  relay.start()
  probe.open()
  probe.receive(makeEnvelope({ type: 'hello', from: 'server', to: 'pc', payload: { nonce: 'bm9uY2U=' } }))
  await new Promise((r) => setImmediate(r))
  probe.receive(makeEnvelope({ type: 'auth_ok', from: 'server', to: 'pc', payload: { deviceId: 'x' } }))
  await new Promise((r) => setImmediate(r))
  return { relay, probe }
}

console.log('relay.js 角色参数化 · 回归自检\n')

const root = mkdtempSync(join(tmpdir(), 'dsh-relay-roles-'))
const keys = generateDeviceKeys()
const peerKeys = generateDeviceKeys()
const sessionKey = deriveSessionKey(keys.ecdh.privateKey, peerKeys.ecdh.publicKey)
const identity = { deviceId: 'dev_test', signPrivateKey: keys.sign.privateKey, signPublicKey: keys.sign.publicKey }

// ── A. 默认值 = 手机通道（一字未改）──────────────────────────────
{
  const store = openStore(join(root, 'phone', 'phone.sqlite3'))
  const { relay, probe } = await connectReady({ identity, sessionKey, store })

  check('默认参数下认证成功', relay.state === 'ready', relay.state)
  const auth = probe.last('auth')
  check('默认 auth 帧 from=pc', auth?.from === 'pc', auth?.from)
  check('默认 auth payload.role=pc', auth?.payload?.role === 'pc', auth?.payload?.role)
  check('默认 auth 帧 to=server', auth?.to === 'server')

  relay.send({ k: 'chat.text', d: { text: '手机通道照旧' } })
  const frame = probe.last('relay')
  check('默认信封 from=pc / to=android', frame?.from === 'pc' && frame?.to === 'android', `${frame?.from} → ${frame?.to}`)
  check('默认信封能被对端解密', (() => {
    try {
      const inner = openMessage(sessionKey, frame.payload, frame)
      return inner.k === 'chat.text' && inner.d.text === '手机通道照旧'
    } catch {
      return false
    }
  })())
  check('默认 seq 落在 phone.seq', typeof store.get('phone.seq') === 'number')
  check('默认不动 peer.seq', store.get('peer.seq') === null)

  let threw = ''
  try {
    relay.send(makePeerMessage('对等通道的类型混进手机通道'))
  } catch (error) {
    threw = error.message
  }
  check('默认白名单里没有 dsh.peer.message（对等类型串不进来）', threw.includes('内层消息不合法'), threw)

  relay.stop()
  store.close()
}

// ── B. 对等通道参数 ──────────────────────────────────────────────
{
  const store = openStore(join(root, 'peer', 'peer.sqlite3'))
  const { relay, probe } = await connectReady({
    identity,
    sessionKey,
    store,
    role: 'dsh',
    peerRole: 'dsh',
    seqKey: 'peer.seq',
    validateInner: validatePeerInner,
  })

  check('对等参数下认证成功', relay.state === 'ready', relay.state)
  const auth = probe.last('auth')
  check('对等 auth 帧 from=dsh', auth?.from === 'dsh', auth?.from)
  check('对等 auth payload.role=dsh', auth?.payload?.role === 'dsh', auth?.payload?.role)

  relay.send(makePeerMessage('对等通道的消息'))
  const frame = probe.last('relay')
  check('对等信封 from=dsh / to=dsh', frame?.from === 'dsh' && frame?.to === 'dsh', `${frame?.from} → ${frame?.to}`)
  check('对等内层解出来是 dsh.peer.message', (() => {
    try {
      const inner = openMessage(sessionKey, frame.payload, frame)
      return inner.k === 'dsh.peer.message' && inner.d.text === '对等通道的消息'
    } catch {
      return false
    }
  })())
  check('对等 seq 落在 peer.seq', typeof store.get('peer.seq') === 'number')
  check('对等不动 phone.seq', store.get('phone.seq') === null)

  relay.stop()
  store.close()
}

// ── C. 参数校验（写错要当场炸，不要变成服务端 bad_sig）───────────
{
  const store = openStore(join(root, 'guard', 'peer.sqlite3'))
  const base = { identity, sessionKey, store, createSocket: () => makeProbe().socket }
  for (const [label, extra] of [
    ['空 role', { role: '' }],
    ['空 peerRole', { peerRole: '' }],
    ['validateInner 不是函数', { validateInner: 'nope' }],
  ]) {
    let threw = ''
    try {
      createRelay({ url: 'ws://probe', ...base, ...extra })
    } catch (error) {
      threw = error.message
    }
    check(`${label}：建 relay 就报错`, threw.length > 0, threw)
  }
  store.close()
}

rmSync(root, { recursive: true, force: true })

console.log()
if (fail === 0) {
  console.log(`全部通过 ✅（${pass} 项）`)
  console.log('⚠️ 只证明"写出去的信封与落盘键" —— 真服务器的角色校验由 Go 侧测试覆盖。')
  process.exit(0)
}
console.log(`有失败 ❌（${pass} 通过 / ${fail} 失败）`)
process.exit(1)
