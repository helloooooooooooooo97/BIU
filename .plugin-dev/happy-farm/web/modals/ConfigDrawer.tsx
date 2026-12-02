/** 农场配置抽屉：空间标签映射、农夫岗位绑定、安全熔断阀门与农具棚插件配置。 */
import { useState } from 'react'
import {
  FARMER_ROLE_META,
  type FarmAgentSummary,
  type FarmCollectionOption,
  type FarmConfig,
  type FarmerRole,
  type FarmPluginSummary,
  type FarmTagOption,
} from '../../shared/types.ts'
import { bootstrapFarmTags, saveFarmConfigApi } from '../api.ts'

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

export function ConfigDrawer({
  config,
  tags,
  agents,
  plugins,
  collections,
  onClose,
  onSaved,
}: {
  config: FarmConfig
  tags: FarmTagOption[]
  agents: FarmAgentSummary[]
  plugins: FarmPluginSummary[]
  collections: FarmCollectionOption[]
  onClose: () => void
  onSaved: (msg: string) => void
}) {
  const [draft, setDraft] = useState<FarmConfig>(() => JSON.parse(JSON.stringify(config)) as FarmConfig)
  const [saving, setSaving] = useState(false)
  const [bootstrapping, setBootstrapping] = useState(false)
  const [error, setError] = useState('')

  function patchFarmer(role: FarmerRole, patch: Partial<FarmConfig['farmers'][FarmerRole]>) {
    setDraft((prev) => ({
      ...prev,
      farmers: {
        ...prev.farmers,
        [role]: { ...prev.farmers[role], ...patch },
      },
    }))
  }

  function toggleToolPlugin(id: string) {
    setDraft((prev) => {
      const has = prev.toolPlugins.includes(id)
      return {
        ...prev,
        toolPlugins: has ? prev.toolPlugins.filter((item) => item !== id) : [...prev.toolPlugins, id],
      }
    })
  }

  async function handleSave() {
    setSaving(true)
    setError('')
    try {
      await saveFarmConfigApi(draft)
      onSaved('农场配置已保存到当前空间')
      onClose()
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err))
    } finally {
      setSaving(false)
    }
  }

  async function handleBootstrap() {
    setBootstrapping(true)
    setError('')
    try {
      const res = await bootstrapFarmTags()
      setDraft(res.state.config)
      onSaved(`已校验空间共享标签（新建 ${res.created.length}，补齐 ${res.updated.length}）`)
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err))
    } finally {
      setBootstrapping(false)
    }
  }

  return (
    <div className="hf-modal-backdrop is-drawer" onClick={onClose}>
      <div className="hf-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="hf-modal-head">
          <div className="hf-modal-title">⚙️ 农场编排配置（当前空间共享）</div>
          <button type="button" className="hf-icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="hf-drawer-body">
          <section className="hf-cfg-section">
            <h4>0. 绑定农田目标（项目 / 本地目录 / 默认集合）</h4>
            <p className="hf-hint">
              把这块农场绑定到任意代码项目或目录：性能水井命令会在该目录下执行，所有农夫 Agent 巡检与除虫也会自动聚焦该项目。
            </p>
            <div className="hf-grid-2">
              <label className="hf-field">
                <span>项目名称（显示在农场木牌上）</span>
                <input
                  value={draft.project.name}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, project: { ...p.project, name: e.target.value } }))
                  }
                  placeholder="例如：BIU 主仓库 / 支付服务"
                />
              </label>
              <label className="hf-field">
                <span>新种记录默认写入集合</span>
                <select
                  value={draft.project.defaultCollection}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      project: { ...p.project, defaultCollection: e.target.value },
                    }))
                  }
                >
                  {collections.map((c) => (
                    <option key={c.path} value={c.path}>
                      {c.label} ({c.path})
                    </option>
                  ))}
                  {!collections.some((c) => c.path === draft.project.defaultCollection) ? (
                    <option value={draft.project.defaultCollection}>{draft.project.defaultCollection}</option>
                  ) : null}
                </select>
              </label>
              <label className="hf-field hf-span-2">
                <span>项目绝对路径 / 工作目录（留空则默认当前 BIU 工作区根目录）</span>
                <input
                  value={draft.project.cwd}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, project: { ...p.project, cwd: e.target.value } }))
                  }
                  placeholder="例如：/Users/apple1/Desktop/my-project"
                />
              </label>
            </div>
          </section>

          <section className="hf-cfg-section">
            <div className="hf-cfg-head">
              <h4>1. 空间超标签映射（/tags）</h4>
              <button
                type="button"
                className="hf-btn is-sm"
                disabled={bootstrapping}
                onClick={handleBootstrap}
              >
                {bootstrapping ? '校验中…' : '补齐默认空间标签'}
              </button>
            </div>
            <p className="hf-hint">
              农场只读工作区原生的 /tags 收集结果。你可以绑定任意自定义标签，也可以直接在「标签」目录增改属性字段。
            </p>
            <div className="hf-grid-3">
              <label className="hf-field">
                <span>🐛 虫子标签</span>
                <select
                  value={draft.tags.bugTagId}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, tags: { ...p.tags, bugTagId: e.target.value } }))
                  }
                >
                  {tags.map((t) => (
                    <option key={t.id} value={t.id}>
                      #{t.title} ({t.stampCount})
                    </option>
                  ))}
                  {!tags.some((t) => t.id === draft.tags.bugTagId) ? (
                    <option value={draft.tags.bugTagId}>#{draft.tags.bugTagId}</option>
                  ) : null}
                </select>
              </label>

              <label className="hf-field">
                <span>🌱 作物标签</span>
                <select
                  value={draft.tags.issueTagId}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, tags: { ...p.tags, issueTagId: e.target.value } }))
                  }
                >
                  {tags.map((t) => (
                    <option key={t.id} value={t.id}>
                      #{t.title} ({t.stampCount})
                    </option>
                  ))}
                  {!tags.some((t) => t.id === draft.tags.issueTagId) ? (
                    <option value={draft.tags.issueTagId}>#{draft.tags.issueTagId}</option>
                  ) : null}
                </select>
              </label>

              <label className="hf-field">
                <span>💧 水井标签</span>
                <select
                  value={draft.tags.perfTagId}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, tags: { ...p.tags, perfTagId: e.target.value } }))
                  }
                >
                  {tags.map((t) => (
                    <option key={t.id} value={t.id}>
                      #{t.title} ({t.stampCount})
                    </option>
                  ))}
                  {!tags.some((t) => t.id === draft.tags.perfTagId) ? (
                    <option value={draft.tags.perfTagId}>#{draft.tags.perfTagId}</option>
                  ) : null}
                </select>
              </label>
            </div>
          </section>

          <section className="hf-cfg-section">
            <h4>2. 农夫岗位分配（直接绑定 /agents，不污染代理标签）</h4>
            <div className="hf-farmer-cfg-list">
              {ROLES.map((role) => {
                const meta = FARMER_ROLE_META[role]
                const binding = draft.farmers[role]
                return (
                  <div key={role} className="hf-farmer-cfg-card">
                    <div className="hf-farmer-cfg-top">
                      <div>
                        <strong>
                          {meta.emoji} {meta.label}
                        </strong>
                        <div className="hf-hint">{meta.blurb}</div>
                      </div>
                      <label className="hf-toggle">
                        <input
                          type="checkbox"
                          checked={binding.enabled}
                          onChange={(e) => patchFarmer(role, { enabled: e.target.checked })}
                        />
                        <span>启用</span>
                      </label>
                    </div>
                    <label className="hf-field">
                      <span>指派 Agent</span>
                      <select
                        value={binding.agentId}
                        onChange={(e) => patchFarmer(role, { agentId: e.target.value })}
                      >
                        <option value="">（未绑定）</option>
                        {agents.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.emoji ? `${a.emoji} ` : ''}
                            {a.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="hf-field">
                      <span>任务指令模板</span>
                      <textarea
                        rows={3}
                        value={binding.prompt}
                        onChange={(e) => patchFarmer(role, { prompt: e.target.value })}
                      />
                    </label>
                  </div>
                )
              })}
            </div>
          </section>

          <section className="hf-cfg-section">
            <h4>3. 自循环安全阀（防空转与熔断）</h4>
            <div className="hf-grid-2">
              <label className="hf-field">
                <span>最大重试次数（达到即熔断）</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={draft.safety.maxRetries}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      safety: { ...p.safety, maxRetries: Number(e.target.value) || 3 },
                    }))
                  }
                />
              </label>
              <label className="hf-field">
                <span>单条记录冷却时间（秒）</span>
                <input
                  type="number"
                  min={5}
                  max={86400}
                  value={draft.safety.recordCooldownSec}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      safety: { ...p.safety, recordCooldownSec: Number(e.target.value) || 300 },
                    }))
                  }
                />
              </label>
              <label className="hf-field">
                <span>自动并发上限</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={draft.safety.maxConcurrent}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      safety: { ...p.safety, maxConcurrent: Number(e.target.value) || 2 },
                    }))
                  }
                />
              </label>
              <label className="hf-field">
                <span>巡检周期建议（分钟）</span>
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={draft.safety.scoutIntervalMin}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      safety: { ...p.safety, scoutIntervalMin: Number(e.target.value) || 30 },
                    }))
                  }
                />
              </label>
            </div>
          </section>

          <section className="hf-cfg-section">
            <h4>4. 农具棚联动插件（仅快捷呼出，不给插件贴标签）</h4>
            <div className="hf-chip-pool">
              {plugins.length === 0 ? (
                <span className="hf-muted">工作区暂无其它插件</span>
              ) : (
                plugins.map((p) => {
                  const picked = draft.toolPlugins.includes(p.id)
                  return (
                    <button
                      type="button"
                      key={p.id}
                      className={`hf-chip${picked ? ' is-picked' : ''}`}
                      onClick={() => toggleToolPlugin(p.id)}
                    >
                      <span>{p.running ? '🟢' : '⚪'}</span>
                      <span>{p.name}</span>
                    </button>
                  )
                })
              )}
            </div>
          </section>

          {error ? <div className="hf-error">{error}</div> : null}
        </div>

        <div className="hf-modal-foot">
          <button type="button" className="hf-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="hf-btn is-primary" disabled={saving} onClick={handleSave}>
            {saving ? '保存中…' : '保存配置'}
          </button>
        </div>
      </div>
    </div>
  )
}
