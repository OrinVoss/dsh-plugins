'use strict'

// dsh-memory 一次性迁移：把「只对 DSH 这个 Agent 成立」的全局条目搬进 agents/dsh/ 专属分区。
//
//   node migrate-agent-scope.cjs --dry-run   # 只打印计划，不写盘
//   node migrate-agent-scope.cjs             # 执行迁移（一次 git 提交）
//
// 做的事：
//   ① MOVES 清单里的条目：文件搬到 agents/dsh/<target>，frontmatter scope 改 agent，
//      从全局 INDEX.md 摘出、登记进 agents/dsh/MEMORY.md（分组/标题/摘要原样保留）；
//   ② BRIEF_FIXES 清单：补齐/修短 brief（lint 的存量欠账，与搬家同一笔提交）；
//   ③ 重同步 AGENTS.md 托管区块（带 agentId=dsh，注入块出现「Agent 专属记忆」节）；
//   ④ 记忆库 git 提交一次（只本地、不推送）。
//
// 安全：条目 name 不变（[[双链]] 不受影响）；任何一步失败立即停下报错，
// 已搬的条目留在新位置——lintmemory.cjs 能查出半成品状态，重跑本脚本可续。

const fs = require('node:fs')
const path = require('node:path')
const store = require('./lib/store')

const DRY_RUN = process.argv.includes('--dry-run')
const AGENT = 'dsh'

const home = path.resolve(process.env.DSH_MEMORY_HOME || path.join(store.resolveDshHome(), 'memory'))

// 搬进 agents/dsh/ 的全局条目：name 含 dsh 的 27 条 + DSH 沙箱 git 1 条。
// 判定口径：只对「DSH 这个 Agent 的架构/配置/运维」成立，别的 Agent 用不上。
const MOVES = [
  'tools/dsh-desktop-app.md',
  'tools/dsh-memory-plugin.md',
  'tools/dsh-session-log-usage.md',
  'tools/dsh-plugin-development.md',
  'machine/dsh-sandbox-write-boundary.md',
  'tools/dsh-plugins-repo.md',
  'tools/dsh-local-plugin-peer-preflight.md',
  'tools/dsh-agent-presets-and-authoring.md',
  'tools/dsh-plugin-sidebar-tab-and-side-channel.md',
  'tools/dsh-subagent-model-roster.md',
  'tools/dsh-plugin-shadow-slot-and-session-edit.md',
  'tools/dsh-client-ui-native-fit.md',
  'tools/dsh-session-log-format-hard-rules.md',
  'machine/dsh-sandbox-blocks-chromium-webbridge-verify.md',
  'tools/dsh-context-injection-throttles.md',
  'tools/dsh-reasoning-effort-adapter-gate.md',
  'tools/dsh-subagent-vs-teammate-control.md',
  'tools/dsh-cross-instance-handoff-bridge.md',
  'tools/dsh-persona-subtract-not-add.md',
  'tools/dsh-per-instance-storages.md',
  'tools/dsh-persona-template-variables.md',
  'tools/dsh-preset-block-memory-injection.md',
  'tools/dsh-session-and-agent-control-api.md',
  'tools/dsh-tool-surface-needs-restart.md',
  'tools/dsh-instructions-reload-and-pre-step-injection.md',
  'tools/dsh-progress-plugin.md',
  'tools/dsh-installer-inspect-and-version-diff.md',
  'machine/git-https-push-in-dsh-sandbox.md'
]

// brief 欠账修复（lint 2026-12-06 抓到）：12 条全局缺 brief + 3 条超 26 字符。
const BRIEF_FIXES = {
  'tools/net2net-widening-dead-channels.md': '新通道全零=死通道',
  'web/frontend-new-field-first-frame-null-guard.md': '防首帧 null 崩页',
  'workflows/batch-string-edit-must-assert-unique-anchor.md': '锚点必须断言唯一',
  'workflows/benchmark-needs-exclusive-resources.md': '测量须独占资源',
  'workflows/duplicate-cli-flag-last-wins.md': '重复参数后者生效',
  'workflows/eval-needs-live-dashboard.md': '评测配实时看板',
  'workflows/feature-flag-ab-masks-bugs.md': '开关 A/B 掩盖 bug',
  'workflows/long-job-output-must-go-to-a-file.md': '长任务输出落盘',
  'workflows/long-task-log-silence-is-not-a-hang.md': '日志静默≠卡死',
  'workflows/selfplay-plateau-diagnosis.md': '分涨≠棋力涨',
  'workflows/torch-compile-slow-dynamic-batch.md': '动态批 compile 反慢',
  'workflows/verify-metric-before-acting.md': '先验收指标再调参',
  'projects/编程作品-2a8d095b8c1270e9/supervision/orchestrator-heartbeat-vs-trusted-clock.md': 'wall 心跳；trusted 冻结误判',
  'tools/codex-desktop-proxy.md': 'Codex respect_system_proxy',
  'tools/pyinstaller-onnxruntime-cpu-exe.md': 'ORT 剔 CUDA EP'
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

function locate(target) {
  // target 相对记忆根；返回 { abs, scopeRoot }（projects/ 下的条目 scopeRoot 是项目目录）
  const abs = path.join(home, ...target.split('/'))
  const parts = target.split('/')
  const scopeRoot = parts[0] === 'projects' ? path.join(home, parts[0], parts[1]) : home
  const relToRoot = parts[0] === 'projects' ? parts.slice(2).join('/') : target
  return { abs, scopeRoot, relToRoot }
}

function main() {
  console.log(`\n迁移${DRY_RUN ? '（dry-run，不写盘）' : ''}：${MOVES.length} 条 → agents/${AGENT}/，brief 修复 ${Object.keys(BRIEF_FIXES).length} 条\n`)

  const globalIndexFile = path.join(home, store.INDEX_FILE)
  let globalIndex = fs.readFileSync(globalIndexFile, 'utf8')
  const agentDir = path.join(home, store.AGENTS_DIR, AGENT)
  const agentIndexFile = path.join(agentDir, store.AGENT_INDEX_FILE)
  let agentIndex = fs.existsSync(agentIndexFile)
    ? fs.readFileSync(agentIndexFile, 'utf8')
    : store.defaultIndexHeader('agent')

  // ① 搬家
  const globalEntries = new Map(store.indexEntries(globalIndex).map((e) => [e.target, e]))
  let moved = 0
  for (const target of MOVES) {
    const src = path.join(home, ...target.split('/'))
    if (!fs.existsSync(src)) {
      // 续跑容忍：源不在但目标在 = 上次已经搬完
      if (fs.existsSync(path.join(agentDir, ...target.split('/')))) {
        console.log(`  跳过（已搬过）  ${target}`)
        continue
      }
      throw new Error(`源文件不存在：${target}`)
    }
    const reg = globalEntries.get(target)
    if (!reg) throw new Error(`全局索引里没有登记：${target}`)
    const { meta, body } = store.parseEntry(fs.readFileSync(src, 'utf8'))
    meta.scope = 'agent'
    const dest = path.join(agentDir, ...target.split('/'))
    console.log(`  搬家  ${target}  →  agents/${AGENT}/${target}（分组「${reg.section}」）`)
    if (!DRY_RUN) {
      writeTextAtomic(dest, store.serializeEntry(meta, body))
      agentIndex = store.upsertIndexEntry(
        agentIndex,
        reg.section,
        { title: reg.title, target, summary: reg.summary },
        { forceSection: true }
      )
      const res = store.removeIndexEntry(globalIndex, target)
      globalIndex = res.text
      fs.unlinkSync(src)
      // 清掉因此变空的子目录（不动板块根）
      let dir = path.dirname(src)
      while (dir !== home && dir.startsWith(home + path.sep)) {
        let empty = false
        try { empty = fs.readdirSync(dir).length === 0 } catch (_) { break }
        if (!empty) break
        try { fs.rmdirSync(dir) } catch (_) { break }
        dir = path.dirname(dir)
      }
      moved++
    }
  }

  // ② brief 修复
  let fixed = 0
  for (const [target, brief] of Object.entries(BRIEF_FIXES)) {
    const { abs, scopeRoot, relToRoot } = locate(target)
    if (!fs.existsSync(abs)) throw new Error(`brief 修复目标不存在：${target}`)
    const { meta, body } = store.parseEntry(fs.readFileSync(abs, 'utf8'))
    if (meta.brief === brief) {
      console.log(`  跳过（brief 已是目标值）  ${target}`)
      continue
    }
    console.log(`  brief  ${target}  →  「${brief}」`)
    if (!DRY_RUN) {
      meta.brief = brief
      writeTextAtomic(abs, store.serializeEntry(meta, body))
      // brief 不进索引行（索引行摘要是 description），索引不用动
      void scopeRoot; void relToRoot
      fixed++
    }
  }

  if (DRY_RUN) {
    console.log(`\ndry-run 结束：将搬 ${MOVES.length} 条、修 brief ${Object.keys(BRIEF_FIXES).length} 条。加 --dry-run 去掉即执行。\n`)
    return
  }

  writeTextAtomic(globalIndexFile, globalIndex)
  writeTextAtomic(agentIndexFile, agentIndex)

  // ③ 重同步 AGENTS.md（带 agentId，注入块含「Agent 专属记忆（dsh）」节）
  // ⚠️ 预算必须与插件配置一致：createStore 默认 maxBlockBytes=20000，而本 profile 是 32768；
  // 用默认值同步会把索引截断（reindex.cjs 在 2026-10-15 踩过同一个坑）。
  let maxBlockBytes = 32768
  const patchFile = path.join(__dirname, 'cordis.patch.yml')
  if (fs.existsSync(patchFile)) {
    const m = /maxBlockBytes:\s*(\d+)/.exec(fs.readFileSync(patchFile, 'utf8'))
    if (m) maxBlockBytes = Number(m[1])
  }
  const st = store.createStore({ home, agentId: AGENT, maxBlockBytes })
  const sync = st.syncAgents(null)
  console.log(`\nAGENTS.md 区块已同步（${sync.changed ? '有改动' : '无变化'}，${sync.bytes} 字节）`)

  // ④ 提交
  const commit = st.commitLibrary(`迁移：${moved} 条 DSH 专属记忆搬进 agents/${AGENT}/ 分区，修复 ${fixed} 条 brief`)
  console.log(`git 提交：${commit.committed ? '完成' : `跳过（${commit.reason}）`}`)
  console.log('\n迁移完成。请跑 node lintmemory.cjs 复核。\n')
}

main()
