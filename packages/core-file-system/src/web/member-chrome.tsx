import { lazy, Suspense } from 'react'
import { ChartBarIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import type { CollectionChrome, FsDetailTabProps } from '@biu/type-file-system/ui'
import { FS_NAMESPACE, fsT } from './locales/index.ts'

const MemberActivityPaneLazy = lazy(() =>
  import('./member-activity-pane.tsx').then((m) => ({ default: m.MemberActivityPane })),
)

function EmptyMemberContent() {
  return null
}

function MemberActivityTabPanel({ record, openRecord, active }: FsDetailTabProps) {
  const t = useT(FS_NAMESPACE)
  if (!active) return null
  return (
    <Suspense fallback={<p className="fsdb-member-empty">{t('member.activity.loading')}</p>}>
      <MemberActivityPaneLazy record={record} openRecord={openRecord} />
    </Suspense>
  )
}

export const memberChrome: CollectionChrome = {
  Content: EmptyMemberContent,
  detailTabs: [
    {
      id: 'activity',
      label: () => fsT('member.tabActivity'),
      Icon: ChartBarIcon,
      kind: 'custom',
      Panel: MemberActivityTabPanel,
    },
  ],
}
