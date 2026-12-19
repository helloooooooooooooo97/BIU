import { useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { Bars3BottomLeftIcon } from '@heroicons/react/24/outline'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { normalizePageSize, PAGE_SIZES } from './saved-view.ts'
import { FS_NAMESPACE } from './locales/index.ts'

/** 每页条数菜单自己管开合，避免点开时把整张表跟着 setState。 */
export function PagerSizeControl({
  pageSize,
  onChange,
}: {
  pageSize: number
  onChange: (size: number) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [open, setOpen] = useState(false)

  return (
    <div className="fsdb-pager-size">
      <HeadlessPopover
        open={open}
        onOpenChange={setOpen}
        side="top"
        align="end"
        trigger={
          <button
            type="button"
            className={`tasks-icon-btn fsdb-pager-size-btn${open ? ' is-active' : ''}`}
            aria-label={t('browser.perPage', { count: pageSize })}
            aria-haspopup="menu"
            aria-expanded={open}
            title={t('browser.perPage', { count: pageSize })}
          >
            <Bars3BottomLeftIcon aria-hidden className="size-[14px]" />
            <span>{pageSize}</span>
          </button>
        }
      >
        <div className="fsdb-pager-size-menu" role="menu">
          {PAGE_SIZES.map((size) => (
            <button
              key={size}
              type="button"
              className={`fsdb-pager-size-option${size === pageSize ? ' is-active' : ''}`}
              role="menuitem"
              onClick={() => {
                setOpen(false)
                const next = normalizePageSize(size)
                if (next !== pageSize) onChange(next)
              }}
            >
              {size}
            </button>
          ))}
        </div>
      </HeadlessPopover>
    </div>
  )
}
