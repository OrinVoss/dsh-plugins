/**
 * dsh-message-edit — 「撤回 / 编辑已发送消息」的客户端半边。
 *
 * 做两件事：
 *  1. **加按钮**：遮蔽官方 `conversation.chat.node` 的 `user` 渲染器（priority -1），
 *     外面套一层 `<Orig {...props} />` + 编辑/撤回按钮。
 *     依据：slot 的 catalog 明说 "Registering an already-occupied key replaces that
 *     occupant"，slot core 的规则是**同 key 不同 priority 共存、priority 最小者渲染**
 *     （官方是 0），所以 -1 即遮蔽；渲染器把合并好的 props 当**一个对象**传给组件，
 *     因此 `{...props}` 原样转发就能做到外观零妥协。
 *
 *     ⚠️ 关键坑（真机实测得出）：遮蔽条必须**复制官方条目的 `locale` 与 `inject`**。
 *     `kit.t` 只在条目声明了 `locale` 时才注入，`inject` 提供的 props（如 `useHostInfo`）
 *     同理；不复制就会让官方组件在渲染时抛 `t is not a function` /
 *     `useHostInfo is not a function`，条目被 slot 让位（abdicated），按钮也就不出现。
 *
 *  2. **隐藏被遮蔽的轮次**：客户端的对话记录是**原始日志视图**——表面替换（压缩也一样）
 *     只改变模型上下文，不会让旧气泡消失。本插件按"被遮蔽的轮次"隐藏对应的行。
 *
 *     这里不用"wrap 每个 chat node 渲染器"的做法：官方有几种节点（`tool-call`、`turn-tail`、
 *     `command`）自己声明了 children slot，而同一个 child slot 不能声明两次；不声明就拿不到
 *     官方 kit 里的 `renderSlot`，转发 props 后官方组件会崩。所以改为：按行上的
 *     `data-chat-turn` 做一次作用域内的显示过滤——没有属性的行沿用上一行的轮次（前向填充），
 *     然后**逐行**判断该轮次是否落在被遮蔽集合里。
 *
 *     ⚠️ **不要**改成"取第一个命中行 → 最后一个命中行的连续区间"。2026-10-14 之前就是这么写的，
 *     前提是"被遮蔽的轮次永远是后缀块"——**这个前提不成立**：撤回/编辑可以反复发生，中间夹着
 *     之后新建的正常轮次，被遮蔽轮次集合因此有空洞。真实会话日志实测：某个 133 轮的会话里
 *     16 个轮次被遮蔽，而连续区间是 103 个轮次，等于把 87 个**仍在模型上下文里**的轮次一起
 *     藏掉（用户看到的就是"撤回一条，消失好几条"）。
 *
 * 与宿主半边的通道：GET/POST /message-edit-api/*（与 btw / sysmon 同一套 webServer 约定）。
 * 客户端插件只能 require 真正的 __ModuleLoader__ 模块（react），不能 require app 内部 ESM 库，
 * 所以按钮与编辑框的样式都在这里自己写。
 */

window.__ModuleLoader__.load({
  id: 'dsh-message-edit',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')

    const ID = 'dsh-message-edit'
    const API = '/message-edit-api'
    const SLOT = 'conversation.chat.node'
    const HIDDEN_ATTR = 'data-msg-edit-hidden'
    /** 遮蔽节点（撤回/编辑占位）的 source.kind，与宿主侧 RECALL_SOURCE 一致。 */
    const RECALL_KIND = 'message-edit'
    const ROW_SELECTOR = '[data-chat-flow-key]'
    /** 退出编辑的动画时长；必须与 CSS 里 `me-edit-morph-out` 的时长一致。 */
    const CLOSE_MS = 150
    /**
     * 编辑框最小宽度。气泡比它窄时，多出来的宽度**全部向左长**（右缘锚定气泡右缘），
     * 这样 ✓/✕ 不会越出内容列；文本区铺满整个盒子（不要把多出的宽度再补成左内边距，
     * 那会把短消息挤成每行 5 个字——2026-10-19 真机反馈）。
     */
    const EDIT_MIN_WIDTH = 180

    const CN = !/^en/i.test((typeof navigator !== 'undefined' && navigator.language) || '')
    const COPY = {
      edit: CN ? '编辑' : 'Edit',
      retract: CN ? '撤回' : 'Recall',
      save: CN ? '保存并重新发送' : 'Save & resend',
      cancel: CN ? '取消编辑' : 'Cancel editing',
      editing: CN ? '编辑这条消息' : 'Edit this message',
      confirmTitle: CN ? '撤回这段对话？' : 'Recall this conversation?',
      confirmBody: (turn) => (CN
        ? `这条消息及其之后的对话（第 ${turn} 轮起）将不再进入模型上下文。\n原始会话日志仍会保留，只是从当前对话视图里隐藏。`
        : `This message and everything after it (turn ${turn}+) leaves the model context.\nThe raw log keeps them; this chat view hides that span.`),
      confirmOk: CN ? '撤回' : 'Recall',
      confirmCancel: CN ? '取消' : 'Cancel',
      busy: CN ? '当前轮次还没跑完，等它结束再操作。' : 'The current turn is still running; try again when it finishes.',
      failed: CN ? '操作失败：' : 'Failed: ',
      empty: CN ? '内容不能为空。' : 'Text cannot be empty.',
      done: (action) => (action === 'retract' ? (CN ? '已撤回' : 'Recalled') : (CN ? '已更新' : 'Updated')),
    }

    // ------------------------------------------------------------------ 样式
    //
    // 全部对齐官方 CSS module 的**原始取值**，不另造视觉语言：
    //  - 气泡/编辑态几何抄 `cJsG2q_userStack` + `cJsG2q_bubble`（宽度上限、radius-xl、10px 16px 内边距、
    //    content-font-size 与 22px+delta 行高）；
    //  - 按钮几何抄 `xD_KDq_action`（28px+delta 方钮、radius-sm、label-tertiary、hover 换
    //    interactive-bg-hover + label-secondary、图标 15px+delta）；
    //  - 编辑框按键行为与内联编辑器抄 QueueDock 的 `QueueEditor`（Enter 保存 / Shift+Enter 换行 /
    //    Esc 取消、随内容自增高、纯图标按钮、无自造标题）。

    const CSS = `
[${HIDDEN_ATTR}]{display:none!important}
/*
 * 包装层必须是**普通块**，不能是 flex：官方 .userStack 的
 * max-width:min(calc(--dsh-chat-content-width * .702), 82%) 里那 82% 是相对
 * .userRow 的宽度算的。一旦把 .userRow 变成 align-items:flex-end 下的 flex item，
 * 它就收缩到内容宽，82% 的基准随之变小 —— 同一句话会比原生更早换行（2026-10-11 用户截图：
 * 同一条消息一条一行、一条两行）。我们的按钮/编辑框/确认气泡全是绝对定位，不需要 flex。
 */
.me-root{position:relative;display:block;width:100%;min-width:0}
/*
 * 操作行落在**原生操作行内部**：官方 MessageIconActions 的 extraActions 就排在这两个位置
 * （复制键之后、同样 gap 8、同样 28px+delta 的方钮）。气泡那侧的调用点没传 extraActions，
 * 所以这里用"给原生行加 padding-right 挤开、自己的按钮绝对定位补进腾出的空位"复刻它。
 */
.me-root [data-clock="start"]{padding-right:calc(72px + 2 * var(--dsh-content-font-delta,0px))}
.me-actions{position:absolute;right:0;bottom:0;display:flex;align-items:center;justify-content:flex-end;gap:8px;
  height:calc(28px + var(--dsh-content-font-delta,0px));transition:opacity 80ms ease}
/* 与官方一致：非最后一条用户消息的操作行默认隐藏，悬停/聚焦才显形 */
@media (hover:hover){
  [data-chat-flow-kind=user]:has(~ [data-chat-flow-kind=user]) .me-actions{opacity:0}
  [data-chat-flow-kind=user]:has(~ [data-chat-flow-kind=user]):hover .me-actions,
  [data-chat-flow-kind=user]:has(~ [data-chat-flow-kind=user]):focus-within .me-actions{opacity:1}
}
/*
 * 编辑态：官方消息本体照常渲染（附件/图片/引用摘要都不丢），编辑器原位覆盖在气泡上，
 * 所以此时把插进原生操作行的那两个按钮收起来，并撤掉为它们预留的 padding-right。
 */
.me-root[data-editing="1"] .me-actions{display:none}
.me-root[data-editing="1"] [data-clock="start"]{padding-right:0;visibility:hidden}
/*
 * 过渡动画：气泡的蓝色填充 → 白底、无边框 → 蓝描线，再让 ✓/× 稍微后一步淡入。
 * 刻意**不做透明度/缩放**：编辑器的字号、行高、内边距与气泡逐项对齐（10px 16px 内容盒），
 * 所以文字在原地不动，只有底色与描线在变——这才是"无缝"。
 */
@keyframes me-edit-morph{
  0%{background:var(--dsw-specific-bubble);border-color:transparent}
  100%{background:var(--dsw-alias-bg-base,#fff);border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}
}
@keyframes me-edit-fade{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}
/* 退出编辑：反向把白底 + 蓝描线变回气泡蓝、描线消失；播完才卸载编辑器，所以不会"啪"地跳回去 */
@keyframes me-edit-morph-out{
  0%{background:var(--dsw-alias-bg-base,#fff);border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}
  100%{background:var(--dsw-specific-bubble);border-color:transparent}
}
.me-editor{animation:me-edit-morph 160ms cubic-bezier(.2,.7,.3,1) both}
.me-editor[data-closing="1"]{animation:me-edit-morph-out 150ms cubic-bezier(.4,0,.6,1) both;pointer-events:none}
.me-editor[data-closing="1"] .me-editor-actions{opacity:0;transition:opacity 80ms ease}
.me-editor[data-closing="1"] .me-editor-input{caret-color:transparent}
.me-editor-actions{animation:me-edit-fade 140ms ease 70ms backwards}
/*
 * 退出编辑时操作行消失又出现：让它在切回来时也淡入一下。
 * ⚠️ 只能用 backwards，不能用 both —— both 会长期把 opacity 钉在 1，
 * 压过"非最后一条用户消息默认隐藏、悬停才显形"的规则。
 */
.me-actions{animation:me-edit-fade 140ms ease backwards}
@media (prefers-reduced-motion:reduce){
  .me-editor,.me-editor[data-closing="1"],.me-editor-actions,.me-actions{animation:none}
}
/*
 * 编辑态：**白底 + 蓝色描线**（与气泡的蓝色填充区分开，读作"可编辑的输入框"），
 * 几何由内联样式给出（实测原气泡的 top/left/宽/最小高），所以整块不位移不跳尺寸。
 */
.me-editor{box-sizing:border-box;max-width:100%;z-index:30;
  background:var(--dsw-alias-bg-base,#fff);
  border:1px solid var(--dsw-alias-state-business-primary,#4d6bfe);
  border-radius:var(--dsw-radius-xl);
  padding:9px 15px;color:var(--dsw-alias-label-primary);
  font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));
  display:flex;flex-direction:column}
.me-editor-input{box-sizing:border-box;width:100%;margin:0;padding:0;
  min-height:calc(22px + var(--dsh-content-font-delta,0px));max-height:40vh;overflow-y:auto;resize:none;
  background:0 0;border:0;outline:none;color:inherit;font:inherit;line-height:inherit;
  white-space:pre-wrap;word-break:break-word}
.me-editor-input::placeholder{color:var(--dsw-alias-label-tertiary)}
/*
 * ✓/✕ **不进盒子**：绝对定位到盒子下方（正好是官方操作行那一行）。
 * 这一行曾经在盒子里占高度，导致编辑框永远比原气泡高一行——用户看到的
 * "编辑框没贴合气泡"就是这个：底部多悬出来一条。
 * 现在盒子的高度 = max(实测气泡高, 文字高+上下内边距)，初始状态下与气泡**完全相等**；
 * 用户继续打字时盒子向下长，按钮跟着往下走。
 */
.me-editor-actions{position:absolute;right:0;top:calc(100% + 4px);
  display:flex;align-items:center;justify-content:flex-end;gap:8px;
  height:calc(28px + var(--dsh-content-font-delta,0px))}
/* 方钮几何抄官方 xD_KDq_action：28px+delta、radius-sm、label-tertiary、hover 换色、图标 15px+delta */
.me-icon{box-sizing:border-box;width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));
  border-radius:var(--dsw-radius-sm);border:none;background:0 0;color:var(--dsw-alias-label-tertiary);
  cursor:pointer;padding:6px;display:inline-flex;align-items:center;justify-content:center}
.me-icon svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}
.me-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.me-icon:disabled{cursor:default;opacity:.4}
.me-toast{position:fixed;left:50%;bottom:104px;transform:translateX(-50%);z-index:3000;
  background:var(--dsw-specific-menu,rgba(30,30,30,.92));color:var(--dsw-alias-label-primary,#fff);
  border-radius:var(--dsw-radius-lg,12px);padding:7px 14px;font-size:13px;line-height:20px;
  backdrop-filter:var(--dsw-menu-backdrop-filter,none);
  box-shadow:var(--dsw-elevation-prominent,0 6px 24px rgba(0,0,0,.25));pointer-events:none;opacity:.96}
/*
 * 撤回确认气泡：**挂在消息行内**的小弹层，不做全屏遮罩。
 *
 * 为什么不用全屏 Mask + Dialog（2026-10-10 真机反馈）：挂在 document.body 上的固定层
 * 会被 DSH 应用自身的 overlay 层盖住——视觉上能看到（看着像"弹出来了"），但按钮收不到
 * 点击，表现为"取消不了、撤回也撤回不了"，还会把整个界面挡住。挂进消息行（.me-root 的
 * 子元素）之后：天然在应用 DOM 树里不会被压住、不遮挡界面、点外面或按 Esc 就能关，
 * 观感就是"消息下面的一个小气泡"。
 *
 * 视觉抄官方弹层/菜单：--dsw-menu-surface-fill + --dsw-menu-backdrop-filter +
 * --dsw-radius-lg + --dsw-elevation-panel；按钮抄官方 Button 原子的 .sm 尺寸
 * （28px 高 / 12px 字号 / radius-sm），配色与 hover 取值同样来自官方原子。
 */
/*
 * 注意：**不要**给 .me-root 抬 z-index。曾经这么干过（想压过输入框），结果整条消息
 * 行（含蓝色气泡本体）都被抬到输入框上面，看起来像气泡浮在输入框里。
 * 现在方向由翻转保证（气泡永远不会和输入框重叠）。
 *
 * 但**弹窗自己**必须抬得足够高：官方代码块的吸顶条是 z-index:7（.xpvNua_slot 等），
 * 早先这里只有 z-index:1，旁边一有代码块，它的头部就盖住这个气泡的右半边
 * （2026-10-28 真机截图）。取 40：高于所有官方**流内**浮层（吸顶条 ≤7 等），
 * 又低于官方菜单/面板的 1100，所以官方弹层仍然压在它上面。
 */
.me-confirm{position:fixed;z-index:40;
  box-sizing:border-box;display:flex;flex-direction:column;gap:10px;
  width:max-content;max-width:min(300px,80vw);padding:12px;
  border-radius:var(--dsw-radius-lg,12px);
  background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,#fff));
  backdrop-filter:var(--dsw-menu-backdrop-filter,none);
  box-shadow:var(--dsw-elevation-panel,var(--dsw-elevation-prominent,0 8px 24px rgba(0,0,0,.18)));
  animation:me-confirm-in var(--ds-transition-duration,140ms) var(--ds-ease-in-out,ease-out);
  max-height:min(40vh,320px);overflow:auto}
/* 定位由 JS 实测后内联。**必须 fixed**：气泡原本是消息行内的绝对定位元素，而行在对话滚动
   容器（overflow:auto）里，绝对定位会被容器从底部裁掉——真机上最后一行「…视图里隐藏。」
   被切掉半个字（2026-11-06 截图）。fixed 相对视口定位，不受任何祖先 overflow 裁剪。 */
.me-confirm[data-ready="0"]{visibility:hidden;pointer-events:none}
.me-confirm-title{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:510;line-height:20px}
.me-confirm-text{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;white-space:pre-wrap}
.me-confirm-actions{display:flex;align-items:center;justify-content:flex-end;gap:6px}
.me-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;
  height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,6px);cursor:pointer;
  font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);background:transparent}
.me-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid
  var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}
.me-btn-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.me-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.me-btn-ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.me-btn-ghost:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
@keyframes me-confirm-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.me-confirm{animation:none}}
`

    function ensureCss() {
      const existing = document.querySelector(`style[data-plugin-css="${ID}"]`)
      if (existing !== null) {
        // 别的包可能误认领过，改回自己名下，免得它热更时把我们的样式一起带走。
        if (existing.getAttribute('data-plugin') !== ID) existing.setAttribute('data-plugin', ID)
        return
      }
      const tag = document.createElement('style')
      tag.setAttribute('data-plugin-css', ID)
      tag.setAttribute('data-plugin', ID)
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    // ------------------------------------------------------- 被遮蔽轮次的共享状态

    const EMPTY = []
    /** sessionId → hiddenTurns（升序去重数组）。 */
    const hiddenBySession = new Map()
    /** 已经拉过一次 state 的会话。 */
    const loaded = new Set()
    const inflight = new Set()
    const listeners = new Set()
    let version = 0

    function notify() {
      version += 1
      for (const listener of listeners) listener(version)
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }

    function setHidden(sessionId, turns) {
      const next = Array.isArray(turns) ? [...new Set(turns)].filter((n) => Number.isFinite(n)).sort((a, b) => a - b) : EMPTY
      const prev = hiddenBySession.get(sessionId)
      if (prev !== undefined && prev.length === next.length && prev.every((v, i) => v === next[i])) return
      hiddenBySession.set(sessionId, next)
      notify()
    }

    function fetchState(sessionId, force) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (force !== true && (loaded.has(sessionId) || inflight.has(sessionId))) return
      inflight.add(sessionId)
      fetch(`${API}/state?sessionId=${encodeURIComponent(sessionId)}`)
        .then((response) => response.json())
        .then((payload) => {
          loaded.add(sessionId)
          if (payload !== null && payload.ok === true) setHidden(sessionId, payload.hiddenTurns ?? EMPTY)
        })
        .catch(() => { loaded.add(sessionId) })
        .finally(() => { inflight.delete(sessionId) })
    }

    /** 把渲染期/请求期的错误报给宿主，真机上才有得查。 */
    function report(where, error) {
      const message = error !== null && error !== undefined && error.message !== undefined ? String(error.message) : String(error)
      try {
        fetch(`${API}/client-error`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            where,
            message,
            stack: error !== null && error !== undefined && error.stack !== undefined ? String(error.stack) : undefined,
          }),
        }).catch(() => {})
      } catch {}
      console.error(`[${ID}] ${where}: ${message}`)
    }

    /** 透明/无填充色的判断（`background-color` 的三种"没底色"写法）。 */
    function hasFill(background) {
      return background !== undefined && background !== null && background !== ''
        && background !== 'transparent' && background !== 'rgba(0, 0, 0, 0)'
    }

    /**
     * 纯函数：从候选块里挑出**气泡**，返回它的 rect（挑不到返回 null）。
     *
     * 规则：有填充色 → 其中 `text` 含消息开头（probe）的里**面积最小**者胜（文字 span 没底色会被
     * 跳过、祖先块面积更大不会被选中，剩下的就是气泡本体）；一个都没命中就退回**面积最大**者。
     * 独立成纯函数是为了让 selfcheck 用合成候选跑真代码——"别按 DOM 层级猜"这条教训值得有算例。
     *
     * @param candidates - [{ rect, background, text }]。
     * @param probe - 消息开头（最多 12 字），空串表示只按面积兜底。
     */
    function pickBubbleRect(candidates, probe) {
      let bubble = null
      let bubbleArea = Infinity
      let biggest = null
      let biggestArea = 0
      for (const item of Array.isArray(candidates) ? candidates : []) {
        if (item === null || typeof item !== 'object' || !hasFill(item.background)) continue
        const rect = item.rect
        if (rect === undefined || rect === null || rect.width <= 0 || rect.height <= 0) continue
        const area = rect.width * rect.height
        if (area > biggestArea) { biggestArea = area; biggest = rect }
        if (probe !== '' && typeof item.text === 'string' && item.text.indexOf(probe) !== -1 && area < bubbleArea) {
          bubbleArea = area
          bubble = rect
        }
      }
      return bubble !== null ? bubble : biggest
    }

    /**
     * 纯函数：由实测气泡宽度算编辑框宽度 = max(气泡宽, EDIT_MIN_WIDTH)。
     * 盒子右缘锚定气泡右缘，所以多出来的宽度**全部长在左边**（不会越出内容列、不挤滚动条）。
     *
     * ⚠️ 2026-10-19 教训：**不要**再把多出的宽度用左内边距补回去（那是为了"文字一个像素不动"）。
     * 那样文本区只剩气泡本身的宽度，一条 17 字的消息会挤成每行 5 个字（真机截图），根本没法编辑。
     * 现在文本区铺满整个盒子；只有"气泡本身比 180px 还窄"时文字才会向左铺开。
     *
     * @param bubbleWidth - 实测气泡宽度（CSS px）。
     * @returns 编辑框宽度（CSS px）。
     */
    function editorBoxWidth(bubbleWidth) {
      return Math.max(bubbleWidth, EDIT_MIN_WIDTH)
    }

    // ------------------------------------------------------------------ 行过滤

    /**
     * 纯函数：判定每一行该不该隐藏。
     *
     * **必须逐行判断，绝不能取"首尾连续区间"**（2026-10-14 修正）：撤回/编辑可以多次发生，
     * 中间夹着之后新建的正常轮次，所以被遮蔽轮次集合**有空洞**——取连续区间会把空洞里那些
     * 仍在模型上下文里的轮次一起藏掉。真实日志实测：16 个被遮蔽轮次，连续区间却是 103 个，
     * 多藏 87 个（用户反馈"撤回一条，消失好几条"）。
     *
     * 没有 `data-chat-turn` 的行沿用上一行的轮次（前向填充）；首个带轮次的行之前不藏。
     * 独立成纯函数是为了让 selfcheck 能把真函数抠出来直接验证（含"有空洞"的用例）。
     *
     * @param rawTurns - 每行 `data-chat-turn` 的原始值（null/'' = 该行没有轮次属性）。
     * @param turns - 被遮蔽的轮次号数组。
     * @returns 与 rawTurns 等长的布尔数组。
     */
    function hiddenRowFlags(rawTurns, turns) {
      const set = new Set(Array.isArray(turns) ? turns : EMPTY)
      let current
      return (Array.isArray(rawTurns) ? rawTurns : []).map((raw) => {
        const parsed = raw === null || raw === undefined || raw === '' ? Number.NaN : Number(raw)
        if (Number.isFinite(parsed)) current = parsed
        return Number.isFinite(current) && set.has(current)
      })
    }

    /**
     * 在给定容器内隐藏"被遮蔽轮次"的行（判定见 hiddenRowFlags）。
     *
     * @param container - 对话流容器（行元素的父节点）。
     * @param turns - 被遮蔽的轮次号数组。
     */
    function applyHiddenRows(container, turns) {
      if (container === null || container === undefined) return
      const rows = [...container.querySelectorAll(ROW_SELECTOR)]
      const flags = hiddenRowFlags(rows.map((row) => row.getAttribute('data-chat-turn')), turns)
      rows.forEach((row, index) => {
        if (flags[index]) row.setAttribute(HIDDEN_ATTR, '1')
        else row.removeAttribute(HIDDEN_ATTR)
      })
      // 例外：**撤回/编辑的占位节点必须留着**。官方把它渲染成「上下文」注入行
      // （conversation.chat.node 里 kind !== 'user' 的 user/message 都走 ContextInjectionRow，
      // 折叠摘要取 source.summary）——它就是用户唯一能看到"这里被撤回了"的地方；
      // 而它和它遮蔽的消息同属一轮，不加例外会被整轮藏掉（2026-10-11 用户反馈）。
      // 识别优先看自己打的标记，其次看官方注入行的 producer 标签（= source.kind）。
      rows.forEach((row) => {
        const tagged = row.querySelector('[data-context-source]')
        const isMask = row.querySelector('[data-me-mask="1"]') !== null
          || (tagged !== null && (tagged.textContent || '').trim() === RECALL_KIND)
        if (isMask) row.removeAttribute(HIDDEN_ATTR)
      })
    }

    // ------------------------------------------------------------------ 组件

    function textOf(message) {
      const blocks = message !== null && typeof message === 'object' && Array.isArray(message.content) ? message.content : []
      return blocks
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
    }

    /** 一条 node 所属的轮次（与 ChatNodeSeat 的 turnOf 一致）。 */
    function turnOf(node) {
      const location = node === undefined ? undefined : node.location
      return location !== undefined && (location.kind === 'turn' || location.kind === 'step') ? location.turn.turn : undefined
    }

    function toast(text, tone) {
      const el = document.createElement('div')
      el.className = 'me-toast'
      el.textContent = text
      if (tone === 'error') el.style.color = 'var(--dsw-alias-state-error-primary,#ff6b6b)'
      document.body.appendChild(el)
      window.setTimeout(() => { el.remove() }, tone === 'error' ? 4200 : 2000)
    }

    /**
     * 官方 `IconCheckOutlineRegular` 的 art work（viewBox 16、stroke 1、size 15+delta）内联。
     * 客户端插件不能 require app 内部 ESM 库（ui-primitives），所以路径数据只能内联。
     */
    function IconCheck({ className }) {
      return React.createElement('svg', {
        className, width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', strokeWidth: 1,
      }, React.createElement('path', {
        d: 'M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4',
        stroke: 'currentColor',
      }))
    }

    /** 官方 `IconCloseOutlineRegular` 的 art work，同样内联。 */
    function IconClose({ className }) {
      return React.createElement('svg', {
        className, width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', strokeWidth: 1,
      },
      React.createElement('path', { d: 'M2.5 2.5L13.5 13.5', stroke: 'currentColor' }),
      React.createElement('path', { d: 'M13.5 2.5L2.5 13.5', stroke: 'currentColor' }))
    }

    /** 官方 `IconEditOutlineRegular`（铅笔）的 art work，同样内联。 */
    function IconEdit({ className }) {
      return React.createElement('svg', {
        className, width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', strokeWidth: 1,
      },
      React.createElement('path', {
        d: 'M8.85596 2.69971H4.19971C3.37141 2.69971 2.69992 3.37146 2.69971 4.19971V11.8003C2.69992 12.6285 3.37141 13.3003 4.19971 13.3003H11.8003C12.6283 13.2999 13.3001 12.6283 13.3003 11.8003V7.89893H14.3003V11.8003C14.3001 13.1806 13.1806 14.2999 11.8003 14.3003H4.19971C2.81913 14.3003 1.69992 13.1808 1.69971 11.8003V4.19971C1.69992 2.81918 2.81913 1.69971 4.19971 1.69971H8.85596V2.69971Z',
        fill: 'currentColor',
      }), React.createElement('path', { d: 'M7.7849 8.23878L13.888 2.13574', stroke: 'currentColor' }))
    }

    /**
     * 「撤回」= 掉头箭头（↩ 的 U-turn 变体：横线向右、绕半圆折回左下、左端带箭头）。
     *
     * 官方图标库里没有撤销/掉头箭头（只有垃圾桶、×、←、↻），按用户给的参考图形
     * 手绘同形路径，但保持官方图标那套约定：viewBox 16×16、`fill:none`、`stroke:currentColor`、
     * strokeWidth 1，所以和旁边的复制键视觉一致。
     */
    function IconRetract({ className }) {
      return React.createElement('svg', {
        className, width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', strokeWidth: 1,
      },
      // 横线 → 右侧半圆折回 → 底部回程
      React.createElement('path', { d: 'M2 6.5H10A3 3 0 0 1 10 12.5H6.4', stroke: 'currentColor' }),
      // 左端箭头
      React.createElement('path', { d: 'M5 3.5L2 6.5L5 9.5', stroke: 'currentColor' }))
    }

    /**
     * user 渲染器的遮蔽件：官方气泡 + 编辑 / 撤回按钮；编辑时换成内联编辑框。
     */
    /**
   * 只做一件事的错误边界：**官方组件抛错时，别让我们的 slot 条目被让位**。
   *
   * 为什么必须有（2026-11-15，DSH 0.2.2-rc.3 真机事故）：slot core 的规则是「条目渲染抛错
   * → 记进 abdicated 集合 → entriesOfSlot 跳过它 → 退回同 key 的下一个条目（官方）」。
   * 于是界面表现成"插件按钮凭空不见了"，气泡还是官方渲染的，连报错都看不到。
   * 用 class 组件是因为函数组件做不了 componentDidCatch。
   */
  class OriginalBoundary extends React.Component {
    constructor(props) {
      super(props)
      this.state = { failed: false }
    }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    componentDidCatch(error) {
      if (typeof this.props.onError === 'function') this.props.onError(error)
    }
    render() {
      if (this.state.failed) return this.props.fallback === undefined ? null : this.props.fallback
      return this.props.children
    }
  }

  function makeUserShadow(resolveOriginal) {
      return function UserNodeWithRecall(props) {
        const rootRef = React.useRef(null)
        const [, setTick] = React.useState(0)
        const node = props.node
        const data = (node === undefined || node.data === undefined) ? {} : node.data
        const sessionId = props.sessionId
        const [editing, setEditing] = React.useState(false)
        const [draft, setDraft] = React.useState('')
        const [busy, setBusy] = React.useState(false)
        const [closing, setClosing] = React.useState(false)
        const [editBox, setEditBox] = React.useState(null)
        const [confirming, setConfirming] = React.useState(false)
        // 确认气泡的实测定位：{ right, top | bottom, maxHeight }；null = 还没量到（先隐藏，避免闪）
        const [confirmBox, setConfirmBox] = React.useState(null)
        const confirmRef = React.useRef(null)
        const originalText = React.useMemo(() => textOf(data), [data])
        // 这个节点是不是本插件写下的遮蔽占位（撤回/编辑）？
        const isRecallMask = data.source !== null && typeof data.source === 'object'
          && data.source.kind === RECALL_KIND
        const inputRef = React.useRef(null)

        // 与官方 QueueEditor 同款：随内容自增高，长到 CSS 上限（40vh）后自己滚。
        React.useLayoutEffect(() => {
          const node = inputRef.current
          if (node === null) return
          node.style.height = 'auto'
          node.style.height = `${node.scrollHeight + node.offsetHeight - node.clientHeight}px`
        }, [draft, editing])

        // 订阅被遮蔽轮次的变化。
        React.useEffect(() => {
          const unsubscribe = subscribe(() => setTick((value) => value + 1))
          return () => { unsubscribe() }
        }, [])

        // 进入会话时拉一次状态。
        React.useEffect(() => {
          if (typeof sessionId === 'string' && sessionId !== '') fetchState(sessionId)
        }, [sessionId])

        // 把行过滤同步到当前对话流容器，并在 DOM 变化后重放。
        React.useEffect(() => {
          const locate = () => {
            const element = rootRef.current
            if (element === null) return null
            const row = element.closest(ROW_SELECTOR)
            return row === null ? null : row.parentElement
          }
          let scheduled = false
          let container = locate()
          const sync = () => {
            scheduled = false
            container = locate() ?? container
            const turns = hiddenBySession.get(sessionId)
            if (turns === undefined || turns.length === 0) {
              // 没有遮蔽时也要清掉本容器里的历史标记（会话切换 / 状态被重置）。
              if (container !== null) for (const row of container.querySelectorAll(`[${HIDDEN_ATTR}]`)) row.removeAttribute(HIDDEN_ATTR)
              return
            }
            applyHiddenRows(container, turns)
          }
          const schedule = () => {
            if (scheduled) return
            scheduled = true
            window.requestAnimationFrame(sync)
          }
          sync()
          const observer = new MutationObserver(schedule)
          observer.observe(document.body, { childList: true, subtree: true })
          return () => { observer.disconnect() }
        }, [sessionId, version])

        const run = async (action, text) => {
          if (busy) return
          setBusy(true)
          try {
            const state = await fetch(`${API}/state?sessionId=${encodeURIComponent(sessionId)}`).then((r) => r.json()).catch(() => null)
            if (state !== null && state.ok === true && state.live === true && state.idle === false) {
              toast(COPY.busy, 'error')
              return
            }
            const response = await fetch(`${API}/apply`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sessionId, seq: data.seq, action, ...(action === 'edit' ? { text } : {}) }),
            })
            const payload = await response.json().catch(() => null)
            if (payload === null || payload.ok !== true) {
              toast(COPY.failed + (payload && payload.error && payload.error.message ? payload.error.message : `HTTP ${response.status}`), 'error')
              return
            }
            setHidden(sessionId, [...(hiddenBySession.get(sessionId) ?? []), ...(payload.hiddenTurns ?? [])])
            closeEditor()
            if (payload.promptError !== undefined) toast(COPY.failed + payload.promptError, 'error')
            else toast(COPY.done(action))
            fetchState(sessionId, true)
          } catch (error) {
            toast(COPY.failed + (error !== null && error !== undefined && error.message ? error.message : String(error)), 'error')
          } finally {
            setBusy(false)
          }
        }

        const Original = resolveOriginal('user')

        /**
         * 渲染官方组件，外面套一层最小错误边界。
         *
         * 0.2.2-rc.3 给官方 `user` 条目加了
         *   children: { 'conversation.chat.user.before': { kind: 'chain', scope: 'session' } }
         * 运行时据此给条目**注入 `renderSlotChain`**，而官方 `UserStyleBubble` 现在无条件调用它：
         *   renderSlotChain('conversation.chat.user.before', { source, kind }, { fallback: null })
         * 我们的遮蔽条目没声明 children → prop 是 undefined → 渲染即抛
         * `renderSlotChain is not a function` → abdicate → 按钮消失。
         *
         * 双保险：
         *  1. register() 里把官方条目的 `children` 一起复制过去（正常路径，装饰链完整）；
         *  2. 这里兜一层错误边界：万一还有别的 prop 缺失，降级用 `renderSlotChain: () => null`
         *     渲染官方组件——气泡与按钮都保住，真实错误上报到宿主（/message-edit-api/client-error）。
         */
        const renderOriginal = () => {
          if (Original === undefined) return null
          /**
           * 渲染官方组件用的 props 兜底（2026-12-13，DSH 0.3.0-rc.1 真机事故）。
           *
           * 0.2.2-rc.3 时代官方 `user` 条目用 `children` 声明子槽，运行时只给声明了
           * `children` 的条目注入 `renderSlotChain`；我们现在把官方 children 复制过去会撞
           * "子槽已声明"校验（日志 `register-children: ... is already declared`），于是
           * 降级成不带 children 注册 → **两个注入 prop 都没有**。
           *
           * 0.3.0 的官方 `UserMessageNodeView` 改成无条件调用 `renderSlot(...)`（名字变了，
           * 从 renderSlotChain → renderSlot），于是渲染即抛
           *   TypeError: renderSlot is not a function
           * → slot core 把条目记进 abdicated（你看到的 `slot entry crashed in
           * 'conversation.chat.node'`）→ 退回无按钮的原始渲染，撤回/编辑整块消失。
           *
           * 所以这里不依赖 children 复制是否成功：**两个名字都兜**，缺失时给返回 null 的降级实现。
           * 用 `typeof !== 'function'` 判断而不是 `??=`，因为 props 里可能显式是 undefined。
           */
          const slotFallbacks = {}
          if (typeof props.renderSlot !== 'function') slotFallbacks.renderSlot = () => null
          if (typeof props.renderSlotChain !== 'function') slotFallbacks.renderSlotChain = () => null
          return React.createElement(OriginalBoundary, {
            fallback: React.createElement(Original, { ...props, ...slotFallbacks }),
            onError: (error) => report('original-render', error),
          }, React.createElement(Original, { ...props, ...slotFallbacks }))
        }

        /**
         * 量出当前气泡的实测盒子（相对 .me-root 的 top/left + 宽高 + 到右缘的距离）。
         *
         * 为什么要实测：官方气泡是 shrink-to-fit 的（`.userStack` 限宽、气泡按内容收缩），
         * 只有量出来才能"原地无缝"。
         *
         * 怎么认气泡（2026-10-19 重写）：**按消息文本找**——在 `.me-root` 子树里扫所有**有填充色**
         * 的元素（`--dsw-specific-bubble`；附件行/引用摘要都是透明的），取「textContent 里含本条消息
         * 开头」的那个里**面积最小**的：文字 span 没有底色会被跳过，祖先块面积更大不会被选中，
         * 剩下的就是气泡本体。兜底才是"面积最大的有底色块"。
         *
         * ⚠️ 不要再按 DOM 层级猜（"root → 第一个子元素 → 再第一个子元素 → 第一个有底色的孩子"）：
         * 官方一旦在中间加一层包装（或附件行 / 操作行先出现）就会量到**别的块**。真机出现过
         * 一条 17 字的消息量出约 103px，编辑框被压到最小宽、文本区只剩 5 字宽（2026-10-19 反馈）。
         *
         * @param messageText - 本条消息的纯文本（只用来认气泡，不参与渲染）。
         */
        const measureBubbleBox = React.useCallback((messageText) => {
          const root = rootRef.current
          if (root === null) return null
          const rootRect = root.getBoundingClientRect()
          const probe = typeof messageText === 'string' ? messageText.replace(/\s+/g, ' ').trim().slice(0, 12) : ''
          const candidates = []
          for (const el of root.querySelectorAll('*')) {
            if (el.closest('.me-editor') !== null || el.closest('.me-actions') !== null) continue
            candidates.push({
              rect: el.getBoundingClientRect(),
              background: window.getComputedStyle(el).backgroundColor,
              text: el.textContent,
            })
          }
          const rect = pickBubbleRect(candidates, probe)
          if (rect === null) return null
          return {
            top: Math.round(rect.top - rootRect.top),
            left: Math.round(rect.left - rootRect.left),
            // 到 root 右缘的距离：右缘锚定时用它，盒子多宽都不会越过气泡右缘。
            right: Math.round(rootRect.right - rect.right),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          }
        }, [])

        const beginEdit = React.useCallback(() => {
          setEditBox(measureBubbleBox(originalText))
          setDraft(originalText)
          setClosing(false)
          setEditing(true)
        }, [measureBubbleBox, originalText])

        /**
         * 退出编辑：先把 `closing` 置上，让编辑器播完反向动画（白底+蓝环 → 气泡蓝）
         * 再真正卸载。150ms 是不丢帧的下限（动画本身也是 150ms）。
         */
        const closeTimer = React.useRef(null)
        React.useEffect(() => () => {
          if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
        }, [])
        const closeEditor = React.useCallback(() => {
          if (closeTimer.current !== null) return
          setClosing(true)
          closeTimer.current = window.setTimeout(() => {
            closeTimer.current = null
            setClosing(false)
            setEditing(false)
          }, CLOSE_MS)
        }, [])

        /**
         * 气泡方向：默认贴在消息下面；但**最后一条消息的下面就是输入框**
         * （不透明、层级比对话流高），一律朝下会被它盖住半截。
         *
         * 关键坑（真机踩到）：对话流的滚动容器**一直延伸到窗口底边**（输入框是浮在
         * 它上面的），所以"下方空间"不能拿滚动容器底边算，否则永远算成够用。
         * 真正的边界是**输入框的顶边**；输入框没有稳定的非哈希类名，这里改成
         * "页面里最靠下的输入控件就是消息输入框"，拿它的 top 当边界。
         */
        React.useLayoutEffect(() => {
          if (!confirming) { setConfirmBox(null); return undefined }
          const root = rootRef.current
          const panel = confirmRef.current
          if (root === null || panel === null) return

          // 对话区顶部：最近的滚动容器（避免气泡顶到窗口标题栏）
          let scroller = root.parentElement
          while (scroller !== null) {
            const style = window.getComputedStyle(scroller)
            if (/(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight + 1) break
            scroller = scroller.parentElement
          }
          const viewport = scroller === null ? null : scroller.getBoundingClientRect()

          // 对话区底部：最靠下的输入控件（= 消息输入框）的顶边
          let limitBottom = viewport === null ? window.innerHeight : viewport.bottom
          let lowest = -Infinity
          for (const field of document.querySelectorAll('input, textarea, [contenteditable="true"]')) {
            const rect = field.getBoundingClientRect()
            if (rect.width < 80 || rect.height === 0 || rect.bottom <= lowest) continue
            lowest = rect.bottom
            limitBottom = rect.top - 10
          }

          const limitTop = Math.max(0, viewport === null ? 0 : viewport.top)

          // 量一次、定一次位；滚动/改窗口大小时重算（气泡是临时的，不跟随内容变化）
          const place = () => {
            const anchor = root.getBoundingClientRect()
            const height = panel.offsetHeight
            const spaceBelow = limitBottom - anchor.bottom - 6
            const spaceAbove = anchor.top - limitTop - 6
            const fitsBelow = height <= spaceBelow
            const fitsAbove = height <= spaceAbove
            // 下方放得下就放下方（贴着操作行）；否则翻到上方；两边都不够就取空间大的一侧
            const useAbove = !fitsBelow && (fitsAbove || spaceAbove > spaceBelow)
            const room = Math.max(0, useAbove ? spaceAbove : spaceBelow)
            setConfirmBox({
              right: Math.max(8, Math.round(window.innerWidth - anchor.right)),
              ...(useAbove
                ? { bottom: Math.max(8, Math.round(window.innerHeight - anchor.top + 6)) }
                : { top: Math.round(anchor.bottom + 6) }),
              // 空间不够时**在气泡内部滚动**，而不是让外层容器把内容切掉
              maxHeight: Math.round(Math.min(320, Math.max(120, room)))
            })
          }
          place()

          const onReflow = () => place()
          window.addEventListener('resize', onReflow)
          if (scroller !== null) scroller.addEventListener('scroll', onReflow, { passive: true })
          return () => {
            window.removeEventListener('resize', onReflow)
            if (scroller !== null) scroller.removeEventListener('scroll', onReflow)
          }
        }, [confirming])

        // 确认气泡的关闭语义：点外面 / Esc 关；开着时 Enter 直接确认（与官方弹层一致）。
        // 用捕获阶段拦 Enter/Esc：语义固定，也不会让官方组件在同一按键上另有动作。
        React.useEffect(() => {
          if (!confirming) return undefined
          const onDown = (event) => {
            const panel = confirmRef.current
            const target = event.target
            if (panel !== null && target instanceof Node && panel.contains(target)) return
            setConfirming(false)
          }
          const onKey = (event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setConfirming(false)
            } else if (event.key === 'Enter' && event.isComposing !== true) {
              event.preventDefault()
              event.stopPropagation()
              setConfirming(false)
              void run('retract')
            }
          }
          document.addEventListener('mousedown', onDown, true)
          document.addEventListener('keydown', onKey, true)
          return () => {
            document.removeEventListener('mousedown', onDown, true)
            document.removeEventListener('keydown', onKey, true)
          }
        }, [confirming, run])

        // 兜底：没有官方组件就不要渲染任何东西（模块加载顺序异常时，官方渲染器还在）。
        if (Original === undefined) return null

        // 遮蔽占位节点：只让官方把它渲染成「上下文」注入行，不加任何按钮/编辑态。
        if (isRecallMask) {
          return React.createElement('div', {
            ref: rootRef,
            'data-me-mask': '1',
            style: { display: 'contents' },
          }, renderOriginal())
        }

        if (editing) {
          // **无缝**：官方消息本体照常渲染（所以上面的图片/附件/引用摘要一个都不丢），
          // 编辑框用实测盒子**原位覆盖**在文字气泡上（白底 + 蓝描线），
          // 因此位置、宽度、最小高度都与原气泡完全一致，不会跳。
          // 按键行为照抄 QueueDock 的 QueueEditor：Enter 保存、Shift+Enter 换行、Esc 取消。
          // 宽度规则（2026-10-14 真机反馈定稿）：**右缘锚定气泡右缘**，宽度 = max(气泡宽, 最小宽)，
          // 多出来的宽度**全部向左长**。
          //   · 官方 .bubble 是内容自适应、没有 min-width（`.bubble{...max-width:100%;padding:10px 16px}`），
          //     两字符的消息就是个小气泡，直接铺满会窄得不好打字 ⇒ 给个最小宽度；
          //   · 但盒子**不能向右长**：早先是「左缘锚定 + minWidth」，短消息的盒子被撑到 180px，
          //     右缘越出内容列扎进应用滚动条区域，而 ✓/✕ 贴着盒子右缘（right:0），✕ 正好压在滚动条上
          //     （真机截图实测：编辑 "ok" 时盒子 172 CSS px、✕ 中心与滚动条虚线重叠）；
          //   · 右缘锚定后，多出的宽度长在左边（右侧本来就是空白），✓/✕ 回到官方操作行那一列；
          //   · 多出的宽度全部长在左边；文本区**铺满盒子**（早先把它用左内边距压掉，短消息会被挤成
          //     每行 5 个字，2026-10-19 真机反馈）。
          const boxWidth = editBox === null ? EDIT_MIN_WIDTH : editorBoxWidth(editBox.width)
          const boxStyle = editBox === null
            ? { position: 'absolute', right: 0, bottom: 0, minWidth: `${EDIT_MIN_WIDTH}px` }
            : {
                position: 'absolute',
                top: `${editBox.top}px`,
                right: `${editBox.right}px`,
                width: `${boxWidth}px`,
                minHeight: `${editBox.height}px`,
              }
          return React.createElement('div', { className: 'me-root', ref: rootRef, 'data-editing': '1' },
            renderOriginal(),
            React.createElement('div', {
              className: 'me-editor',
              style: boxStyle,
              ...(closing ? { 'data-closing': '1' } : {}),
            },
              React.createElement('textarea', {
                ref: inputRef,
                className: 'me-editor-input',
                value: draft,
                autoFocus: true,
                rows: 1,
                'aria-label': COPY.editing,
                placeholder: COPY.editing,
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => {
                  if (closing) return
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    closeEditor()
                    return
                  }
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  if (draft.trim() === '') { toast(COPY.empty, 'error'); return }
                  void run('edit', draft)
                },
              }),
              React.createElement('div', { className: 'me-editor-actions' },
                React.createElement('button', {
                  type: 'button', className: 'me-icon', disabled: busy || closing || draft.trim() === '',
                  'aria-label': COPY.save, title: COPY.save,
                  onClick: () => {
                    if (draft.trim() === '') { toast(COPY.empty, 'error'); return }
                    void run('edit', draft)
                  },
                }, React.createElement(IconCheck, {})),
                React.createElement('button', {
                  type: 'button', className: 'me-icon', disabled: busy || closing,
                  'aria-label': COPY.cancel, title: COPY.cancel,
                  onClick: closeEditor,
                }, React.createElement(IconClose, {})),
              ),
            ),
          )
        }

        return React.createElement('div', {
          className: 'me-root',
          ref: rootRef,
          ...(confirming ? { 'data-confirming': '1' } : {}),
        },
          renderOriginal(),
          // 排进原生操作行：给原生行加 padding-right 腾出位置，这两个图标钮补在复制键右侧。
          React.createElement('div', { className: 'me-actions' },
            React.createElement('button', {
              type: 'button', className: 'me-icon', disabled: busy,
              'aria-label': COPY.edit, title: COPY.edit,
              onClick: beginEdit,
            }, React.createElement(IconEdit, {})),
            React.createElement('button', {
              type: 'button', className: 'me-icon', disabled: busy,
              'aria-label': COPY.retract, title: COPY.retract,
              ...(confirming ? { 'data-active': '1' } : {}),
              onClick: () => { setConfirming(true) },
            }, React.createElement(IconRetract, {})),
          ),
          // 确认气泡：**消息行内**的小弹层（不是全屏遮罩），贴在操作行下面、右对齐。
          confirming
            ? React.createElement('div', {
                className: 'me-confirm',
                ref: confirmRef,
                role: 'dialog',
                'aria-label': COPY.confirmTitle,
                'data-ready': confirmBox === null ? '0' : '1',
                ...(confirmBox === null ? {} : {
                  style: {
                    right: `${confirmBox.right}px`,
                    ...(confirmBox.bottom !== undefined
                      ? { bottom: `${confirmBox.bottom}px` }
                      : { top: `${confirmBox.top}px` }),
                    maxHeight: `${confirmBox.maxHeight}px`
                  }
                }),
              },
                React.createElement('div', { className: 'me-confirm-title' }, COPY.confirmTitle),
                React.createElement('p', { className: 'me-confirm-text' }, COPY.confirmBody(turnOf(node) ?? 0)),
                React.createElement('div', { className: 'me-confirm-actions' },
                  React.createElement('button', {
                    type: 'button', className: 'me-btn me-btn-ghost',
                    onClick: () => { setConfirming(false) },
                  }, COPY.confirmCancel),
                  React.createElement('button', {
                    type: 'button', className: 'me-btn me-btn-primary', autoFocus: true,
                    onClick: () => { setConfirming(false); void run('retract') },
                  }, COPY.confirmOk),
                ),
              )
            : null,
        )
      }
    }

    // ------------------------------------------------------------------ 插件

    function apply(ctx) {
      ensureCss()

      // 条目渲染抛错会被 slot core 让位（abdicate）：把它记下来。
      // 不接这条钩子，故障在界面上只表现为"某个插件的按钮不见了"，日志里什么都没有。
      const onEntryError = ctx.slots.onEntryError
      if (typeof onEntryError === 'function') {
        ctx.effect(() => onEntryError.call(ctx.slots, (slotName, entry, error) => {
          if (slotName !== SLOT) return
          const key = entry !== null && entry !== undefined && entry.options !== undefined
            ? String(entry.options.key)
            : '?'
          report('entry-error:' + key, error)
        }))
      }

      /** kind → 我们自己注册的组件，用于从 slot 的 entries 里排除自己。 */
      const ownComponents = new Map()
      /**
       * 注册前抓一份官方条目快照（component + locale + inject）。
       * 优先读原始 entries 并按 priority === 0 过滤；拿不到时退回 entriesOfSlot
       * （后者在"上一次热更遗留的 -1 遮蔽条仍在账本里"时会返回那条遮蔽条，所以只能是兜底）。
       */
      const captured = new Map()
      try {
        const entries = ctx.slots.entries
        if (typeof entries === 'function') {
          for (const entry of entries.call(ctx.slots, SLOT)) {
            if (entry === null || entry === undefined || entry.options === undefined) continue
            if (typeof entry.options.key !== 'string') continue
            if ((entry.options.priority ?? 0) !== 0) continue
            captured.set(entry.options.key, entry)
          }
        }
      } catch (error) {
        report('capture', error)
      }
      if (captured.size === 0) {
        const entriesOfSlot = ctx.slots.entriesOfSlot
        if (typeof entriesOfSlot === 'function') {
          try {
            for (const entry of entriesOfSlot.call(ctx.slots, SLOT)) {
              if (entry !== null && entry !== undefined && entry.options !== undefined && typeof entry.options.key === 'string') {
                captured.set(entry.options.key, entry)
              }
            }
          } catch (error) {
            report('capture', error)
          }
        }
      }

      /**
       * 找官方那条 entry。
       *
       * 两个坑：
       *  1. 不能用 entriesOfSlot —— 它给的是"每个 cell 的胜者"，注册之后就是我们的遮蔽件；
       *     要读原始 entries 视图。
       *  2. 不能只靠 component 身份排除自己 —— 客户端热更后，上一次注册的 -1 遮蔽条可能
       *     还留在账本里，会被误认成"官方条目"，于是 locale / inject 一个字都复制不到。
       *     所以**优先按 priority === 0 定位官方条目**（官方一律用默认优先级 0）。
       */
      function resolveEntry(kind) {
        const collected = []
        const entries = ctx.slots.entries
        if (typeof entries === 'function') {
          try {
            for (const entry of entries.call(ctx.slots, SLOT)) {
              if (entry === null || entry === undefined || entry.options === undefined || entry.options.key !== kind) continue
              collected.push(entry)
            }
          } catch (error) {
            report('entries', error)
          }
        }
        const official = collected.find((entry) => (entry.options.priority ?? 0) === 0)
        if (official !== undefined) return official
        const capturedEntry = captured.get(kind)
        if (capturedEntry !== undefined) return capturedEntry
        const mine = ownComponents.get(kind)
        return collected.find((entry) => entry.component !== mine)
      }

      function resolveOriginal(kind) {
        const entry = resolveEntry(kind)
        return entry === undefined ? undefined : entry.component
      }

      function register(kind, component) {
        const official = resolveEntry(kind)
        ownComponents.set(kind, component)
        // ⚠️ slot core 把 locale / inject / children 存在 **entry 本身**上，
        // 不在 `entry.options` 里（只有 key / id / order / label / priority 进 options）。
        // 复制官方的 locale → kit.t 才有值；复制 inject → 官方 inject 的 props（如 useHostInfo）才有值。
        // 不复制就会让官方组件抛 `t is not a function` / `useHostInfo is not a function`，
        // 条目被 slot 让位（abdicated），按钮也就不出现。
        const options = {
          name: SLOT,
          key: kind,
          // 用远低于官方的优先级：既是遮蔽（slot core：同 key 不同 priority 共存、
          // priority 最小者渲染），也能压过客户端热更遗留的旧 -1 遮蔽条。
          priority: -999,
          ...(official === undefined || official.locale === undefined ? {} : { locale: official.locale }),
          ...(official === undefined || official.inject === undefined ? {} : { inject: official.inject }),
          // 0.2.2-rc.3+：官方 user 条目用 `children` 声明子槽 conversation.chat.user.before，
          // 运行时**只给声明了 children 的条目**注入 renderSlotChain。不复制这一项，官方组件
          // 渲染就会抛错（详见 renderOriginal 的注释）。
          ...(official === undefined || official.children === undefined ? {} : { children: official.children }),
        }
        try {
          return ctx.slots.register(options, component)
        } catch (error) {
          // 复制 children 可能撞上运行时的"子槽已声明"校验；退一步不带 children 注册，
          // 由 OriginalBoundary 的降级渲染兜住（按钮在、装饰链由 fallback 跳过）。
          if (options.children === undefined) throw error
          report('register-children', error)
          const withoutChildren = { ...options }
          delete withoutChildren.children
          return ctx.slots.register(withoutChildren, component)
        }
      }

      /**
       * 遮蔽条**必须等官方条目进账本之后再注册**。
       *
       * 2026-10-11 重启后实测：apply 时 `ctx.slots.entries` 还是空的（captured=0 /
       * officialUser=none，因为我们的客户端半边先于 ui-chat 半边执行）。这时注册出来的
       * 遮蔽条没有复制官方 locale → 官方组件渲染时抛 `t is not a function` →
       * slot core 让位(abdicate) → 界面正常但**按钮不出现**，看起来像"插件没启动成功"。
       *
       * 根治法：拿不到官方条目就**绝不注册**；等官方事件 `slots/changed(key)`
       * （"Slot declaration or entry registration set changed"）通知账本变了再解析注册。
       * 事件是官方给的、确定性的，不依赖启动顺序，也不靠超时轮询。
       * 兜底：inject 首次回调里先试一次；万一事件早于条目可见，再补几次有限延后重试
       * （200ms/500ms/1s/2s/4s，共 ~7.7s 后放弃——此时界面仍由官方渲染，功能不残）。
       */
      let registration = null
      /** 注册时所用官方条目的指纹：只有它变了才值得重注册。 */
      let registeredSignature = null
      const signatureOf = (entry) => entry === undefined
        ? null
        : `${String(entry.locale)}|${typeof entry.inject}|${entry.component === undefined ? 'none' : 'some'}`
      const disposeRegistration = () => {
        if (registration === null) return
        const dispose = registration
        registration = null
        registeredSignature = null
        try {
          dispose()
        } catch (error) {
          report('dispose', error)
        }
      }
      const tryRegisterUser = () => {
        if (registration !== null) return true
        const official = resolveEntry('user')
        if (official === undefined) return false
        try {
          registration = register('user', makeUserShadow(resolveOriginal))
        } catch (error) {
          // ⚠️ 2026-10-11 真事故：这里的异常**绝不能抛回调用方**——它跑在客户端 boot /
          // 事件分发路径上，一次 "keyed slot … already has an entry for key user at
          // priority -999" 会连带让同一批次的官方 entry 激活失败（当时崩的是
          // ui-goal / ui-workflow-run / ui-user-questions，桌面端直接起不来）。
          registration = null
          report('register', error)
          return false
        }
        registeredSignature = signatureOf(official)
        const missing = []
        if (official.locale === undefined) missing.push('locale')
        if (official.inject === undefined) missing.push('inject')
        if (official.children === undefined) missing.push('children')
        report('ready-late', new Error(
          'v=18 registered user shadow;' +
          ` officialLocale=${String(official.locale)} officialInject=${typeof official.inject}` +
          ` officialChildren=${official.children === undefined ? 'undefined' : 'some'}` +
          (missing.length === 0 ? '' : ` MISSING=${missing.join(',')}`),
        ))
        return true
      }
      /**
       * 官方账本变了 → 只在**官方条目本身**换了（locale / inject / component 变了）时才重注册，
       * 而且必须挪到下一拍执行。
       *
       * 两个坑都在这里：
       *  1. **自触发**：我们自己 register 也会发 slots/changed；不加"指纹没变就返回"，
       *     就会在自己触发的这一轮里反复注销重建；
       *  2. **同轮重注册**：同一轮事件里 dispose 之后立刻 register，slot core 仍认为
       *     同 key 同优先级已存在（dispose 要等这一轮结束才生效）→ 抛 already has an entry。
       *
       * 2026-12-13 补（0.3.0 真机）：客户端半边可能先于 ui-chat 执行，那时官方条目**还没进账本**，
       * 旧实现在 `official === undefined` 时直接 return —— 官方条目后来进账本时**永远不会重注册**，
       * 遮蔽条就一直带着空 locale / 空 inject（日志 captured=0 officialUser=none
       * officialInject=undefined），官方组件需要的 props 全缺，按钮出不来。
       * 现在：官方没出现时排有限次重试，出现后按指纹重注册一次。
       */
      let pendingRetries = 0
      const refreshRegistration = () => {
        const official = resolveEntry('user')
        if (official === undefined) {
          if (pendingRetries >= 20) return
          pendingRetries += 1
          window.setTimeout(() => {
            try { refreshRegistration() } catch (error) { report('late-register', error) }
          }, 50)
          return
        }
        if (registration !== null && signatureOf(official) === registeredSignature) return
        disposeRegistration()
        window.setTimeout(() => {
          try {
            tryRegisterUser()
          } catch (error) {
            report('late-register', error)
          }
        }, 0)
      }
      ctx.effect(() => ctx.on('slots/changed', (key) => {
        if (key !== SLOT) return
        try {
          refreshRegistration()
        } catch (error) {
          report('slots-changed', error)
        }
      }))

      ctx.slots.inject(SLOT, () => {
        try {
          tryRegisterUser()
        } catch (error) {
          report('inject-register', error)
        }
        // 首次兜底：抢在事件之前跑完 apply 时，官方条目可能还差一拍。
        let attempt = 0
        const delays = [200, 500, 1000, 2000, 4000]
        let timer = null
        const schedule = () => {
          if (registration !== null || attempt >= delays.length) return
          timer = window.setTimeout(() => {
            timer = null
            let ok = false
            try {
              ok = tryRegisterUser()
            } catch (error) {
              report('retry-register', error)
            }
            if (ok) return
            attempt += 1
            schedule()
          }, delays[attempt])
        }
        schedule()
        return () => {
          if (timer !== null) window.clearTimeout(timer)
          disposeRegistration()
        }
      })

      const probe = []
      try {
        for (const entry of ctx.slots.entries.call(ctx.slots, SLOT)) {
          if (entry !== null && entry !== undefined && entry.options !== undefined && entry.options.key === 'user') {
            probe.push(`${entry.options.priority ?? 0}/loc:${String(entry.locale)}/inj:${typeof entry.inject}`)
          }
        }
      } catch (error) {
        probe.push('probe-error:' + error.message)
      }
      const official = resolveEntry('user')
      report('ready', new Error(
        `v=17 entries=${typeof ctx.slots.entries} captured=${captured.size} officialUser=${official === undefined ? 'none' : 'ok'}` +
        ` officialLocale=${official === undefined ? '?' : String(official.locale)}` +
        ` userEntries=[${probe.join(' | ')}]`,
      ))
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
