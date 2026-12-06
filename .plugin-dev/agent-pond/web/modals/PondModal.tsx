/** 自建 / 编辑池塘弹窗：置顶目标项目与聚焦主题锚点、水域主题色、双水源、浮标上限与钓手设置。 */
import { useState } from 'react'
import {
  createPondFromTemplate,
  POND_TEMPLATES,
  SOURCE_KIND_META,
  type AgentOption,
  type PondConfig,
  type PondMapPos,
  type PondSourceConfig,
  type PondTemplateKey,
  type SourceKind,
} from '../../shared/types.ts'

const WATER_THEMES = [
  { label: '青黛', color: '#38bdf8' },
  { label: '翡翠', color: '#34d399' },
  { label: '紫霞', color: '#a78bfa' },
  { label: '鎏金', color: '#f59e0b' },
  { label: '绯樱', color: '#f472b6' },
]

export type PondModalProps = {
  initialPond: PondConfig | null
  presetMapPos?: PondMapPos | null
  allPonds: PondConfig[]
  agents: AgentOption[]
  saving: boolean
  onClose: () => void
  onSave: (pond: Partial<PondConfig> & { templateKey?: PondTemplateKey }) => Promise<void>
  onDelete?: (pondId: string) => Promise<void>
}

export function PondModal({
  initialPond,
  presetMapPos,
  allPonds,
  agents,
  saving,
  onClose,
  onSave,
  onDelete,
}: PondModalProps) {
  const isEdit = Boolean(initialPond)
  const [templateKey, setTemplateKey] = useState<PondTemplateKey>(initialPond?.templateKey ?? 'requirement')
  const [name, setName] = useState(initialPond?.name ?? '')
  const [accentColor, setAccentColor] = useState(initialPond?.accentColor ?? POND_TEMPLATES.requirement.accentColor)

  // 硬锚点：目标项目与聚焦主题
  const [projectName, setProjectName] = useState(initialPond?.subject.projectName ?? '')
  const [projectPath, setProjectPath] = useState(initialPond?.subject.projectPath ?? '')
  const [topic, setTopic] = useState(initialPond?.subject.topic ?? '')
  const [targetUsers, setTargetUsers] = useState(initialPond?.subject.targetUsers ?? '')

  const [goal, setGoal] = useState(initialPond?.waterMemory.goal ?? POND_TEMPLATES.requirement.defaultGoal)
  const [maxPendingHooks, setMaxPendingHooks] = useState(initialPond?.maxPendingHooks ?? 5)
  const [downstreamPondId, setDownstreamPondId] = useState(initialPond?.downstreamPondId ?? '')
  const [anglerName, setAnglerName] = useState(initialPond?.angler.name ?? '专属钓手')
  const [anglerAgentId, setAnglerAgentId] = useState(initialPond?.angler.agentId ?? '')
  const [anglerPersona, setAnglerPersona] = useState(initialPond?.angler.persona ?? POND_TEMPLATES.requirement.defaultPersona)
  const [autoMode, setAutoMode] = useState<'manual' | 'interval'>(initialPond?.angler.autoMode ?? 'manual')
  const [intervalMinutes, setIntervalMinutes] = useState(initialPond?.angler.intervalMinutes ?? 60)
  const [rodDepth, setRodDepth] = useState<'shallow' | 'standard' | 'deep'>(initialPond?.angler.rodDepth ?? 'standard')
  const [sources, setSources] = useState<PondSourceConfig[]>(initialPond?.sources ?? [])

  const handleSelectTemplate = (key: PondTemplateKey) => {
    setTemplateKey(key)
    if (!isEdit) {
      const tpl = POND_TEMPLATES[key]
      setAccentColor(tpl.accentColor)
      setGoal(tpl.defaultGoal)
      setAnglerPersona(tpl.defaultPersona)
      if (!name.trim()) setName(projectName.trim() ? `${projectName.trim()}·${tpl.label}` : tpl.label)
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
    const finalName =
      name.trim() ||
      (projectName.trim() ? `${projectName.trim()}·${POND_TEMPLATES[templateKey].label}` : POND_TEMPLATES[templateKey].label)
    const base = initialPond ?? createPondFromTemplate(`pond-${Date.now().toString(36)}`, finalName, templateKey)
    await onSave({
      ...base,
      id: initialPond?.id,
      mapPos: initialPond?.mapPos ?? presetMapPos ?? undefined,
      name: finalName,
      templateKey,
      accentColor,
      subject: {
        projectName: projectName.trim(),
        projectPath: projectPath.trim(),
        topic: topic.trim(),
        targetUsers: targetUsers.trim(),
      },
      maxPendingHooks,
      downstreamPondId: downstreamPondId || null,
      sources: sources.filter((s) => s.name.trim() || s.target.trim()),
      waterMemory: {
        ...base.waterMemory,
        goal: goal.trim() || POND_TEMPLATES[templateKey].defaultGoal,
      },
      angler: {
        ...base.angler,
        name: anglerName.trim() || `${finalName.slice(0, 4)}钓手`,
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
          <h3>
            {isEdit
              ? `岛屿池塘设置 · ${initialPond?.name}`
              : presetMapPos
                ? `🏝️ 在沙洲 (${presetMapPos.gx}, ${presetMapPos.gz}) 开凿新池塘`
                : '🏝️ 在大地图开凿新池塘'}
          </h3>
          <button type="button" className="ap-icon-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="ap-modal-body">
          {/* 1. 项目与主题硬锚点（放最顶部！） */}
          <div className="ap-section-box">
            <div className="ap-section-title">1. 目标项目与聚焦主题（决定钓手去哪捞、绝不跑偏）</div>
            <div className="ap-row-2">
              <div className="ap-field">
                <label>目标项目 / 产品名</label>
                <input
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  placeholder="例：BIU 插件生态 / 我的播客 App"
                />
              </div>
              <div className="ap-field">
                <label>本地项目目录（可选，让钓手先读项目现状）</label>
                <input
                  value={projectPath}
                  onChange={(e) => setProjectPath(e.target.value)}
                  placeholder="例：/Users/xxx/Documents/my-project"
                />
              </div>
            </div>
            <div className="ap-row-2">
              <div className="ap-field">
                <label>池塘聚焦主题</label>
                <input
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  placeholder="例：插件开发者的调试与分发痛点"
                />
              </div>
              <div className="ap-field">
                <label>目标用户群体（可选）</label>
                <input
                  value={targetUsers}
                  onChange={(e) => setTargetUsers(e.target.value)}
                  placeholder="例：独立开发者 / 中小研发团队"
                />
              </div>
            </div>
          </div>

          {!isEdit && (
            <div className="ap-field">
              <label>2. 选择池塘类型（决定鱼卡结构）</label>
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

          <div className="ap-row-3">
            <div className="ap-field">
              <label>池塘名称</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="留空则按项目+类型命名" />
            </div>
            <div className="ap-field">
              <label>浮标上限（满额自动停竿）</label>
              <input
                type="number"
                min={1}
                max={30}
                value={maxPendingHooks}
                onChange={(e) => setMaxPendingHooks(Math.max(1, Math.min(30, Number(e.target.value) || 5)))}
              />
            </div>
            <div className="ap-field">
              <label>水面色系</label>
              <div className="ap-color-row">
                {WATER_THEMES.map((c) => (
                  <button
                    key={c.color}
                    type="button"
                    className={`ap-color-dot${accentColor === c.color ? ' is-active' : ''}`}
                    style={{ background: c.color }}
                    title={c.label}
                    onClick={() => setAccentColor(c.color)}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="ap-field">
            <div className="ap-field-head">
              <label>水源配置（外部检索 / 本地文档 / GitHub / 灵感种子）</label>
              <div className="ap-btn-row">
                <button type="button" className="ap-mini-btn" onClick={() => addSourceRow('doc_collection')}>
                  + 本地文档/项目
                </button>
                <button type="button" className="ap-mini-btn" onClick={() => addSourceRow('web_search')}>
                  + 外部检索
                </button>
                <button type="button" className="ap-mini-btn" onClick={() => addSourceRow('github_repo')}>
                  + GitHub
                </button>
                <button type="button" className="ap-mini-btn" onClick={() => addSourceRow('user_seed')}>
                  + 灵感种子
                </button>
              </div>
            </div>
            {sources.length === 0 ? (
              <div className="ap-hint-inline">暂未添加额外数据源，钓手将直接围绕上方「目标项目与主题」展开探索。</div>
            ) : (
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
                          {SOURCE_KIND_META[k].label}
                        </option>
                      ))}
                    </select>
                    <input
                      value={src.name}
                      onChange={(e) => updateSource(idx, { name: e.target.value })}
                      placeholder="名称"
                      style={{ width: 110 }}
                    />
                    <input
                      value={src.target}
                      onChange={(e) => updateSource(idx, { target: e.target.value })}
                      placeholder={SOURCE_KIND_META[src.kind].placeholder}
                      style={{ flex: 1 }}
                    />
                    <button type="button" className="ap-icon-btn" onClick={() => removeSource(idx)} title="移除">
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="ap-row-2">
            <div className="ap-field">
              <label>绑定钓手 Agent（留空自动孵化）</label>
              <select value={anglerAgentId} onChange={(e) => setAnglerAgentId(e.target.value)}>
                <option value="">自动孵化 / 复用专属钓手</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title} ({a.id})
                  </option>
                ))}
              </select>
            </div>
            <div className="ap-field">
              <label>默认下游池塘</label>
              <select value={downstreamPondId} onChange={(e) => setDownstreamPondId(e.target.value)}>
                <option value="">（无默认下游）</option>
                {otherPonds.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="ap-row-3">
            <div className="ap-field">
              <label>钓手名称</label>
              <input value={anglerName} onChange={(e) => setAnglerName(e.target.value)} />
            </div>
            <div className="ap-field">
              <label>挂机节奏</label>
              <select value={autoMode} onChange={(e) => setAutoMode(e.target.value as 'manual' | 'interval')}>
                <option value="manual">手动抛竿</option>
                <option value="interval">定时自动挂机</option>
              </select>
            </div>
            <div className="ap-field">
              <label>探测深度 / 间隔(分)</label>
              <div className="ap-btn-row">
                <select value={rodDepth} onChange={(e) => setRodDepth(e.target.value as 'shallow' | 'standard' | 'deep')}>
                  <option value="shallow">浅捞</option>
                  <option value="standard">标准</option>
                  <option value="deep">深潜</option>
                </select>
                {autoMode === 'interval' && (
                  <input
                    type="number"
                    min={5}
                    max={1440}
                    style={{ width: 68 }}
                    value={intervalMinutes}
                    onChange={(e) => setIntervalMinutes(Number(e.target.value) || 60)}
                  />
                )}
              </div>
            </div>
          </div>

          <div className="ap-field">
            <label>高级筛选目标与钓手视角（可选）</label>
            <input value={goal} onChange={(e) => setGoal(e.target.value)} />
            <input
              style={{ marginTop: 6 }}
              value={anglerPersona}
              onChange={(e) => setAnglerPersona(e.target.value)}
            />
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
