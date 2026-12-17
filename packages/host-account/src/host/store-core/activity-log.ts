import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import {
  ACTIVITY_COALESCE_WINDOW_MS,
  ACTIVITY_FLUSH_BATCH_SIZE,
  ACTIVITY_FLUSH_MS,
  type PendingActivityItem,
  type RecordActivityInput,
} from './types.ts'

export interface ActivityLogHost {
  readonly sql: SqlDriverPort
  peekActiveWorkspaceId(): string | null
  activeWorkspaceIdAsync(): Promise<string | null>
  runInBackgroundContext<T>(label: string, fn: () => T): T
}

export class ActivityLogBuffer {
  private pendingActivityLog: PendingActivityItem[] = []
  private pendingActivityUpdateIndex = new Map<string, PendingActivityItem>()
  private activityFlushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly host: ActivityLogHost) {}

  recordActivity(input: RecordActivityInput) {
    const actorId = input.actorId || currentAccountId() || ''
    if (!actorId) return
    const workspaceId = input.workspaceId || this.host.peekActiveWorkspaceId() || ''
    if (!workspaceId) {
      void this.host
        .activeWorkspaceIdAsync()
        .then((resolvedWs) => {
          if (resolvedWs) this.recordActivity({ ...input, workspaceId: resolvedWs, actorId })
        })
        .catch(() => undefined)
      return
    }
    const now = input.now ?? Date.now()
    const via = input.via ?? 'user'
    const collection = input.collection ?? ''
    const recordId = input.recordId ?? ''
    const recordTitle = (input.recordTitle ?? '').slice(0, 120)
    const detail = (input.detail ?? '').slice(0, 240)

    if (input.action === 'record.update' && collection && recordId) {
      const mergeKey = `${workspaceId}\0${actorId}\0${via}\0${collection}\0${recordId}`
      const queued = this.pendingActivityUpdateIndex.get(mergeKey)
      if (queued && now >= queued.updatedAt && now - queued.updatedAt <= ACTIVITY_COALESCE_WINDOW_MS) {
        queued.count += 1
        queued.updatedAt = now
        if (recordTitle) queued.recordTitle = recordTitle
        if (detail) queued.detail = detail
        return
      }
      const item: PendingActivityItem = {
        workspaceId,
        actorId,
        via,
        category: input.category,
        action: input.action,
        collection,
        recordId,
        recordTitle,
        detail,
        count: 1,
        createdAt: now,
        updatedAt: now,
      }
      this.pendingActivityLog.push(item)
      this.pendingActivityUpdateIndex.set(mergeKey, item)
    } else {
      this.pendingActivityLog.push({
        workspaceId,
        actorId,
        via,
        category: input.category,
        action: input.action,
        collection,
        recordId,
        recordTitle,
        detail,
        count: 1,
        createdAt: now,
        updatedAt: now,
      })
    }

    if (this.pendingActivityLog.length >= ACTIVITY_FLUSH_BATCH_SIZE) {
      void this.flushActivityLogAsync().catch(() => undefined)
      return
    }
    if (!this.activityFlushTimer) {
      this.activityFlushTimer = setTimeout(() => {
        this.activityFlushTimer = null
        this.host.runInBackgroundContext('account:activity-flush', () => {
          void this.flushActivityLogAsync().catch(() => undefined)
        })
      }, ACTIVITY_FLUSH_MS)
      this.activityFlushTimer.unref?.()
    }
  }

  /** 异步将缓冲的活动日志在单个 SqlDriverPort 事务中批量落库。 */
  async flushActivityLogAsync(): Promise<number> {
    if (this.activityFlushTimer) {
      clearTimeout(this.activityFlushTimer)
      this.activityFlushTimer = null
    }
    if (this.pendingActivityLog.length === 0) return 0
    const batch = this.pendingActivityLog
    this.pendingActivityLog = []
    this.pendingActivityUpdateIndex.clear()

    try {
      await this.host.sql.transaction(async (tx) => {
        for (const item of batch) {
          if (item.action === 'record.update' && item.collection && item.recordId) {
            const recent = await tx.queryOne<{ id: number; updated_at: number }>(
              `SELECT id, updated_at FROM workspace_activity_log
               WHERE workspace_id = ? AND actor_id = ? AND via = ? AND action = 'record.update'
                 AND collection = ? AND record_id = ?
               ORDER BY updated_at DESC LIMIT 1`,
              [item.workspaceId, item.actorId, item.via, item.collection, item.recordId],
            )
            if (recent && item.updatedAt - Number(recent.updated_at) <= ACTIVITY_COALESCE_WINDOW_MS) {
              await tx.execute(
                `UPDATE workspace_activity_log
                 SET count = count + ?, updated_at = ?,
                     record_title = CASE WHEN ? != '' THEN ? ELSE record_title END,
                     detail = CASE WHEN ? != '' THEN ? ELSE detail END
                 WHERE id = ?`,
                [
                  item.count,
                  item.updatedAt,
                  item.recordTitle,
                  item.recordTitle,
                  item.detail,
                  item.detail,
                  recent.id,
                ],
              )
              continue
            }
          }
          await tx.execute(
            `INSERT INTO workspace_activity_log
             (workspace_id, actor_id, via, category, action, collection, record_id, record_title, detail, count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              item.workspaceId,
              item.actorId,
              item.via,
              item.category,
              item.action,
              item.collection,
              item.recordId,
              item.recordTitle,
              item.detail,
              item.count,
              item.createdAt,
              item.updatedAt,
            ],
          )
        }
      })
      return batch.length
    } catch {
      return 0
    }
  }
}
