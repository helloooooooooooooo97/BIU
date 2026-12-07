/** 放回深挖 / 投喂下游池塘轻量弹窗。 */
import { useId, useRef, useState } from 'react'
import { POND_TEMPLATES, type FishRecordView, type PondConfig } from '../../shared/types.ts'
import { useModalA11y } from '../hooks/use-modal-a11y.ts'

export type DeepDiveModalProps = {
  mode: 'dig_deeper' | 'feed_to_pond'
  fish: FishRecordView
  ponds: PondConfig[]
  defaultTargetPondId: string | null
  busy: boolean
  onClose: () => void
  onConfirm: (opts: { note: string; targetPondId?: string; autoCastDownstream?: boolean }) => Promise<void>
}

export function DeepDiveModal({
  mode,
  fish,
  ponds,
  defaultTargetPondId,
  busy,
  onClose,
  onConfirm,
}: DeepDiveModalProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLFormElement | null>(null)
  useModalA11y({ open: true, onClose, containerRef: dialogRef })

  const candidates = ponds.filter((p) => p.id !== fish.pondId)
  const [note, setNote] = useState('')
  const [targetPondId, setTargetPondId] = useState(
    defaultTargetPondId && candidates.some((p) => p.id === defaultTargetPondId)
      ? defaultTargetPondId
      : candidates[0]?.id ?? '',
  )
  const [autoCast, setAutoCast] = useState(true)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    await onConfirm({
      note: note.trim(),
      targetPondId: mode === 'feed_to_pond' ? targetPondId : undefined,
      autoCastDownstream: mode === 'feed_to_pond' ? autoCast : undefined,
    })
  }

  return (
    <div className="ap-modal-backdrop" onClick={onClose}>
      <form
        ref={dialogRef}
        className="ap-modal is-compact"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="ap-modal-head">
          <h3 id={titleId}>{mode === 'dig_deeper' ? '🤿 放回深挖（原地升级）' : '🪱 投喂下游池塘（鱼变饵）'}</h3>
          <button type="button" className="ap-icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <div className="ap-modal-body">
          <div className="ap-quote-box">
            <strong>{fish.title}</strong>
            <span>
              当前 v{fish.version} · {fish.weight} 斤 · {fish.corroborationCount} 份佐证
            </span>
          </div>

          {mode === 'feed_to_pond' && (
            <div className="ap-field">
              <label>选择下游目标池塘</label>
              <select value={targetPondId} onChange={(e) => setTargetPondId(e.target.value)} required>
                {candidates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {POND_TEMPLATES[p.templateKey].emoji} {p.name}
                  </option>
                ))}
              </select>
              <label className="ap-checkbox-row">
                <input type="checkbox" checked={autoCast} onChange={(e) => setAutoCast(e.target.checked)} />
                <span>投喂后立刻在目标池塘抛竿垂钓</span>
              </label>
            </div>
          )}

          <div className="ap-field">
            <label>
              {mode === 'dig_deeper'
                ? '一句话追问方向（告诉钓手往哪个深水区查证）'
                : '补充投喂指令（可选：告诉下游钓手重点推进什么）'}
            </label>
            <textarea
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={
                mode === 'dig_deeper'
                  ? '例：重点核查竞品收费方案、GitHub 原生讨论与技术落地阻力'
                  : '例：对比三种低成本架构实现，重点给出 MVP 范围取舍'
              }
            />
          </div>
        </div>
        <div className="ap-modal-foot">
          <span />
          <div className="ap-btn-row">
            <button type="button" className="ap-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className="ap-btn is-primary"
              disabled={busy || (mode === 'feed_to_pond' && !targetPondId)}
            >
              {busy ? '处理中…' : mode === 'dig_deeper' ? '🤿 放回深水区升级' : '🪱 确认投喂'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
