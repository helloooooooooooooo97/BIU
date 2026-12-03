/** 《文明：代码》新建原生 BIU Page 节点弹窗：支持 5 类超标签与 ref / multi-ref 关系直连。 */
import { useEffect, useMemo, useState } from 'react'
import {
  BUILDING_STYLE_LABELS,
  DEFAULT_INCIDENT_STATES,
  DEFAULT_MILESTONE_STATES,
  DEFAULT_WORK_STATES,
  DISTRICT_PALETTE,
  TILE_COLOR_LABELS,
  TILE_COLOR_PALETTE,
  type DistrictColorKey,
  type HexCoord,
  type RdNode,
  type RdNodeKind,
  type RdPriority,
  type TileColorKey,
} from '../../shared/types.ts'
import { createCivNode, type CivCreateNodeResponse } from '../api.ts'

const KIND_TABS: Array<{ kind: RdNodeKind; label: string; tag: string; icon: string; desc: string }> = [
  { kind: 'work_item', label: '需求', tag: '#需求', icon: '🏛️', desc: '研发需求与功能任务，支持关联模块、里程碑与验收门禁' },
  { kind: 'incident', label: '缺陷', tag: '#缺陷', icon: '⚔️', desc: '线上/测试故障与阻塞项，可标记受影响的下游需求' },
  { kind: 'domain', label: '模块', tag: '#模块', icon: '🗺️', desc: '业务子系统或代码目录，在地图上聚合成独立模块区域' },
  { kind: 'milestone', label: '里程碑', tag: '#里程碑', icon: '🗿', desc: '版本目标与关键节点，自动汇总关联需求的交付进度' },
  { kind: 'quality_gate', label: '门禁', tag: '#门禁', icon: '🛡️', desc: '单测、类型检查或性能压测命令，自动采集指标并校验阈值' },
]

const DISTRICT_COLOR_OPTIONS: Array<{ key: DistrictColorKey; label: string }> = [
  { key: 'cobalt', label: DISTRICT_PALETTE.cobalt.label },
  { key: 'emerald', label: DISTRICT_PALETTE.emerald.label },
  { key: 'ochre', label: DISTRICT_PALETTE.ochre.label },
  { key: 'plum', label: DISTRICT_PALETTE.plum.label },
]

const WONDER_STYLE_OPTIONS = ['尖碑', '圣殿', '灯塔'] as const
const PRIORITY_OPTIONS: RdPriority[] = ['P0', 'P1', 'P2']

function MultiRefPicker({
  label,
  hint,
  options,
  selected,
  onToggle,
}: {
  label: string
  hint: string
  options: RdNode[]
  selected: string[]
  onToggle: (recordId: string) => void
}) {
  return (
    <div className="civ-field civ-span-2">
      <div className="civ-field-label-row">
        <span>{label}</span>
        <span className="civ-field-hint">{hint}</span>
      </div>
      {options.length === 0 ? (
        <div className="civ-empty-picker">当前空间暂无可关联节点</div>
      ) : (
        <div className="civ-chip-picker">
          {options.map((node) => {
            const active = selected.includes(node.recordId)
            return (
              <button
                key={node.id}
                type="button"
                className={`civ-pick-chip ${active ? 'is-selected' : ''}`}
                onClick={() => onToggle(node.recordId)}
              >
                <span className="civ-pick-check">{active ? '✓' : '+'}</span>
                <span className="civ-pick-title">{node.title}</span>
                {node.kind === 'incident' ? <span className="civ-pick-meta">{node.priority}</span> : null}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function CreateNodeModal({
  initialKind = 'work_item',
  defaultCollection = '/pages',
  collections,
  existingNodes,
  defaultDomainRecordId = '',
  selectedCoord = null,
  hidden = false,
  onRequestPickTile,
  onClearCoord,
  onClose,
  onCreated,
}: {
  initialKind?: RdNodeKind
  defaultCollection?: string
  collections: string[]
  existingNodes: RdNode[]
  defaultDomainRecordId?: string
  selectedCoord?: HexCoord | null
  hidden?: boolean
  onRequestPickTile: () => void
  onClearCoord: () => void
  onClose: () => void
  onCreated: (message: string, res: CivCreateNodeResponse, coord?: HexCoord) => void
}) {
  const [kind, setKind] = useState<RdNodeKind>(initialKind)
  const [collection, setCollection] = useState(defaultCollection || collections[0] || '/pages')
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')

  // Domain fields
  const [codeDir, setCodeDir] = useState('')
  const [districtColorLabel, setDistrictColorLabel] = useState<string>('钴蓝')

  // Milestone fields
  const [milestoneStatus, setMilestoneStatus] = useState<string>(DEFAULT_MILESTONE_STATES.active)
  const [wonderStyle, setWonderStyle] = useState<string>('尖碑')
  const [targetDate, setTargetDate] = useState('')

  // WorkItem & Incident shared fields
  const [workStatus, setWorkStatus] = useState<string>(DEFAULT_WORK_STATES.backlog)
  const [incidentStatus, setIncidentStatus] = useState<string>(DEFAULT_INCIDENT_STATES.backlog)
  const [priority, setPriority] = useState<RdPriority>('P1')
  const [domainRef, setDomainRef] = useState(defaultDomainRecordId)
  const [milestoneRef, setMilestoneRef] = useState('')
  const [triggeredByRef, setTriggeredByRef] = useState('')
  const [blockedByRefs, setBlockedByRefs] = useState<string[]>([])
  const [blockingTargetRefs, setBlockingTargetRefs] = useState<string[]>([])
  const [gateRefs, setGateRefs] = useState<string[]>([])
  const [failureSummary, setFailureSummary] = useState('')

  // QualityGate fields
  const [metricName, setMetricName] = useState('耗时(ms)')
  const [gateCommand, setGateCommand] = useState('')
  const [baseline, setBaseline] = useState('1000')
  const [threshold, setThreshold] = useState('1500')

  // Appearance fields (synced to BIU super-tag)
  const [buildingStyleLabel, setBuildingStyleLabel] = useState<string>('')
  const [tileColorLabel, setTileColorLabel] = useState<string>('默认')

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (defaultDomainRecordId && !domainRef) {
      setDomainRef(defaultDomainRecordId)
    }
  }, [defaultDomainRecordId, domainRef])

  const domains = useMemo(() => existingNodes.filter((n) => n.kind === 'domain'), [existingNodes])
  const milestones = useMemo(() => existingNodes.filter((n) => n.kind === 'milestone'), [existingNodes])
  const gates = useMemo(() => existingNodes.filter((n) => n.kind === 'quality_gate'), [existingNodes])
  const blockerCandidates = useMemo(
    () => existingNodes.filter((n) => (n.kind === 'incident' || n.kind === 'work_item') && n.stage !== 'done'),
    [existingNodes],
  )
  const blockTargetCandidates = useMemo(
    () => existingNodes.filter((n) => n.kind === 'work_item' || n.kind === 'milestone'),
    [existingNodes],
  )
  const triggerCandidates = useMemo(
    () => existingNodes.filter((n) => n.kind === 'quality_gate' || n.kind === 'work_item'),
    [existingNodes],
  )

  const collectionOptions = useMemo(() => {
    const set = new Set<string>(collections.length ? collections : ['/pages'])
    if (defaultCollection) set.add(defaultCollection)
    set.add('/pages')
    return Array.from(set)
  }, [collections, defaultCollection])

  function toggleId(list: string[], id: string, setter: (next: string[]) => void) {
    setter(list.includes(id) ? list.filter((item) => item !== id) : [...list, id])
  }

  async function handleSubmit() {
    setError('')
    const trimmedTitle = title.trim()
    if (!trimmedTitle) {
      setError('请先填写节点标题')
      return
    }

    const values: Record<string, unknown> = {}
    if (kind === 'domain') {
      if (codeDir.trim()) values['代码目录'] = codeDir.trim()
      values['城区色系'] = districtColorLabel
    } else if (kind === 'milestone') {
      values['状态'] = milestoneStatus
      values['奇观形态'] = wonderStyle
      if (targetDate.trim()) values['目标日期'] = targetDate.trim()
    } else if (kind === 'work_item') {
      values['状态'] = workStatus
      values['优先级'] = priority
      if (domainRef) values['所属模块'] = domainRef
      if (milestoneRef) values['关联里程碑'] = milestoneRef
      if (blockedByRefs.length > 0) values['前置阻塞'] = blockedByRefs
      if (gateRefs.length > 0) values['验收门禁'] = gateRefs
      values['进度'] = workStatus === DEFAULT_WORK_STATES.done ? 1 : workStatus === DEFAULT_WORK_STATES.verifying ? 0.85 : 0
    } else if (kind === 'incident') {
      values['状态'] = incidentStatus
      values['严重度'] = priority
      if (domainRef) values['所属模块'] = domainRef
      if (triggeredByRef) values['触发来源'] = triggeredByRef
      if (blockingTargetRefs.length > 0) values['阻塞目标'] = blockingTargetRefs
      if (gateRefs.length > 0) values['验收门禁'] = gateRefs
      if (failureSummary.trim()) values['失败摘要'] = failureSummary.trim()
    } else if (kind === 'quality_gate') {
      if (domainRef) values['所属模块'] = domainRef
      values['指标名'] = metricName.trim() || '耗时(ms)'
      values['执行命令'] = gateCommand.trim()
      const bNum = Number(baseline)
      const tNum = Number(threshold)
      if (Number.isFinite(bNum)) values['基线值'] = bNum
      if (Number.isFinite(tNum)) values['阈值'] = tNum
    }

    if (kind !== 'milestone' && buildingStyleLabel) {
      values['建筑样式'] = buildingStyleLabel
    }
    if (tileColorLabel && tileColorLabel !== '默认') {
      values['地块颜色'] = tileColorLabel
    }

    setSubmitting(true)
    try {
      const res = await createCivNode({
        kind,
        collection,
        title: trimmedTitle,
        content: content.trim() || undefined,
        values,
        ...(selectedCoord ? { coord: selectedCoord } : {}),
      })
      const tab = KIND_TABS.find((t) => t.kind === kind)
      const coordSuffix = selectedCoord ? `，已落位 (${selectedCoord.q}, ${selectedCoord.r})` : ''
      onCreated(`已新建 ${tab?.tag ?? ''}「${trimmedTitle}」${coordSuffix}`, res, selectedCoord ?? undefined)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const activeTab = KIND_TABS.find((t) => t.kind === kind) ?? KIND_TABS[0]

  return (
    <div
      className="civ-modal-backdrop"
      style={hidden ? { display: 'none' } : undefined}
      onClick={onClose}
    >
      <div className="civ-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="civ-modal-head">
          <div>
            <div className="civ-modal-title">🏛️ 新建研发节点（原生 BIU Page）</div>
            <div className="civ-modal-subtitle">{activeTab.desc}</div>
          </div>
          <button type="button" className="civ-icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="civ-kind-tabs">
          {KIND_TABS.map((tab) => (
            <button
              key={tab.kind}
              type="button"
              className={`civ-kind-tab ${kind === tab.kind ? 'is-active' : ''}`}
              onClick={() => setKind(tab.kind)}
            >
              <span>{tab.icon}</span>
              <span>{tab.tag}</span>
            </button>
          ))}
        </div>

        <div className="civ-modal-body">
          <div className="civ-tile-pick-bar">
            <div className="civ-tile-pick-info">
              <span className="civ-tile-pick-label">落地地块</span>
              {selectedCoord ? (
                <span className="civ-tile-pick-coord">
                  📍 已指定 ({selectedCoord.q}, {selectedCoord.r})
                </span>
              ) : (
                <span className="civ-tile-pick-auto">自动布局（未指定坐标）</span>
              )}
            </div>
            <div className="civ-tile-pick-actions">
              <button
                type="button"
                className="civ-btn civ-btn-ghost civ-btn-xs"
                onClick={onRequestPickTile}
              >
                {selectedCoord ? '🗺️ 重新选地块' : '🗺️ 在地图上选地块'}
              </button>
              {selectedCoord ? (
                <button
                  type="button"
                  className="civ-btn civ-btn-ghost civ-btn-xs"
                  onClick={onClearCoord}
                >
                  改为自动
                </button>
              ) : null}
            </div>
          </div>

          <div className="civ-form-grid">
            <label className="civ-field civ-span-2">
              <span>标题 *</span>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={
                  kind === 'domain'
                    ? '例如：渲染引擎 / 权限中心'
                    : kind === 'milestone'
                      ? '例如：v1.2 六边形沙盘发布'
                      : kind === 'work_item'
                        ? '例如：实现六边形战争迷雾 Shader'
                        : kind === 'incident'
                          ? '例如：视口边缘 Z-Fighting 闪烁'
                          : '例如：60fps 帧率与类型检查门禁'
                }
                autoFocus
              />
            </label>

            <label className="civ-field">
              <span>写入集合</span>
              <select value={collection} onChange={(e) => setCollection(e.target.value)}>
                {collectionOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>

            {kind === 'domain' ? (
              <>
                <label className="civ-field">
                  <span>模块色系</span>
                  <select value={districtColorLabel} onChange={(e) => setDistrictColorLabel(e.target.value)}>
                    {DISTRICT_COLOR_OPTIONS.map((opt) => (
                      <option key={opt.key} value={opt.label}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field civ-span-2">
                  <span>代码目录</span>
                  <input
                    value={codeDir}
                    onChange={(e) => setCodeDir(e.target.value)}
                    placeholder="例如：packages/core-renderer"
                  />
                </label>
              </>
            ) : null}

            {kind === 'milestone' ? (
              <>
                <label className="civ-field">
                  <span>状态</span>
                  <select value={milestoneStatus} onChange={(e) => setMilestoneStatus(e.target.value)}>
                    {Object.values(DEFAULT_MILESTONE_STATES).map((st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>地标样式</span>
                  <select value={wonderStyle} onChange={(e) => setWonderStyle(e.target.value)}>
                    {WONDER_STYLE_OPTIONS.map((st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>目标日期</span>
                  <input type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />
                </label>
              </>
            ) : null}

            {kind === 'work_item' ? (
              <>
                <label className="civ-field">
                  <span>优先级</span>
                  <select value={priority} onChange={(e) => setPriority(e.target.value as RdPriority)}>
                    {PRIORITY_OPTIONS.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>初始状态</span>
                  <select value={workStatus} onChange={(e) => setWorkStatus(e.target.value)}>
                    {Object.values(DEFAULT_WORK_STATES).map((st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>所属模块 (ref)</span>
                  <select value={domainRef} onChange={(e) => setDomainRef(e.target.value)}>
                    <option value="">暂不归属模块</option>
                    {domains.map((d) => (
                      <option key={d.id} value={d.recordId}>
                        {d.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field civ-span-2">
                  <span>关联里程碑 (ref)</span>
                  <select value={milestoneRef} onChange={(e) => setMilestoneRef(e.target.value)}>
                    <option value="">暂不关联里程碑</option>
                    {milestones.map((m) => (
                      <option key={m.id} value={m.recordId}>
                        {m.title}
                      </option>
                    ))}
                  </select>
                </label>
                <MultiRefPicker
                  label="前置阻塞 (multi-ref)"
                  hint="选择阻塞本需求的 #缺陷 或 #需求"
                  options={blockerCandidates}
                  selected={blockedByRefs}
                  onToggle={(id) => toggleId(blockedByRefs, id, setBlockedByRefs)}
                />
                <MultiRefPicker
                  label="验收门禁 (multi-ref)"
                  hint="交付前需要通过的 #门禁"
                  options={gates}
                  selected={gateRefs}
                  onToggle={(id) => toggleId(gateRefs, id, setGateRefs)}
                />
              </>
            ) : null}

            {kind === 'incident' ? (
              <>
                <label className="civ-field">
                  <span>严重度</span>
                  <select value={priority} onChange={(e) => setPriority(e.target.value as RdPriority)}>
                    {PRIORITY_OPTIONS.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>状态</span>
                  <select value={incidentStatus} onChange={(e) => setIncidentStatus(e.target.value)}>
                    {Object.values(DEFAULT_INCIDENT_STATES).map((st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>所属模块 (ref)</span>
                  <select value={domainRef} onChange={(e) => setDomainRef(e.target.value)}>
                    <option value="">暂不归属模块</option>
                    {domains.map((d) => (
                      <option key={d.id} value={d.recordId}>
                        {d.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field civ-span-2">
                  <span>触发来源 (ref)</span>
                  <select value={triggeredByRef} onChange={(e) => setTriggeredByRef(e.target.value)}>
                    <option value="">人工发现 / 无关联来源</option>
                    {triggerCandidates.map((n) => (
                      <option key={n.id} value={n.recordId}>
                        {n.kind === 'quality_gate' ? '[门禁] ' : '[需求] '}
                        {n.title}
                      </option>
                    ))}
                  </select>
                </label>
                <MultiRefPicker
                  label="阻塞目标 (multi-ref)"
                  hint="被该缺陷阻断的下游 #需求 或 #里程碑"
                  options={blockTargetCandidates}
                  selected={blockingTargetRefs}
                  onToggle={(id) => toggleId(blockingTargetRefs, id, setBlockingTargetRefs)}
                />
                <MultiRefPicker
                  label="验收门禁 (multi-ref)"
                  hint="修复后需复测的 #门禁"
                  options={gates}
                  selected={gateRefs}
                  onToggle={(id) => toggleId(gateRefs, id, setGateRefs)}
                />
                <label className="civ-field civ-span-2">
                  <span>失败摘要</span>
                  <input
                    value={failureSummary}
                    onChange={(e) => setFailureSummary(e.target.value)}
                    placeholder="简述复现线索、报错栈或失败指标"
                  />
                </label>
              </>
            ) : null}

            {kind === 'quality_gate' ? (
              <>
                <label className="civ-field">
                  <span>所属模块 (ref)</span>
                  <select value={domainRef} onChange={(e) => setDomainRef(e.target.value)}>
                    <option value="">全局质量门禁</option>
                    {domains.map((d) => (
                      <option key={d.id} value={d.recordId}>
                        {d.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>指标名</span>
                  <input
                    value={metricName}
                    onChange={(e) => setMetricName(e.target.value)}
                    placeholder="例如：耗时(ms) / 帧时间(ms)"
                  />
                </label>
                <label className="civ-field">
                  <span>基线值</span>
                  <input type="number" value={baseline} onChange={(e) => setBaseline(e.target.value)} />
                </label>
                <label className="civ-field">
                  <span>阈值（不超过即达标）</span>
                  <input type="number" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
                </label>
                <label className="civ-field civ-span-2">
                  <span>执行命令（可输出 CIV_METRIC=数字）</span>
                  <input
                    value={gateCommand}
                    onChange={(e) => setGateCommand(e.target.value)}
                    placeholder={`例如：npm test 或 node -e "console.log('CIV_METRIC=42')"`}
                  />
                </label>
              </>
            ) : null}

            {kind !== 'milestone' ? (
              <label className="civ-field">
                <span>建筑样式（同步至标签）</span>
                <select value={buildingStyleLabel} onChange={(e) => setBuildingStyleLabel(e.target.value)}>
                  <option value="">默认样式</option>
                  {BUILDING_STYLE_LABELS.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            <div className="civ-field civ-span-2">
              <div className="civ-field-label-row">
                <span>地块颜色（同步至标签）</span>
                <span className="civ-field-hint">{tileColorLabel}</span>
              </div>
              <div className="civ-color-swatch-row">
                {(Object.keys(TILE_COLOR_PALETTE) as TileColorKey[]).map((key) => {
                  const item = TILE_COLOR_PALETTE[key]
                  const active = tileColorLabel === item.label
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`civ-color-swatch ${active ? 'is-active' : ''}`}
                      onClick={() => setTileColorLabel(item.label)}
                      title={item.label}
                    >
                      <span
                        className="civ-color-swatch-dot"
                        style={{ background: item.hex || 'linear-gradient(135deg, #94a856 50%, #d8b65a 50%)' }}
                      />
                      <span>{item.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <label className="civ-field civ-span-2">
              <span>正文说明（可选）</span>
              <textarea
                rows={3}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="补充背景说明、设计约束或验收标准，将直接写入源 BIU Page 正文。"
              />
            </label>
          </div>

          {error ? <div className="civ-error-banner">{error}</div> : null}
        </div>

        <div className="civ-modal-foot">
          <button type="button" className="civ-btn civ-btn-ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" className="civ-btn civ-btn-gold" onClick={handleSubmit} disabled={submitting}>
            {submitting ? '正在落图…' : `创建 ${activeTab.tag} 并落图`}
          </button>
        </div>
      </div>
    </div>
  )
}
