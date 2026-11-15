/**
 * DSH ↔ DSH 对等通道 · 宿主插件
 *
 * ## 它是什么
 *
 * 两个 DSH 各装一份，暴露 5 个工具，消息走现有中继服务器：
 *
 * | 工具 | 干什么 |
 * |---|---|
 * | `dsh_peer_pair_start` | 用 server URL + bootstrap token + 设备名发起 DSH 配对，返回 8 位码 |
 * | `dsh_peer_pair_claim` | 输入配对码，落盘对端公钥/身份（被邀请方） |
 * | `dsh_peer_send` | 给对端发一条消息（离线自动进 outbox） |
 * | `dsh_peer_inbox` | 读最近收到的消息（正文 + 本地时间） |
 * | `dsh_peer_status` | 配对 / 连接 / outbox 状态；**顺带收尾发起方的配对** |
 *
 * ## 复用了手机通道的什么
 *
 * - `relay.js` 的连接 / 重连 / 心跳 / ack / outbox 补投（角色参数化成 `dsh`/`dsh`）
 * - `crypto.js` 的 X25519 + HKDF + AES-256-GCM（同一套 HKDF salt/info，别改）
 * - `store.js` 的 outbox / seq / kv / messages
 * - `protocol.js` 的信封与内层校验（额外认 `dsh.peer.message`，见 `peer-core.js`）
 *
 * ## 刻意没做的
 *
 * 1. **自动注入** —— 在某个对话里调用过任意 peer 工具后，该对话就记为目标会话；
 *    对端新消息落 inbox 后会用 `sessionController.resolveAgent` + `followup` 注入这个对话。
 *    未绑定会话时仍只落 inbox，不猜、不群发。
 * 2. **不改 profile** —— 这个包只是仓库里的交付物，暂不装进任何 profile。
 * 3. **不管手机通道** —— 手机配对/收发一行没动；DSH 配对是服务端的独立关系。
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'


import { deriveSessionKey } from './lib/crypto.js'
import { createRelay } from './lib/relay.js'

import {
  claimPairing,
  composeStatus,
  DEFAULT_DATA_DIR,
  formatInbox,
  loadIdentity,
  loadPairing,
  loadPeer,
  makePeerMessage,
  openPeerStore,
  PEER_ROLE,
  PEER_SEQ_KEY,
  readInbox,
  recordInbound,
  refreshPendingPairing,
  startPairing,
  validatePeerInner,
  wsUrlOf,
} from './peer-core.js'

export const name = 'dsh-peer-channel'

/**
 * 只注册工具，不注入会话。
 *
 * ⚠️ 函数式插件的 `inject` 是**模块级导出**（不是 `apply.inject`）——
 * 写错时症状是插件能加载、一用工具就抛 `cannot get property "tools" without inject`。
 */
export const inject = ['tools', 'sessionController', 'sessions']

const DEFAULTS = {
  /** 身份/私钥/落盘库在哪。**不进 git、不传服务器**。 */
  dataDir: DEFAULT_DATA_DIR,
  /** 中继服务器 wss 地址。空 = 只能用工具参数临时给。 */
  serverUrl: '',
  /** 首次配对令牌（服务端 config.yaml）。空 = 必须用工具参数给。 */
  bootstrapToken: '',
  /** 报给服务器的设备名。 */
  deviceName: 'dsh-peer',
  /** 心跳 / 重连退避（和手机通道同一套默认值）。 */
  heartbeatIntervalMs: 30_000,
  reconnectMinMs: 1_000,
  reconnectMaxMs: 60_000,
  /** 固定注入目标会话 id；空 = 用最近调用过 peer 工具的那个对话。 */
  sessionId: '',
  /** 日志。空 = 不写文件。 */
  logFile: '',
  /**
   * **测试注入**：createSocket(url) 的替身（生产不配，走 relay.js 默认的 WebSocket）。
   * 有了它，`test-peer-host.mjs` 能用内存假服务器验"工具 → relay → inbox"整条接线。
   */
  createSocket: null,
}

/** 工具结果统一形状（和 dsh-xiaoxing-handoff / dsh-memory 一致，宿主认这个）。 */
function defineTool(spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    timeoutMs: spec.timeoutMs,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute: spec.execute,
  }
}

/** 一句人话的错误（工具永远不把异常扔给宿主）。 */
function errText(prefix, error) {
  const message = error?.message ?? String(error)
  return `${prefix}：${message}`
}

export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }
  const dataDir = String(config.dataDir ?? '').trim() || DEFAULT_DATA_DIR

  function log(message) {
    if (!config.logFile) return
    try {
      mkdirSync(dirname(config.logFile), { recursive: true })
      appendFileSync(config.logFile, `[${new Date().toISOString()}] ${message}\n`, 'utf8')
    } catch {
      /* 日志写不了不能把通道搞崩 */
    }
  }

  let store = null
  let relay = null
  let lastError = ''

  /** 目标会话落盘键：哪个对话调用过 peer 工具，就注入哪个对话。 */
  const INJECT_SESSION_KEY = 'peer.injectSessionId'

  /** 工具执行上下文里的会话 id（memory / handoff 同一口径）。 */
  function execSessionId(exec) {
    const session = exec?.agent?.session
    if (!session) return ''
    return String(session.header?.id ?? session.id ?? '').trim()
  }

  /** 记住调用工具的那个对话；后续对端消息注入它。 */
  function rememberSession(exec) {
    const id = execSessionId(exec)
    if (!id) return
    try {
      const st = getStore()
      if (st.get(INJECT_SESSION_KEY) !== id) {
        st.set(INJECT_SESSION_KEY, id)
        log(`对端消息注入目标已绑定到会话 ${id}`)
      }
    } catch (error) {
      log(`记录注入目标失败：${error?.message}`)
    }
  }

  /**
   * 构造 DSH user message。
   *
   * 生产环境从 DSH 的 `@deepseek-ai/dsh-llm` 取官方工厂；测试环境没有这个包，
   * 退化成同形状对象（有 id/role/content/source），保证 host 测试可独立跑。
   */
  async function createPeerUserMessage({ content, source }) {
    try {
      const mod = await import('@deepseek-ai/dsh-llm')
      if (typeof mod.createUserMessage === 'function') return mod.createUserMessage({ content, source })
    } catch {
      /* 测试环境没有 DSH 包 */
    }
    return {
      id: `peer-msg-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`,
      role: 'user',
      content,
      source,
      createdAt: Date.now(),
    }
  }

  /** 把已落盘的对端消息注入目标对话；失败只记日志，不碰 relay。 */
  async function injectIncoming(inner, env) {
    const text = String(inner?.d?.text ?? '').trim()
    if (!text) return
    const target = getStore().get(INJECT_SESSION_KEY) || String(config.sessionId ?? '').trim()
    if (!target) {
      log('收到对端消息，但当前没有绑定注入会话（在目标对话里调用一次 dsh_peer_status 即可绑定）')
      return
    }
    if (!ctx.sessionController || !ctx.sessions) {
      log('收到对端消息，但 sessionController/sessions 不可用，只落 inbox')
      return
    }
    try {
      const resolved = await ctx.sessionController.resolveAgent(target)
      const agent = resolved?.agent ?? resolved
      if (!agent?.followup) {
        log(`注入失败：resolveAgent 没给出可用的 agent（${target}）`)
        return
      }
      const peerId = String(loadPeer(dataDir)?.peerDeviceId ?? '对端')
      const message = await createPeerUserMessage({
        content: [{ type: 'text', text: `【DSH 对端 ${peerId}】\n${text}` }],
        source: { kind: 'dsh-peer' },
      })
      agent.followup(message)
      if (typeof ctx.sessions.flush === 'function') await ctx.sessions.flush(agent.session)
      log(`对端消息已注入会话 ${target}（${text.length} 字）`)
    } catch (error) {
      log(`注入对端消息失败（${target}）：${error?.message}`)
    }
  }

  /** 懒开落盘库：没配对时不该因为打不开文件就整插件失败。 */
  function getStore() {
    if (!store) store = openPeerStore(dataDir)
    return store
  }

  function serverUrlNow() {
    return String(config.serverUrl ?? '').trim() || String(loadIdentity(dataDir)?.serverUrl ?? '').trim()
  }

  /**
   * 起（或复用）中继连接。
   *
   * 没身份 / 没配对 / 没 serverUrl 时**不起**，返回原因 —— 三种齐全才算能连。
   */
  function ensureRelay() {
    const identity = loadIdentity(dataDir)
    const peer = loadPeer(dataDir)
    const serverUrl = serverUrlNow()
    if (!identity) return { ok: false, reason: '还没有本机身份（先 dsh_peer_pair_start 或 dsh_peer_pair_claim）' }
    if (!peer) return { ok: false, reason: '还没配对（先 dsh_peer_pair_start / dsh_peer_pair_claim）' }
    if (!serverUrl) return { ok: false, reason: '没有 serverUrl（工具参数或 cordis 配置里给一个）' }

    if (relay && relay.state !== 'closed') return { ok: true, relay, already: true }

    let sessionKey
    try {
      sessionKey = deriveSessionKey(identity.ecdhPrivateKey, peer.peerEcdhPublicKey)
    } catch (error) {
      return { ok: false, reason: `会话密钥算不出来：${error?.message}` }
    }

    try {
      relay = createRelay({
        url: wsUrlOf(serverUrl),
        // 生产传 undefined（relay 用默认 WebSocket）；测试注入假 socket
        createSocket: typeof config.createSocket === 'function' ? config.createSocket : undefined,
        identity: {
          deviceId: identity.deviceId,
          signPrivateKey: identity.signPrivateKey,
          signPublicKey: identity.signPublicKey,
        },
        sessionKey,
        store: getStore(),
        // ★ 对等通道的角色参数：手机通道默认值一个字没动
        role: PEER_ROLE,
        peerRole: PEER_ROLE,
        seqKey: PEER_SEQ_KEY,
        validateInner: validatePeerInner,
        heartbeatIntervalMs: Number(config.heartbeatIntervalMs) || DEFAULTS.heartbeatIntervalMs,
        reconnectMinMs: Number(config.reconnectMinMs) || DEFAULTS.reconnectMinMs,
        reconnectMaxMs: Number(config.reconnectMaxMs) || DEFAULTS.reconnectMaxMs,
        onInner: (inner, env) => {
          try {
            const inserted = recordInbound(getStore(), inner, {
              envelopeId: env?.id,
              peerDeviceId: peer.peerDeviceId ?? '',
            })
            log(`收到对端消息 ${inserted ? '（新）' : '（重复，已忽略）'}：${String(inner?.d?.text ?? '').slice(0, 60)}`)
            if (inserted) void injectIncoming(inner, env)
          } catch (error) {
            log(`落盘对端消息失败：${error?.message}`)
          }
        },
        onPresence: (online, detail) => {
          log(`连接状态：${online ? '在线' : '离线'}（${detail?.event ?? detail?.via ?? '-'}）`)
        },
        onLog: (level, message, detail) => {
          if (level === 'error' || level === 'warn') lastError = String(message ?? '')
          log(`${level}: ${message}${detail ? ` ${JSON.stringify(detail)}` : ''}`)
        },
      })
      relay.start()
      log(`对等通道已启动：${wsUrlOf(serverUrl)}（本机 ${identity.deviceId} ↔ ${peer.peerDeviceId ?? '?'}）`)
      return { ok: true, relay }
    } catch (error) {
      log(`起连接失败：${error?.message}`)
      return { ok: false, reason: `起连接失败：${error?.message}` }
    }
  }

  /** 配对信息变了（认领成功 / 换了 serverUrl）→ 重建连接。 */
  function restartRelay() {
    if (relay) {
      try {
        relay.stop()
      } catch {
        /* 已经停了 */
      }
      relay = null
    }
    return ensureRelay()
  }

  function registerToolSafe(definition) {
    try {
      return ctx.tools.register(definition)
    } catch (error) {
      log(`注册工具 ${definition?.name} 失败：${error?.message}`)
      return () => {}
    }
  }

  const TOOL_TIMEOUT_MS = 120_000

  // ── 工具 ①：发起配对 ───────────────────────────────────────────
  ctx.effect(() =>
    registerToolSafe(
      defineTool({
        name: 'dsh_peer_pair_start',
        description:
          '发起 DSH↔DSH 配对（方案 B）。用中继服务器地址 + 首次配对令牌 + 设备名向服务器要一个 8 位配对码，' +
          '让对方在另一台 DSH 上用 dsh_peer_pair_claim 输入这个码。码 5 分钟内有效，一次只能有一个活码。' +
          '这个操作只建立 dsh↔dsh 关系，**不会影响手机通道**。' +
          '拿码之后用 dsh_peer_status 查对方有没有认领（认领后会自动落盘对端公钥）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            serverUrl: { type: 'string', description: '中继服务器地址，如 wss://host/v1/ws。不传用插件配置里的' },
            bootstrapToken: { type: 'string', description: '服务端 config.yaml 里的首次配对令牌。不传用插件配置里的' },
            deviceName: { type: 'string', description: '报给服务器的设备名（方便在服务器上认人），默认 dsh-peer' },
          },
        },
        timeoutMs: TOOL_TIMEOUT_MS,
        async execute(args = {}, exec) {
          try {
            rememberSession(exec)
            const serverUrl = String(args.serverUrl ?? '').trim() || String(config.serverUrl ?? '').trim()
            const bootstrapToken = String(args.bootstrapToken ?? '').trim() || String(config.bootstrapToken ?? '').trim()
            if (!serverUrl) return { text: '发起配对失败：没有 serverUrl（工具参数或 cordis 配置里给一个，形如 wss://host/v1/ws）' }
            if (!bootstrapToken) return { text: '发起配对失败：没有 bootstrapToken（服务端 config.yaml 里的首次配对令牌）' }

            const result = await startPairing({
              serverUrl,
              bootstrapToken,
              deviceName: String(args.deviceName ?? '').trim() || String(config.deviceName ?? ''),
              dataDir,
            })
            // 配对关系变了 → 旧连接（如果有）作废
            restartRelay()
            return {
              text:
                `配对码：${result.code}\n` +
                `${Math.round(result.expiresInSec / 60)} 分钟内有效。请对方在另一台 DSH 上执行 dsh_peer_pair_claim（配对码 ${result.code}）。\n` +
                `本机设备 ID：${result.deviceId}\n` +
                '对方认领后用 dsh_peer_status 查一次，对端公钥会自动落盘。',
            }
          } catch (error) {
            return { text: errText('发起配对失败', error) }
          }
        },
      }),
    ),
  )

  // ── 工具 ②：认领配对码 ─────────────────────────────────────────
  ctx.effect(() =>
    registerToolSafe(
      defineTool({
        name: 'dsh_peer_pair_claim',
        description:
          '用另一个 DSH 给的 8 位配对码完成配对（被邀请方）。成功后本机保存对端公钥/设备 ID 并建立 E2E 会话密钥，' +
          '随后消息走 dsh_peer_send / dsh_peer_inbox。' +
          '只建立 dsh↔dsh 关系，**不影响手机通道**；重新配对只会解绑旧的 DSH。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: {
            code: { type: 'string', description: '8 位配对码（大小写不敏感，忽略空格和连字符）' },
            serverUrl: { type: 'string', description: '中继服务器地址，如 wss://host/v1/ws。不传用插件配置里的' },
            bootstrapToken: { type: 'string', description: '仅发起方需要；认领方可不传（服务器认领接口不校验）' },
            deviceName: { type: 'string', description: '报给服务器的设备名，默认 dsh-peer' },
          },
        },
        timeoutMs: TOOL_TIMEOUT_MS,
        async execute(args = {}, exec) {
          try {
            rememberSession(exec)
            const serverUrl = String(args.serverUrl ?? '').trim() || String(config.serverUrl ?? '').trim()
            const bootstrapToken = String(args.bootstrapToken ?? '').trim() || String(config.bootstrapToken ?? '').trim()
            if (!serverUrl) return { text: '认领失败：没有 serverUrl（工具参数或 cordis 配置里给一个，形如 wss://host/v1/ws）' }

            const record = await claimPairing({
              serverUrl,
              bootstrapToken,
              code: args.code,
              deviceName: String(args.deviceName ?? '').trim() || String(config.deviceName ?? ''),
              dataDir,
            })
            const started = restartRelay()
            return {
              text:
                `配对成功 ↔ ${record.peerDeviceId ?? '(对端未报 id)'}\n` +
                `配对指纹：${record.pairingFingerprint}（对端应显示同一组数字）\n` +
                `会话密钥：已就绪（${record.keyFingerprint}）\n` +
                `连接：${started.ok ? '已开始连服务器（state=' + (started.relay?.state ?? '?') + '）' : started.reason}`,
            }
          } catch (error) {
            return { text: errText('认领失败', error) }
          }
        },
      }),
    ),
  )

  // ── 工具 ③：发消息 ─────────────────────────────────────────────
  ctx.effect(() =>
    registerToolSafe(
      defineTool({
        name: 'dsh_peer_send',
        description:
          '给已配对的另一个 DSH 发一条文本消息（E2E 加密，服务器只转发密文）。' +
          '对端离线时消息进本机 outbox，重连后自动补投（进程重启也不丢）。' +
          '没配对会直接报错，请先用 dsh_peer_pair_start / dsh_peer_pair_claim。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: {
            text: { type: 'string', description: `要发的内容（纯文本，≤${32_000} 字）` },
          },
        },
        timeoutMs: TOOL_TIMEOUT_MS,
        async execute(args = {}, exec) {
          try {
            rememberSession(exec)
            const peer = loadPeer(dataDir)
            if (!peer) return { text: '发送失败：还没配对（先 dsh_peer_pair_start 或 dsh_peer_pair_claim）' }
            const message = makePeerMessage(args.text)
            const started = ensureRelay()
            if (!started.ok) return { text: `发送失败：${started.reason}` }

            const result = started.relay.send(message)
            const pending = Number(started.relay.pending) || 0
            return {
              text: result.queued
                ? `已进入 outbox（第 ${pending} 条待发）—— 当前${started.relay.state === 'ready' ? '在线' : '离线'}，连上服务器后自动补投。消息 id：${result.id}`
                : `已发送（消息 id：${result.id}）${pending ? `，另有 ${pending} 条在 outbox 等 ack` : ''}`,
            }
          } catch (error) {
            return { text: errText('发送失败', error) }
          }
        },
      }),
    ),
  )

  // ── 工具 ④：读收件箱 ───────────────────────────────────────────
  ctx.effect(() =>
    registerToolSafe(
      defineTool({
        name: 'dsh_peer_inbox',
        description:
          '读最近从对端 DSH 收到的消息（正文 + 本地时间，新 → 旧）。' +
          '消息在收到时就已落盘（E2E 解密后），重启不丢；同一个信封重投不会重复出现。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'number', description: '最多读几条（默认 20，上限 200）' },
            hours: { type: 'number', description: '只看最近 N 小时（不传 = 不限时间，取最近 limit 条）' },
          },
        },
        timeoutMs: TOOL_TIMEOUT_MS,
        async execute(args = {}, exec) {
          try {
            rememberSession(exec)
            const entries = readInbox(getStore(), {
              limit: Number(args.limit) || 20,
              hours: Number(args.hours) || 0,
            })
            return { text: formatInbox(entries) }
          } catch (error) {
            return { text: errText('读收件箱失败', error) }
          }
        },
      }),
    ),
  )

  // ── 工具 ⑤：状态 ───────────────────────────────────────────────
  ctx.effect(() =>
    registerToolSafe(
      defineTool({
        name: 'dsh_peer_status',
        description:
          '查 DSH 对等通道状态：是否配对（对端 ID / 指纹）、连接是否在线、outbox 待发条数、已收条数。' +
          '如果本机有进行中的配对码，会顺手向服务器查一次状态 —— 对方已认领时自动落盘对端公钥。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        timeoutMs: TOOL_TIMEOUT_MS,
        async execute(_args = {}, exec) {
          try {
            rememberSession(exec)
            // 发起方的配对收尾就靠这里：有活码就去问一次服务器
            let pairingNote = ''
            try {
              const refreshed = await refreshPendingPairing({
                dataDir,
                serverUrl: serverUrlNow(),
                bootstrapToken: String(config.bootstrapToken ?? '').trim(),
              })
              if (refreshed.status === 'claimed' && refreshed.record) {
                restartRelay()
                pairingNote = `\n· 刚完成配对：对端 ${refreshed.record.peerDeviceId ?? '(未报 id)'}，配对码已核销\n`
              } else if (refreshed.status === 'expired') {
                pairingNote = '\n· 配对码已过期（重新 dsh_peer_pair_start）\n'
              } else if (refreshed.reason) {
                pairingNote = `\n· 配对码状态没查到：${refreshed.reason}\n`
              }
            } catch (error) {
              pairingNote = `\n· 配对码状态没查到：${error?.message}\n`
            }

            // 有身份+配对+地址才值得起连接；否则纯看本地状态
            if (!relay) ensureRelay()
            const identity = loadIdentity(dataDir)
            const peer = loadPeer(dataDir)
            const pairing = loadPairing(dataDir)

            let outbox = 0
            let inbox = 0
            try {
              const stats = getStore().stats()
              outbox = stats.outbox
              inbox = stats.messages
            } catch {
              /* 库还没建出来 = 0 条 */
            }

            const text = composeStatus({
              identity,
              peer,
              pairing,
              // ⚠️ 不用 relay.online：手机通道那份 relay 的 online 只在 setOnline() 时翻，
              //    ready 时并不会变 true（宿主从不读它，所以没人发现）。这里按状态算。
              relay: relay ? { state: relay.state, online: relay.state === 'ready' } : null,
              outbox,
              inbox,
              serverUrl: serverUrlNow(),
            })
            return { text: `${text}${pairingNote}${lastError ? `\n· 最近一次 warn/error：${lastError}` : ''}` }
          } catch (error) {
            return { text: errText('查状态失败', error) }
          }
        },
      }),
    ),
  )

  // 有身份+配对+地址就先把连接挂上（消息会在 outbox 里等着 / 对端在线就立刻到）
  try {
    const started = ensureRelay()
    log(started.ok ? '对等通道就绪' : `对等通道未启动：${started.reason}`)
  } catch (error) {
    log(`启动检查失败：${error?.message}`)
  }
}
