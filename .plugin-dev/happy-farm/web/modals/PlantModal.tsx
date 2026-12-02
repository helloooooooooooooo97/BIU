/** 数据引入弹窗：新建记录并贴标 / 从已有页面与业务表勾选记录贴标进入农场。 */
import { useEffect, useState } from 'react'
import type { FarmCollectionOption, FarmItemKind } from '../../shared/types.ts'
import { fetchCollectionRecords, plantFarmRecord, type CollectionRecordOption } from '../api.ts'

export function PlantModal({
  initialKind,
  collections,
  onClose,
  onPlanted,
}: {
  initialKind: FarmItemKind
  collections: FarmCollectionOption[]
  onClose: () => void
  onPlanted: (msg: string) => void
}) {
  const [kind, setKind] = useState<FarmItemKind>(initialKind)
  const [sourceMode, setSourceMode] = useState<'create' | 'bind'>('create')
  const [collection, setCollection] = useState<string>(collections[0]?.path || '/pages')
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [severity, setSeverity] = useState('P1')
  const [priority, setPriority] = useState('中')
  const [perfMetric, setPerfMetric] = useState('耗时(ms)')
  const [perfCommand, setPerfCommand] = useState('')
  const [perfThreshold, setPerfThreshold] = useState('1000')
  const [searchQ, setSearchQ] = useState('')
  const [records, setRecords] = useState<CollectionRecordOption[]>([])
  const [selectedRecordId, setSelectedRecordId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (sourceMode !== 'bind') return
    let cancelled = false
    void fetchCollectionRecords(collection, searchQ).then((rows) => {
      if (cancelled) return
      setRecords(rows)
      setSelectedRecordId((prev) => (rows.some((r) => r.id === prev) ? prev : rows[0]?.id || ''))
    })
    return () => {
      cancelled = true
    }
  }, [sourceMode, collection, searchQ])

  async function handleSubmit() {
    setError('')
    if (sourceMode === 'create' && !title.trim()) {
      setError('请先填写标题')
      return
    }
    if (sourceMode === 'bind' && !selectedRecordId) {
      setError('请选择要引入的记录')
      return
    }
    setSubmitting(true)
    try {
      const values: Record<string, unknown> =
        kind === 'bug'
          ? { 严重度: severity, 来源: '人工' }
          : kind === 'issue'
            ? { 优先级: priority }
            : {
                指标名: perfMetric.trim() || '耗时(ms)',
                命令或目标: perfCommand.trim(),
                阈值: Number(perfThreshold) || 1000,
              }
      const res = await plantFarmRecord({
        kind,
        collection,
        recordId: sourceMode === 'bind' ? selectedRecordId : undefined,
        title: sourceMode === 'create' ? title.trim() : undefined,
        content: sourceMode === 'create' ? content.trim() : undefined,
        values,
      })
      onPlanted(`已引入 ${res.path} 并贴标 #${res.tagId}`)
      onClose()
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="hf-modal-backdrop" onClick={onClose}>
      <div className="hf-modal" onClick={(e) => e.stopPropagation()}>
        <div className="hf-modal-head">
          <div className="hf-modal-title">🌱 引入数据到农场</div>
          <button type="button" className="hf-icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="hf-modal-body">
          <div className="hf-seg-row">
            <button
              type="button"
              className={`hf-seg-btn${kind === 'issue' ? ' is-active' : ''}`}
              onClick={() => setKind('issue')}
            >
              🌱 种 Issue
            </button>
            <button
              type="button"
              className={`hf-seg-btn${kind === 'bug' ? ' is-active is-danger' : ''}`}
              onClick={() => setKind('bug')}
            >
              🐛 报 BUG
            </button>
            <button
              type="button"
              className={`hf-seg-btn${kind === 'perf' ? ' is-active is-info' : ''}`}
              onClick={() => setKind('perf')}
            >
              💧 建性能水井
            </button>
          </div>

          <div className="hf-seg-row is-subtle">
            <button
              type="button"
              className={`hf-seg-btn${sourceMode === 'create' ? ' is-active' : ''}`}
              onClick={() => setSourceMode('create')}
            >
              新建记录并贴标
            </button>
            <button
              type="button"
              className={`hf-seg-btn${sourceMode === 'bind' ? ' is-active' : ''}`}
              onClick={() => setSourceMode('bind')}
            >
              引入已有页面 / 数据
            </button>
          </div>

          <label className="hf-field">
            <span>目标数据集合</span>
            <select value={collection} onChange={(e) => setCollection(e.target.value)}>
              {collections.map((c) => (
                <option key={c.path} value={c.path}>
                  {c.label} ({c.path})
                </option>
              ))}
            </select>
          </label>

          {sourceMode === 'create' ? (
            <>
              <label className="hf-field">
                <span>标题</span>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={
                    kind === 'bug'
                      ? '例如：分屏切换时偶发状态未同步'
                      : kind === 'issue'
                        ? '例如：补充自动化回归场景'
                        : '例如：Vite 构建耗时基准'
                  }
                />
              </label>
              <label className="hf-field">
                <span>说明正文（可选，写入页面内容）</span>
                <textarea
                  rows={3}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder="可写复现步骤、目标范围或验收标准…"
                />
              </label>
            </>
          ) : (
            <>
              <label className="hf-field">
                <span>搜索已有记录</span>
                <input
                  value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)}
                  placeholder="按标题过滤…"
                />
              </label>
              <div className="hf-record-list">
                {records.length === 0 ? (
                  <div className="hf-empty-mini">该集合下暂无可选记录</div>
                ) : (
                  records.map((rec) => (
                    <button
                      type="button"
                      key={rec.id}
                      className={`hf-record-opt${selectedRecordId === rec.id ? ' is-selected' : ''}`}
                      onClick={() => setSelectedRecordId(rec.id)}
                    >
                      <span>{rec.title}</span>
                      <span className="hf-muted">{rec.id}</span>
                    </button>
                  ))
                )}
              </div>
            </>
          )}

          {kind === 'bug' ? (
            <label className="hf-field">
              <span>严重度</span>
              <select value={severity} onChange={(e) => setSeverity(e.target.value)}>
                <option value="P0">P0 · 阻塞/严重</option>
                <option value="P1">P1 · 主要</option>
                <option value="P2">P2 · 一般</option>
              </select>
            </label>
          ) : kind === 'issue' ? (
            <label className="hf-field">
              <span>优先级</span>
              <select value={priority} onChange={(e) => setPriority(e.target.value)}>
                <option value="高">高</option>
                <option value="中">中</option>
                <option value="低">低</option>
              </select>
            </label>
          ) : (
            <div className="hf-grid-2">
              <label className="hf-field">
                <span>指标名</span>
                <input value={perfMetric} onChange={(e) => setPerfMetric(e.target.value)} placeholder="耗时(ms)" />
              </label>
              <label className="hf-field">
                <span>阈值（超过即生虫）</span>
                <input
                  type="number"
                  value={perfThreshold}
                  onChange={(e) => setPerfThreshold(e.target.value)}
                  placeholder="1000"
                />
              </label>
              <label className="hf-field hf-span-2">
                <span>检测命令（支持输出 FARM_METRIC=数值，否则采集执行耗时 ms）</span>
                <input
                  value={perfCommand}
                  onChange={(e) => setPerfCommand(e.target.value)}
                  placeholder="例如：npm run build 或 npx vitest run ..."
                />
              </label>
            </div>
          )}

          {error ? <div className="hf-error">{error}</div> : null}
        </div>

        <div className="hf-modal-foot">
          <button type="button" className="hf-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="hf-btn is-primary" disabled={submitting} onClick={handleSubmit}>
            {submitting ? '写入中…' : '确认贴标引入'}
          </button>
        </div>
      </div>
    </div>
  )
}
