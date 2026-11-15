# dsh-peer-channel（DSH ↔ DSH 对等通道，方案 B · 客户端）

两个 DSH 各装一份，通过现有中继服务器互发消息。**复用手机通道的整条加密/队列实现**，只多一层 `dsh` 角色和独立配对。

设计文档：[`docs/02-方案与设计/DSH对等通道-方案B.md`](../../docs/02-方案与设计/DSH对等通道-方案B.md)
服务端契约：[`server/internal/pair/pair.go`](../../server/internal/pair/pair.go)（`/v1/dsh/pair/start|claim|status`，commit `1e242cd`）

> ⚠️ **本包暂不装进任何 profile。** 它只是仓库里的交付物：服务端已就绪，客户端等联调后再上线。
> 装上之后会多 5 个工具、多一条 WSS 长连接（有身份+配对才会连）。

## 工具（5 个）

| 工具 | 干什么 | 关键点 |
|---|---|---|
| `dsh_peer_pair_start` | 用 server URL + bootstrap token + 设备名发起 DSH 配对，返回 8 位码 | 码 5 分钟有效；**只建立 dsh↔dsh**，不动手机关系 |
| `dsh_peer_pair_claim` | 输入 8 位码完成配对，落盘对端公钥/身份 | 被邀请方用；成功后自动开始连服务器 |
| `dsh_peer_send` | 给对端发一条文本 | E2E 加密；离线进 outbox，重连补投 |
| `dsh_peer_inbox` | 读最近收到的消息（正文 + 本地时间） | 收到即落盘；同信封重投不重复 |
| `dsh_peer_status` | 配对 / 连接 / outbox 状态 | 有进行中的配对码时**顺手向服务器查一次**，对方认领后自动落盘对端公钥 |

发起方的配对收尾就靠 `dsh_peer_status`（没有单独 poll 工具，工具面保持 5 个）。

## 数据落在哪

默认 `dataDir = D:\dsh-study\peer-channel\`（**不进 git、不传服务器**）：

| 文件 | 内容 | 机密 |
|---|---|---|
| `identity.json` | 本机 Ed25519 + X25519 密钥对、device_id、serverUrl | **是**（私钥，0600） |
| `peer.json` | 对端公钥、设备 ID、配对指纹、密钥指纹 | 否（只有公钥+指纹） |
| `pairing.json` | 进行中的配对码 | 否 |
| `peer.sqlite3` | outbox / seq（`peer.seq`）/ kv / 收到的消息 | 收到的消息是明文（本机落盘） |

**会话密钥不落盘**：启动时用两边 X25519 现场推导（HKDF-SHA256，salt=`xiaoxing-phone-v1`、info=`msg`，与手机通道同一套参数）。

## 复用了手机通道的什么

| 能力 | 文件 |
|---|---|
| Ed25519/X25519、HKDF、AES-256-GCM、指纹 | `../dsh-xiaoxing-phone/crypto.js` |
| 信封、校验、SeqCounter、SeenWindow | `../dsh-xiaoxing-phone/protocol.js` |
| 连接 / 握手 / 心跳 / 重连 / ack / outbox 补投 | `../dsh-xiaoxing-phone/relay.js`（**参数化后**） |
| outbox / seq / kv / messages | `../dsh-xiaoxing-phone/store.js` |
| 设备 ID 推导、配对码规范化 | `../dsh-xiaoxing-phone/pairing.js` |

`relay.js` 这次新增 4 个参数，**默认值一个字没改**：

| 参数 | 默认（手机通道） | 对等通道 |
|---|---|---|
| `role` | `pc` | `dsh` |
| `peerRole` | `android` | `dsh` |
| `seqKey` | `phone.seq` | `peer.seq` |
| `validateInner` | protocol.js 的 36 种 | 额外认 `dsh.peer.message` |

内层消息类型 `dsh.peer.message` 只在对等通道的校验器里（`peer-core.js` 的 `validatePeerInner`），
**没有加进 protocol.js 的白名单** —— 手机通道的 36 种类型一个没变，测试锁着。

> ⚠️ 因为跨目录 import，这个包**不能单独 npm 安装**：必须与 `dsh-xiaoxing-phone` 同级放在仓库里。
> 真要发布，应把共用模块抽成包，而不是复制一份。

## 配一张网（联调时怎么用）

```text
DSH A（本机）                          DSH B（另一台）
dsh_peer_pair_start ──▶ 服务器 ──▶ 返回 ABCD2345
                                     dsh_peer_pair_claim{code:"ABCD2345"}
                                    ◀── 绑定 dsh↔dsh，返回对端公钥
dsh_peer_status ──▶ claimed ──▶ 自动落盘对端公钥
dsh_peer_send{text:"在吗"} ═══ WSS / E2E ═══▶ dsh_peer_inbox → "在吗"
```

服务器地址给 `wss://host/v1/ws` 或 `https://host` 都行（内部换算）；token 用服务端 `config.yaml` 里的 bootstrap token。

## 测试（不需要真服务器 / 不需要公网）

```bash
node C:/Users/17040/.dsh/plugins/dsh-peer-channel/test-peer-pairing.mjs      # 配对三接口的 HTTP 形状（mock fetch）
node C:/Users/17040/.dsh/plugins/dsh-peer-channel/test-peer-send-inbox.mjs   # 收发 / outbox / 补投 / inbox / 去重（内存假 hub）
node C:/Users/17040/.dsh/plugins/dsh-peer-channel/test-peer-host.mjs         # 宿主接线：5 个工具真的接上了 relay/store
node C:/Users/17040/.dsh/plugins/dsh-peer-channel/test-relay-role-params.mjs # role 参数化；手机通道默认值零退化
```

回归（手机通道，改了 relay.js 必跑）：

```bash
node plugins/dsh-xiaoxing-phone/test-relay-e2e.mjs
node plugins/dsh-xiaoxing-phone/test-protocol.mjs
node plugins/dsh-xiaoxing-phone/test-relay-reconnect.mjs
```

⚠️ 这些只证明**协议逻辑**：真实 WebSocket / TLS / Go 服务器 / 两个真实 DSH 实例的联调由 Lead 的集成测试覆盖。

## 后续（本版刻意没做）

1. **不注入 DSH 会话**：对端消息只落 inbox，等智能体自己调 `dsh_peer_inbox`。
   要自动送进某个会话，得拿 `sessionController` + 选会话，属于另一个决定（也会改工具面/运行时行为）。
2. **只装主 DSH**：本包已装 `desktop` profile；小星 `study` 未动。
3. **不做 DSH↔手机混聊**：服务端按 `paired_with` 投递，手机侧只认自己的配对。
4. **证书 pin**：沿用现有 TODO 119 的缺口，不因新通道自动解决。

## 排查

| 症状 | 先看 |
|---|---|
| 工具不在 | 包没装进 profile（`cordis.patch.yml` 的 insert 没加），或 `node < 22.5`（`node:sqlite` 不可用） |
| `dsh_peer_send` 一直进 outbox | `dsh_peer_status` 看连接 state；再查 serverUrl/token 是否和服务器一致 |
| 认证失败 / 收不到 | 服务器上两台设备是否 `role=dsh` 且 `paired_with` 互相指向 |
| 解密失败 | 两端配对后**别手工改 identity.json**；重新配对会重算密钥 |
| `device_conflict` | 同一个 device_id 用了不同公钥（多半是删了 identity.json 又没重新 start） |
