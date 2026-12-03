/** 《文明：代码》规则与编排配置抽屉：项目绑定、自动化模式、5 单位岗位绑定与熔断阈值。 */
import { useState } from 'react'
import {
  CIV_ROLES,
  CIV_UNIT_ROLE_META,
  type AutomationMode,
  type CivAgentSummary,
  type CivConfig,
  type CivUnitRole,
} from '../../shared/types.ts'
import { bootstrapCivTags, revealCollectionInWorkbench, saveCivConfig } from '../api.ts'

const MODE_OPTIONS: Array<{ value: AutomationMode; label: string; desc: string }> = [
  { value: 'manual', label: '手动回合', desc: '仅点击「下一回合」或卡片 CTA 时触发调度' },
  { value: 'semi-auto', label: '半自动推荐', desc: '实时计算最优回合队列并自动回写门禁与阻塞态' },
  { value: 'auto', label: '全自动巡航', desc: '允许系统按并发阀门自动派发就绪任务与验收' },
]

export function ConfigDrawer({
  config,
  agents,
  collections,
  onClose,
  onSaved,
}: {
  config: CivConfig
  agents: CivAgentSummary[]
  collections: string[]
  onClose: () => void
  onSaved: (message: string, nextConfig?: CivConfig) => void
}) {
  const [draft, setDraft] = useState<CivConfig>(() => JSON.parse(JSON.stringify(config)) as CivConfig)
  const [expandedRole, setExpandedRole] = useState<CivUnitRole | null>(null)
  const [saving, setSaving] = useState(false)
  const [bootstrapping, setBootstrapping] = useState(false)
  const [error, setError] = useState('')

  const collectionOptions = Array.from(new Set(['/pages', ...collections, draft.project.defaultCollection].filter(Boolean)))

  function patchUnit(role: CivUnitRole, patch: Partial<CivConfig['units'][CivUnitRole]>) {
    setDraft((prev) => ({
      ...prev,
      units: {
        ...prev.units,
        [role]: { ...prev.units[role], ...patch },
      },
    }))
  }

  async function handleSave() {
    setSaving(true)
    setError('')
    try {
      const res = await saveCivConfig(draft)
      onSaved('文明规则与编排配置已保存', res.config)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleBootstrap() {
    setBootstrapping(true)
    setError('')
    try {
      const res = await bootstrapCivTags()
      if (res.state?.config) {
        setDraft(res.state.config)
      }
      const createdCount = res.created?.length ?? 0
      const updatedCount = res.updated?.length ?? 0
      onSaved(`5 张原生超标签校验完成（新建 ${createdCount}，补齐 ${updatedCount}）`, res.state?.config)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBootstrapping(false)
    }
  }

  return (
    <div className="civ-modal-backdrop is-drawer" onClick={onClose}>
      <div className="civ-drawer" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="civ-modal-head">
          <div>
            <div className="civ-modal-title">⚙️ 文明法典 · 编排与规则</div>
            <div className="civ-modal-subtitle">当前 BIU 空间共享配置，实时同步到所有成员沙盘</div>
          </div>
          <button type="button" className="civ-icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="civ-drawer-body">
          <section className="civ-cfg-section">
            <div className="civ-cfg-head">
              <h4>1. 帝国疆域（项目绑定）</h4>
            </div>
            <div className="civ-form-grid">
              <label className="civ-field">
                <span>项目名称</span>
                <input
                  value={draft.project.name}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, project: { ...p.project, name: e.target.value } }))
                  }
                  placeholder="例如：BIU 主仓库"
                />
              </label>
              <label className="civ-field">
                <span>默认 Page 集合</span>
                <select
                  value={draft.project.defaultCollection}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      project: { ...p.project, defaultCollection: e.target.value },
                    }))
                  }
                >
                  {collectionOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="civ-field civ-span-2">
                <span>工作目录 cwd（门禁命令与 Agent 聚焦目录，留空则默认当前工作区）</span>
                <input
                  value={draft.project.cwd}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, project: { ...p.project, cwd: e.target.value } }))
                  }
                  placeholder="/Users/apple1/Desktop/my-project"
                />
              </label>
            </div>
          </section>

          <section className="civ-cfg-section">
            <div className="civ-cfg-head">
              <h4>2. 政体模式（自动化程度）</h4>
            </div>
            <div className="civ-mode-grid">
              {MODE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`civ-mode-card ${draft.mode === opt.value ? 'is-active' : ''}`}
                  onClick={() => setDraft((p) => ({ ...p, mode: opt.value }))}
                >
                  <div className="civ-mode-title">{opt.label}</div>
                  <div className="civ-mode-desc">{opt.desc}</div>
                </button>
              ))}
            </div>
          </section>

          <section className="civ-cfg-section">
            <div className="civ-cfg-head">
              <h4>3. 文明单位编制（5 类 Agent 岗位）</h4>
            </div>
            <p className="civ-cfg-hint">未绑定具体 Agent 时，派单将自动在当前空间创建专属内部单位 Agent。</p>
            <div className="civ-unit-list">
              {CIV_ROLES.map((role) => {
                const meta = CIV_UNIT_ROLE_META[role]
                const binding = draft.units[role]
                const expanded = expandedRole === role
                return (
                  <div key={role} className="civ-unit-row">
                    <div className="civ-unit-row-top">
                      <div className="civ-unit-identity">
                        <span className="civ-unit-dot" style={{ background: meta.accent }} />
                        <span className="civ-unit-name">
                          {meta.emoji} {meta.label}
                        </span>
                        <span className="civ-unit-short">{meta.shortLabel}</span>
                      </div>
                      <label className="civ-toggle">
                        <input
                          type="checkbox"
                          checked={binding.enabled}
                          onChange={(e) => patchUnit(role, { enabled: e.target.checked })}
                        />
                        <span>启用</span>
                      </label>
                    </div>
                    <div className="civ-unit-blurb">{meta.blurb}</div>
                    <div className="civ-unit-controls">
                      <select
                        value={binding.agentId}
                        onChange={(e) => patchUnit(role, { agentId: e.target.value })}
                      >
                        <option value="">✨ 自动创建 / 复用内部单位 Agent</option>
                        {agents.map((ag) => (
                          <option key={ag.id} value={ag.id}>
                            {ag.title} {ag.busy ? '(执行中)' : ''}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="civ-btn civ-btn-ghost civ-btn-xs"
                        onClick={() => setExpandedRole(expanded ? null : role)}
                      >
                        {expanded ? '收起指令' : '编辑指令'}
                      </button>
                    </div>
                    {expanded ? (
                      <textarea
                        className="civ-unit-prompt"
                        rows={4}
                        value={binding.prompt}
                        onChange={(e) => patchUnit(role, { prompt: e.target.value })}
                      />
                    ) : null}
                  </div>
                )
              })}
            </div>
          </section>

          <section className="civ-cfg-section">
            <div className="civ-cfg-head">
              <h4>4. 安全熔断阀门</h4>
            </div>
            <div className="civ-form-grid civ-grid-3">
              <label className="civ-field">
                <span>最大并发单位</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={draft.safety.maxConcurrent}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      safety: {
                        ...p.safety,
                        maxConcurrent: Math.max(1, Math.min(8, Number(e.target.value) || 1)),
                      },
                    }))
                  }
                />
              </label>
              <label className="civ-field">
                <span>失败熔断重试上限</span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={draft.safety.maxRetries}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      safety: {
                        ...p.safety,
                        maxRetries: Math.max(1, Math.min(10, Number(e.target.value) || 3)),
                      },
                    }))
                  }
                />
              </label>
              <label className="civ-field">
                <span>同节点冷却(秒)</span>
                <input
                  type="number"
                  min={15}
                  max={3600}
                  value={draft.safety.recordCooldownSec}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      safety: {
                        ...p.safety,
                        recordCooldownSec: Math.max(15, Number(e.target.value) || 180),
                      },
                    }))
                  }
                />
              </label>
            </div>
          </section>

          <section className="civ-cfg-section">
            <div className="civ-cfg-head">
              <h4>5. 空间原生超标签（/tags）</h4>
              <div className="civ-inline-actions">
                <button
                  type="button"
                  className="civ-btn civ-btn-ghost civ-btn-xs"
                  onClick={() => revealCollectionInWorkbench('/tags')}
                >
                  打开 /tags
                </button>
                <button
                  type="button"
                  className="civ-btn civ-btn-ghost civ-btn-xs"
                  onClick={handleBootstrap}
                  disabled={bootstrapping}
                >
                  {bootstrapping ? '校验中…' : '一键校验 5 张超标签'}
                </button>
              </div>
            </div>
            <div className="civ-tag-pills-row">
              <span>#模块 ({draft.tags.domainTagId})</span>
              <span>#里程碑 ({draft.tags.milestoneTagId})</span>
              <span>#需求 ({draft.tags.workTagId})</span>
              <span>#缺陷 ({draft.tags.incidentTagId})</span>
              <span>#门禁 ({draft.tags.gateTagId})</span>
            </div>
          </section>

          {error ? <div className="civ-error-banner">{error}</div> : null}
        </div>

        <div className="civ-modal-foot">
          <button type="button" className="civ-btn civ-btn-ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" className="civ-btn civ-btn-gold" onClick={handleSave} disabled={saving}>
            {saving ? '保存中…' : '保存文明规则'}
          </button>
        </div>
      </div>
    </div>
  )
}
