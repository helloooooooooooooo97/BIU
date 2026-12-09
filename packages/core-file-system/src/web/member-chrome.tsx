import { lazy, Suspense } from 'react'
import { useT } from '@biu/public-i18n/react'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { FS_NAMESPACE } from './locales/index.ts'

const MemberActivityPaneLazy = lazy(() =>
  import('./member-activity-pane.tsx').then((m) => ({ default: m.MemberActivityPane })),
)

function EmptyMemberContent() {
  return null
}

function MemberActivityBoard({
  record,
  openRecord,
}: {
  record: DbRecord
  openRecord?: (recordId: string, collection?: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <Suspense fallback={<p className="fsdb-member-empty">{t('member.activity.loading')}</p>}>
      <MemberActivityPaneLazy record={record} openRecord={openRecord} />
    </Suspense>
  )
}

export const memberChrome: CollectionChrome = {
  Content: EmptyMemberContent,
  Board: MemberActivityBoard,
}
