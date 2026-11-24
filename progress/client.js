window.__ModuleLoader__.load({
  id: 'dsh-progress',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const react = require('react')
    const h = react.createElement

    const VERSION = '0.1.0'
    const TOOL_KEY = 'report_progress'

    // 卡片视觉对齐官方：底色用 layer-1、描边 0.5px 的 border-l1、圆角走 radius-lg，
    // 字号/颜色全部用主题 token，皮肤（dsh-skins 覆盖 --dsw-skin-*）也能跟着变。
    const CSS = [
      '.dsh-progress-card{position:relative;overflow:hidden;margin:2px 0;padding:10px 12px 11px 15px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1);box-sizing:border-box;max-width:100%;font-family:var(--dsw-skin-font,var(--dsw-font-family));color:var(--dsw-alias-label-primary)}',
      // 左侧 2px 状态色条：扫读时不用看圆点就知道完成 / 进行中 / 阻塞。
      '.dsh-progress-card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--dsw-alias-state-success-primary)}',
      '.dsh-progress-card[data-status="running"]::before{background:var(--dsw-alias-brand-primary)}',
      '.dsh-progress-card[data-status="blocked"]::before{background:var(--dsw-alias-state-warn-primary)}',
      '.dsh-progress-head{display:flex;align-items:center;gap:8px;min-height:20px}',
      '.dsh-progress-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary)}',
      '.dsh-progress-card[data-status="running"] .dsh-progress-dot{background:var(--dsw-alias-brand-primary);box-shadow:0 0 0 0 var(--dsw-alias-brand-primary);animation:dsh-progress-pulse 1.6s ease-out infinite}',
      '.dsh-progress-card[data-status="blocked"] .dsh-progress-dot{background:var(--dsw-alias-state-warn-primary)}',
      '@keyframes dsh-progress-pulse{0%{box-shadow:0 0 0 0 rgba(127,127,127,.35)}70%{box-shadow:0 0 0 6px rgba(127,127,127,0)}100%{box-shadow:0 0 0 0 rgba(127,127,127,0)}}',
      '.dsh-progress-title{font-size:14px;font-weight:600;line-height:20px;min-width:0;overflow-wrap:anywhere}',
      '.dsh-progress-chip{flex:none;padding:0 6px;border-radius:999px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}',
      '.dsh-progress-card[data-status="blocked"] .dsh-progress-chip{color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-progress-time{margin-left:auto;flex:none;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.dsh-progress-items{margin:6px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}',
      '.dsh-progress-item{position:relative;padding-left:14px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dsh-progress-item::before{content:"";position:absolute;left:2px;top:8px;width:4px;height:4px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}',
      '.dsh-progress-next{margin-top:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dsh-progress-next b{font-weight:600;color:var(--dsw-alias-label-secondary)}',
      '.dsh-progress-bar{margin-top:8px;height:3px;border-radius:999px;background:var(--dsw-alias-border-l1);overflow:hidden}',
      '.dsh-progress-bar>i{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width .3s ease}',
      '.dsh-progress-skeleton{display:flex;align-items:center;gap:8px;padding:6px 2px;font-size:13px;color:var(--dsw-alias-label-tertiary)}'
    ].join('\n')

    // 插件自己注入的 <style> 必须带 data-plugin：否则装配下一个包时会被它认领，
    // 那个包热更时会把我们的样式一起删掉（记忆 tools/dsh-plugin-development §四）。
    function ensureStyle() {
      if (typeof document === 'undefined') return
      const existing = document.querySelector('style[data-plugin-css="dsh-progress"]')
      if (existing !== null) {
        if (existing.getAttribute('data-plugin') !== 'dsh-progress') {
          existing.setAttribute('data-plugin', 'dsh-progress')
        }
        return
      }
      const tag = document.createElement('style')
      tag.setAttribute('data-plugin-css', 'dsh-progress')
      tag.setAttribute('data-plugin', 'dsh-progress')
      tag.textContent = CSS
      document.head.appendChild(tag)
    }
    ensureStyle()

    function pad2(n) {
      return (n < 10 ? '0' : '') + n
    }

    function clockOf(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
      try {
        const d = new Date(ms)
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes())
      } catch (_) {
        return ''
      }
    }

    function parseArgs(raw) {
      if (typeof raw !== 'string' || raw === '') return null
      try {
        const value = JSON.parse(raw)
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
        return value
      } catch (_) {
        return null
      }
    }

    function textOf(value) {
      return typeof value === 'string' ? value : ''
    }

    function listOf(value, limit) {
      if (!Array.isArray(value)) return []
      const out = []
      for (let i = 0; i < value.length && out.length < limit; i++) {
        const line = textOf(value[i]).trim()
        if (line !== '') out.push(line)
      }
      return out
    }

    function statusOf(value) {
      if (value === 'running' || value === 'blocked') return value
      return 'done'
    }

    function percentOf(value) {
      const n = typeof value === 'number' ? value : NaN
      if (!Number.isFinite(n) || n < 0 || n > 100) return null
      return Math.round(n)
    }

    function Skeleton() {
      return h('div', { className: 'dsh-progress-skeleton', 'data-progress-view': 'pending' },
        h('span', { className: 'dsh-progress-dot' }),
        h('span', null, '上报进度…'))
    }

    /**
     * 一张进度卡。数据全部来自这次 tool/call 的参数：
     *   start 阶段读 block.argsRaw；result 阶段读 block.call.argsRaw（call 出窗时退回骨架）。
     * 因此历史回放不依赖任何额外存储。
     */
    function ProgressRow(props) {
      try {
        const phase = props && props.phase
        const block = props && props.block
        let raw = ''
        if (phase === 'start') {
          raw = textOf(block && block.argsRaw)
        } else if (phase === 'result') {
          raw = block && block.call ? textOf(block.call.argsRaw) : ''
        }
        const args = parseArgs(raw)
        if (args === null) return Skeleton()

        const title = textOf(args.title).trim() || '进度更新'
        const status = statusOf(args.status)
        const items = listOf(args.items, 8)
        const next = textOf(args.next).trim()
        const percent = percentOf(args.percent)
        const time = clockOf(block && block.time)

        const head = [
          h('span', { key: 'dot', className: 'dsh-progress-dot' }),
          h('span', { key: 'title', className: 'dsh-progress-title' }, title)
        ]
        if (status !== 'done') {
          head.push(h('span', { key: 'chip', className: 'dsh-progress-chip' },
            status === 'running' ? '进行中' : '阻塞'))
        }
        if (time !== '') head.push(h('span', { key: 'time', className: 'dsh-progress-time' }, time))

        const children = [h('div', { key: 'head', className: 'dsh-progress-head' }, head)]
        if (items.length > 0) {
          children.push(h('ul', { key: 'items', className: 'dsh-progress-items' },
            items.map((line, i) => h('li', { key: 'i' + i, className: 'dsh-progress-item' }, line))))
        }
        if (next !== '') {
          children.push(h('div', { key: 'next', className: 'dsh-progress-next' },
            h('b', null, '接下来：'), next))
        }
        if (percent !== null) {
          children.push(h('div', {
            key: 'bar',
            className: 'dsh-progress-bar',
            title: '整体完成度 ' + percent + '%'
          }, h('i', { style: { width: percent + '%' } })))
        }

        return h('div', {
          className: 'dsh-progress-card',
          'data-progress-view': 'card',
          'data-status': status
        }, children)
      } catch (err) {
        report('render', err)
        return Skeleton()
      }
    }

    function report(where, err) {
      try {
        // 客户端插件绝不能把异常抛进 boot / 事件分发路径：只记录，不外抛。
        console.error('[dsh-progress] ' + where + ':', err)
      } catch (_) { /* 记录失败就算了 */ }
    }

    const inject = ['slots']

    function apply(ctx) {
      try {
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: TOOL_KEY
        }, ProgressRow))
        if (typeof window !== 'undefined') {
          window.__dshProgress = { version: VERSION, registered: true, at: Date.now() }
        }
      } catch (err) {
        report('register', err)
      }
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  }
})
