/** 《文明：代码》新建原生 BIU Page 节点弹窗：支持 5 类全新超标签（#产品/#设计/#开发/#测试/#项目）与 ref / multi-ref 关系直连。 */
import { useEffect, useMemo, useState } from 'react'
import {
  CIV_BASE_BUILDINGS,
  CIV_BASE_STYLES,
  CIV_COMMON_STATUS_ENUM,
  CIV_PRIORITY_ENUM,
  resolveBaseBuildingStyle,
  type BaseBuildingStyleKey,
  type HexCoord,
  type RdNode,
  type RdNodeKind,
  type RdPriority,
} from '../../shared/types.ts'
import { createCivNode, type CivCreateNodeResponse } from '../api.ts'

const KIND_TABS: ReadonlyArray<{
  kind: RdNodeKind
  style: BaseBuildingStyleKey
  title: string
  tag: string
  icon: string
  color: string
  desc: string
}> = CIV_BASE_STYLES.map((style) => {
  const spec = CIV_BASE_BUILDINGS[style]
  return {
    kind: spec.kind,
    style: spec.style,
    title: spec.name,
    tag: spec.name,
    icon: spec.icon,
    color: spec.color,
    desc: `${spec.name}（${spec.tagLabel}）· ${spec.subtitle}`,
  }
})

const TAG_TITLE_BY_KIND: Record<RdNodeKind, string> = {
  domain: '产品基地',
  incident: '研发基地',
  work_item: '研发基地',
  quality_gate: '测试基地',
  milestone: '产品基地',
}

const DELIVERY_TYPE_OPTIONS = ['PRD', '场景方案', '原型思路', '用户调研'] as const
const TASK_TYPE_OPTIONS = ['功能开发', '缺陷修复', '性能优化', '架构重构'] as const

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
                <span className="civ-pick-meta">#{TAG_TITLE_BY_KIND[node.kind]}</span>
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
  const initialStyle = resolveBaseBuildingStyle(undefined, initialKind)
  const [kind, setKind] = useState<RdNodeKind>(CIV_BASE_BUILDINGS[initialStyle].kind)
  const [collection, setCollection] = useState(defaultCollection || collections[0] || '/pages')
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')

  // Common fields (building style & color are strictly bound to the base type)
  const [priority, setPriority] = useState<RdPriority>('P1')
  const [status, setStatus] = useState<string>('待开始')
  const [depRefs, setDepRefs] = useState<string[]>([])
  const buildingStyle = resolveBaseBuildingStyle(undefined, kind)
  const buildingSpec = CIV_BASE_BUILDINGS[buildingStyle]

  // #产品 (domain) fields
  const [deliveryType, setDeliveryType] = useState<string>(DELIVERY_TYPE_OPTIONS[0])
  const [targetUsers, setTargetUsers] = useState('')

  // #研发 (work_item) fields
  const [taskType, setTaskType] = useState<string>(TASK_TYPE_OPTIONS[0])
  const [codeDir, setCodeDir] = useState('')
  const [upstreamRefs, setUpstreamRefs] = useState<string[]>(
    defaultDomainRecordId ? [defaultDomainRecordId] : [],
  )

  // #测试 (quality_gate) fields
  const [gateCommand, setGateCommand] = useState('')
  const [threshold, setThreshold] = useState('1500')
  const [verifyTargetRefs, setVerifyTargetRefs] = useState<string[]>([])

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (defaultDomainRecordId) {
      setUpstreamRefs((prev) => (prev.length === 0 ? [defaultDomainRecordId] : prev))
    }
  }, [defaultDomainRecordId])

  function handleSelectKind(nextKind: RdNodeKind) {
    setKind(nextKind)
  }

  const upstreamCandidates = useMemo(
    () => existingNodes.filter((n) => n.kind === 'domain'),
    [existingNodes],
  )
  const devNodes = useMemo(
    () => existingNodes.filter((n) => n.kind === 'work_item' || n.kind === 'incident'),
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

    const values: Record<string, unknown> = {
      优先级: priority,
      状态: status,
      建筑样式: buildingSpec.name,
    }
    if (depRefs.length > 0) {
      values['前置依赖'] = depRefs
    }

    if (kind === 'domain') {
      values['交付类型'] = deliveryType
      if (targetUsers.trim()) values['目标用户'] = targetUsers.trim()
    } else if (kind === 'work_item') {
      values['任务类型'] = taskType
      if (codeDir.trim()) values['代码目录'] = codeDir.trim()
      if (upstreamRefs.length > 0) values['关联上游'] = upstreamRefs
    } else if (kind === 'quality_gate') {
      values['校验命令'] = gateCommand.trim()
      const tNum = Number(threshold)
      if (threshold.trim() !== '' && Number.isFinite(tNum)) {
        values['指标阈值'] = tNum
      }
      if (verifyTargetRefs.length > 0) values['验证对象'] = verifyTargetRefs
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
      const tab = KIND_TABS.find((t) => t.kind === kind) ?? KIND_TABS[0]!
      const coordSuffix = selectedCoord ? `，已落位 (${selectedCoord.q}, ${selectedCoord.r})` : ''
      onCreated(`已新建 ${tab.tag}「${trimmedTitle}」${coordSuffix}`, res, selectedCoord ?? undefined)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const activeTab = KIND_TABS.find((t) => t.kind === kind) ?? KIND_TABS[0]!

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
              style={kind === tab.kind ? { borderColor: tab.color, boxShadow: `0 0 0 1px ${tab.color}44 inset` } : undefined}
              onClick={() => handleSelectKind(tab.kind)}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 999,
                  background: tab.color,
                  display: 'inline-block',
                }}
              />
              <span>{tab.title}</span>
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
                    ? '例如：夜间硅谷沙盘 PRD 与场景规划'
                    : kind === 'incident'
                      ? '例如：底部 Dock 与 3D 光影交互规范'
                      : kind === 'work_item'
                        ? '例如：实现盲盒伟人招募与坐标持久化'
                        : kind === 'quality_gate'
                          ? '例如：沙盘核心单测与类型检查校验'
                          : '例如：v2.0 硅谷沙盘阶段里程碑'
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

            <label className="civ-field">
              <span>优先级</span>
              <select value={priority} onChange={(e) => setPriority(e.target.value as RdPriority)}>
                {CIV_PRIORITY_ENUM.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>

            <label className="civ-field">
              <span>初始状态</span>
              <select value={status} onChange={(e) => setStatus(e.target.value)}>
                {CIV_COMMON_STATUS_ENUM.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </label>

            <label className="civ-field">
              <span>建筑与专属色（1:1 绑定）</span>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  height: 34,
                  padding: '0 10px',
                  borderRadius: 8,
                  border: `1px solid ${buildingSpec.color}66`,
                  background: `${buildingSpec.color}18`,
                  color: '#f8fafc',
                  fontSize: 12.5,
                  fontWeight: 600,
                }}
              >
                <span
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 999,
                    background: buildingSpec.color,
                    boxShadow: `0 0 8px ${buildingSpec.color}`,
                  }}
                />
                <span>{buildingSpec.name}</span>
              </div>
            </label>

            {/* #产品 (domain) specific fields */}
            {kind === 'domain' ? (
              <>
                <label className="civ-field">
                  <span>交付类型</span>
                  <select value={deliveryType} onChange={(e) => setDeliveryType(e.target.value)}>
                    {DELIVERY_TYPE_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>目标用户</span>
                  <input
                    value={targetUsers}
                    onChange={(e) => setTargetUsers(e.target.value)}
                    placeholder="例如：研发团队 / 产品负责人"
                  />
                </label>
              </>
            ) : null}

            {/* #研发 (work_item) specific fields */}
            {kind === 'work_item' ? (
              <>
                <label className="civ-field">
                  <span>任务类型</span>
                  <select value={taskType} onChange={(e) => setTaskType(e.target.value)}>
                    {TASK_TYPE_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="civ-field">
                  <span>代码目录</span>
                  <input
                    value={codeDir}
                    onChange={(e) => setCodeDir(e.target.value)}
                    placeholder="例如：packages/core-renderer"
                  />
                </label>
                <MultiRefPicker
                  label="关联上游产品 (multi-ref)"
                  hint="选择上游产品基地"
                  options={upstreamCandidates}
                  selected={upstreamRefs}
                  onToggle={(id) => toggleId(upstreamRefs, id, setUpstreamRefs)}
                />
              </>
            ) : null}

            {/* #测试 (quality_gate) specific fields */}
            {kind === 'quality_gate' ? (
              <>
                <label className="civ-field">
                  <span>校验命令（可输出 CIV_METRIC=数字）</span>
                  <input
                    value={gateCommand}
                    onChange={(e) => setGateCommand(e.target.value)}
                    placeholder={`例如：npm test 或 node -e "console.log('CIV_METRIC=42')"`}
                  />
                </label>
                <label className="civ-field">
                  <span>指标阈值（不超过即达标）</span>
                  <input type="number" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
                </label>
                <MultiRefPicker
                  label="验证对象 (multi-ref)"
                  hint="选择本校验守护的研发基地"
                  options={devNodes}
                  selected={verifyTargetRefs}
                  onToggle={(id) => toggleId(verifyTargetRefs, id, setVerifyTargetRefs)}
                />
              </>
            ) : null}

            {/* Common 前置依赖 */}
            <MultiRefPicker
              label="前置依赖 (multi-ref)"
              hint="依赖的前置节点（沙盘自动绘出依赖连线）"
              options={existingNodes}
              selected={depRefs}
              onToggle={(id) => toggleId(depRefs, id, setDepRefs)}
            />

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
            {submitting ? '正在落图…' : `创建 #${activeTab.title} 并落图`}
          </button>
        </div>
      </div>
    </div>
  )
}
