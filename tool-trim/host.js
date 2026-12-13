'use strict'

// 按 Agent 预设裁剪宿主层工具。
//
// 背景（2026-12-13 实测）：DSH 0.3.0 的 tools.restrict() 要求「有作用域的 ctx（agent.ctx）」，
// 而 Agent 预设的 PresetTree 与 agent 作用域是**并列**关系 —— 预设里挂 restrict/guard 永远
// 进不了 agent 的工具作用域（连续三次真机验证：attach OK 但工具仍在）。
// 宿主层插件是 agent 作用域的祖先，所以这一层能挂上。
//
// 只处理 config.presets 里列出的预设（默认 ['basic']），其它预设一个都不碰。

const DEFAULT_PRESETS = ['basic']
const DEFAULT_DENY = [
  'memory_write', 'memory_search', 'memory_read', 'memory_forget', 'memory_edit',
  'skill',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'create_worktree', 'load_workspace_dependencies',
  'dsh_peer_pair_start', 'dsh_peer_pair_claim', 'dsh_peer_send', 'dsh_peer_inbox', 'dsh_peer_status',
  'report_progress',
  'blender_inspect', 'blender_op', 'blender_py', 'blender_run', 'blender_see', 'blender_session'
]

module.exports = {
  name: 'dsh-tool-trim',
  inject: ['tools', 'agents', 'agentPresets'],

  apply(ctx, config) {
    const cfg = config && typeof config === 'object' ? config : {}
    const presets = new Set(
      (Array.isArray(cfg.presets) ? cfg.presets : DEFAULT_PRESETS).filter((id) => typeof id === 'string' && id)
    )
    const deny = (Array.isArray(cfg.deny) ? cfg.deny : DEFAULT_DENY).filter((name) => typeof name === 'string' && name)
    const masks = new Map()

    const owns = (agent) => {
      try {
        if (!agent || !agent.ctx) return false
        const id = ctx.agentPresets.composedPreset(agent.ctx)
        return typeof id === 'string' && presets.has(id)
      } catch (_) { return false }
    }

    const attach = (agent) => {
      if (!agent || !agent.ctx || !agent.ctx.tools || typeof agent.ctx.tools.restrict !== 'function') return
      if (masks.has(agent) || deny.length === 0 || !owns(agent)) return
      try { masks.set(agent, agent.ctx.tools.restrict({ deny: [...deny] })) } catch (_) { /* 作用域失效：跳过 */ }
    }

    const detach = (agent) => {
      const dispose = masks.get(agent)
      masks.delete(agent)
      try { if (typeof dispose === 'function') dispose() } catch (_) {}
    }

    for (const agent of ctx.agents.list()) attach(agent)
    ctx.on('agent/created', ({ agent }) => attach(agent), { global: true })
    ctx.on('agent/disposed', ({ agent }) => detach(agent), { global: true })
    ctx.effect(() => () => { for (const agent of [...masks.keys()]) detach(agent) }, 'dsh-tool-trim:masks')
  }
}