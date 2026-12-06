/** 新建 / 编辑池塘弹窗：选模板、配双水源、调浮标上限、绑钓手 Agent 与挂机节奏。 */
import { useState } from 'react'
import {
  createPondFromTemplate,
  POND_TEMPLATES,
  SOURCE_KIND_META,
  type AgentOption,
  type PondConfig,
  type PondSourceConfig,
  type PondTemplateKey,
  type SourceKind,
} from '../../shared/types.ts'

export type PondModalProps = {
  initialPond: PondConfig | null
  allPonds: PondConfig[]
  agents: AgentOption[]
  saving: boolean
  onClose: () => void
  onSave: (pond: Partial<PondConfig> & { templateKey?: PondTemplateKey }) => Promise<void>
  onDelete?: (pondId: string) => Promise<void>
}

export function PondModal({
  initialPond,
  allPonds,
  agents,
  saving,
  onClose,
  onSave,
  onDelete,
}: PondModalProps) {
  const isEdit = Boolean(initialPond)
  const [templateKey, setTemplateKey] = useState<PondTemplateKey>(initialPond?.templateKey ?? 'requirement')
  const [name, setName] = useState(initialPond?.name ?? '新需求池塘')
  const [goal, setGoal] = useState(initialPond?.waterMemory.goal ?? POND_TEMPLATES.requirement.defaultGoal)
  const [maxPendingHooks, setMaxPendingHooks] = useState(initialPond?.maxPendingHooks ?? 5)
  const [downstreamPondId, setDownstreamPondId] = useState(initialPond?.downstreamPondId ?? '')
  const [anglerName, setAnglerName] = useState(initialPond?.angler.name ?? '需求钓手')
  const [anglerAgentId, setAnglerAgentId] = useState(initialPond?.angler.agentId ?? '')
  const [anglerPersona, setAnglerPersona] = useState(initialPond?.angler.persona ?? POND_TEMPLATES.requirement.defaultPersona)
  const [autoMode, setAutoMode] = useState<'manual' | 'interval'>(initialPond?.angler.autoMode ?? 'manual')
  const [intervalMinutes, setIntervalMinutes] = useState(initialPond?.angler.intervalMinutes ?? 60)
  const [rodDepth, setRodDepth] = useState<'shallow' | 'standard' | 'deep'>(initialPond?.angler.rodDepth ?? 'standard')
  const [sources, setSources] = useState<PondSourceConfig[]>(
    initialPond?.sources ?? [
      {
        id: `src-${Date.now().toString(36)}`,
        kind: 'web_search',
        name: '外部痛点检索',
        target: '',
        enabled: true,
        weight: 1,
      },
    ],
  )

  const handleSelectTemplate = (key: PondTemplateKey) => {
    setTemplateKey(key)
    if (!isEdit) {
      const tpl = POND_TEMPLATES[key]
      setName(tpl.label)
      setGoal(tpl.defaultGoal)
      setAnglerName(`${tpl.label.slice(0, 2)}钓手`)
      setAnglerPersona(tpl.defaultPersona)
    }
  }

  const addSourceRow = (kind: SourceKind) => {
    setSources((prev) => [
      ...prev,
      {
        id: `src-${Date.now().toString(36)}-${prev.length + 1}`,
        kind,
        name: SOURCE_KIND_META[kind].label,
        target: '',
        enabled: true,
        weight: 1,
      },
    ])
  }

  const updateSource = (idx: number, patch: Partial<PondSourceConfig>) => {
    setSources((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)))
  }

  const removeSource = (idx: number) => {
    setSources((prev) => prev.filter((_, i) => i !== idx))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const base = initialPond ?? createPondFromTemplate(`pond-${Date.now().toString(36)}`, name, templateKey)
    await onSave({
      ...base,
      id: initialPond?.id,
      name: name.trim() || POND_TEMPLATES[templateKey].label,
      templateKey,
      accentColor: POND_TEMPLATES[templateKey].accentColor,
      maxPendingHooks,
      downstreamPondId: downstreamPondId || null,
      sources: sources.filter((s) => s.name.trim() || s.target.trim()),
      waterMemory: {
        ...base.waterMemory,
        goal: goal.trim() || POND_TEMPLATES[templateKey].defaultGoal,
      },
      angler: {
        ...base.angler,
        name: anglerName.trim() || `${name.trim().slice(0, 2)}钓手`,
        agentId: anglerAgentId,
        persona: anglerPersona.trim() || POND_TEMPLATES[templateKey].defaultPersona,
        autoMode,
        intervalMinutes,
        rodDepth,
      },
    })
  }

  const otherPonds = allPonds.filter((p) => p.id !== initialPond?.id)

  return (
    <div className="ap-modal-backdrop" onClick={onClose}>
      <form className="ap-modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void handleSubmit(e)}>
        <div className="ap-modal-head">
          <h3>{isEdit ? `⚙️ 编辑池塘：${initialPond?.name}` : '🏞️ 新建灵池'}</h3>
          <button type="button" className="ap-icon-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="ap-modal-body">
          {!isEdit && (
            <div className="ap-field">
              <label>池塘模板（决定默认鱼种与结构化鱼卡字段）</label>
              <div className="ap-tpl-grid">
                {(Object.keys(POND_TEMPLATES) as PondTemplateKey[]).map((key) => {
                  const tpl = POND_TEMPLATES[key]
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`ap-tpl-btn${templateKey === key ? ' is-active' : ''}`}
                      onClick={() => handleSelectTemplate(key)}
                    >
                      <strong>
                        {tpl.emoji} {tpl.label}
                      </strong>
                      <span>{tpl.description}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="ap-row-2">
            <div className="ap-field">
              <label>池塘名称</label>
              <input value={name} onChange={(e) => setName(e.target.value)} required placeholder="例如：核心需求池塘" />
            </div>
            <div className="ap-field">
              <label>浮标上限（满额自动停竿防垃圾）</label>
              <input
                type="number"
                min={1}
                max={30}
                value={maxPendingHooks}
                onChange={(e) => setMaxPendingHooks(Math.max(1, Math.min(30, Number(e.target.value) || 5)))}
              />
            </div>
          </div>

          <div className="ap-field">
            <label>打窝目标（这片池塘要捞什么价值的鱼？）</label>
            <textarea rows={2} value={goal} onChange={(e) => setGoal(e.target.value)} />
          </div>

          <div className="ap-field">
            <div className="ap-field-head">
              <label>双水源配置（外部真实信息 + 灵感种子 + 上游池塘）</label>
              <div className="ap-btn-row">
                <button type="button" className="ap-mini-btn" onClick={() => addSourceRow('web_search')}>
                  + 🌐 外部检索
                </button>
                <button type="button" className="ap-mini-btn" onClick={() => addSourceRow('user_seed')}>
                  + 🌱 灵感种子
                </button>
                <button type="button" className="ap-mini-btn" onClick={() => addSourceRow('github_repo')}>
                  + 🐙 GitHub
                </button>
              </div>
            </div>
            <div className="ap-source-list">
              {sources.map((src, idx) => (
                <div key={src.id} className="ap-source-edit-row">
                  <select
                    value={src.kind}
                    onChange={(e) => updateSource(idx, { kind: e.target.value as SourceKind })}
                    style={{ width: 118 }}
                  >
                    {(Object.keys(SOURCE_KIND_META) as SourceKind[]).map((k) => (
                      <option key={k} value={k}>
                        {SOURCE_KIND_META[k].icon} {SOURCE_KIND_META[k].label}
                      </option>
                    ))}
                  </select>
                  <input
                    value={src.name}
                    onChange={(e) => updateSource(idx, { name: e.target.value })}
                    placeholder="数据源名称"
                    style={{ width: 120 }}
                  />
                  <input
                    value={src.target}
                    onChange={(e) => updateSource(idx, { target: e.target.value })}
                    placeholder={SOURCE_KIND_META[src.kind].placeholder}
                    style={{ flex: 1 }}
                  />
                  <button type="button" className="ap-icon-btn" onClick={() => removeSource(idx)} title="移除数据源">
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="ap-row-2">
            <div className="ap-field">
              <label>驻场钓手名</label>
              <input value={anglerName} onChange={(e) => setAnglerName(e.target.value)} />
            </div>
            <div className="ap-field">
              <label>绑定 BIU Agent（留空则抛竿时自动孵化）</label>
              <select value={anglerAgentId} onChange={(e) => setAnglerAgentId(e.target.value)}>
                <option value="">✨ 自动孵化 / 复用专属钓手</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.emoji || '🤖'} {a.title} ({a.id})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="ap-row-3">
            <div className="ap-field">
              <label>挂机模式</label>
              <select value={autoMode} onChange={(e) => setAutoMode(e.target.value as 'manual' | 'interval')}>
                <option value="manual">手动抛竿</option>
                <option value="interval">定时自动挂机</option>
              </select>
            </div>
            <div className="ap-field">
              <label>巡钓间隔（分钟）</label>
              <input
                type="number"
                min={5}
                max={1440}
                disabled={autoMode !== 'interval'}
                value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(Number(e.target.value) || 60)}
              />
            </div>
            <div className="ap-field">
              <label>默认下游池塘</label>
              <select value={downstreamPondId} onChange={(e) => setDownstreamPondId(e.target.value)}>
                <option value="">（无默认下游）</option>
                {otherPonds.map((p) => (
                  <option key={p.id} value={p.id}>
                    {POND_TEMPLATES[p.templateKey].emoji} {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="ap-row-2">
            <div className="ap-field">
              <label>探测深度（鱼竿档位）</label>
              <select value={rodDepth} onChange={(e) => setRodDepth(e.target.value as 'shallow' | 'standard' | 'deep')}>
                <option value="shallow">浅捞（快速扫线索）</option>
                <option value="standard">标准（均衡证据）</option>
                <option value="deep">深潜（深度检索与验证）</option>
              </select>
            </div>
            <div className="ap-field">
              <label>钓手视角（Persona）</label>
              <input value={anglerPersona} onChange={(e) => setAnglerPersona(e.target.value)} />
            </div>
          </div>
        </div>

        <div className="ap-modal-foot">
          {isEdit && onDelete && allPonds.length > 1 && initialPond ? (
            <button
              type="button"
              className="ap-btn is-danger"
              disabled={saving}
              onClick={() => void onDelete(initialPond.id)}
            >
              删除池塘
            </button>
          ) : (
            <span />
          )}
          <div className="ap-btn-row">
            <button type="button" className="ap-btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="ap-btn is-primary" disabled={saving}>
              {saving ? '保存中…' : isEdit ? '保存设置' : '创建池塘'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
