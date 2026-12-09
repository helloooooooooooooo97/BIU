import { useState, type ReactNode } from 'react'
import { useT } from '@biu/public-i18n/react'
import { TagChip, TagChips } from './index.ts'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'
import { DbMenu, PickOption, PickPanel, ensureDbSearchStyle } from './search-menu.tsx'

ensureBiuUiLocales()

export function CellMulti({
  values,
  options,
  onChange,
  allowCreate = true,
  placeholder,
  multiple = true,
  autoOpen = false,
  removable = true,
  onChipClick,
}: {
  values: string[]
  options: Array<{ value: string; label: string; icon?: ReactNode }>
  onChange: (next: string[]) => void
  allowCreate?: boolean
  placeholder?: string
  multiple?: boolean
  autoOpen?: boolean
  removable?: boolean
  onChipClick?: (value: string) => void
}) {
  ensureDbSearchStyle()
  const t = useT(BIU_UI_I18N_NS)
  const resolvedPlaceholder = placeholder ?? t('select.addTag')
  const [open, setOpen] = useState(autoOpen)
  const [query, setQuery] = useState('')
  const [boxEl, setBoxEl] = useState<HTMLDivElement | null>(null)
  const q = query.trim().toLowerCase()
  const byValue = new Map(options.map((item) => [item.value, item]))
  const available = options.filter(
    (item) => Boolean(item.value) && (!q || item.label.toLowerCase().includes(q) || item.value.toLowerCase().includes(q)),
  )
  const canCreate =
    allowCreate && Boolean(query.trim()) && !values.includes(query.trim()) && !options.some((item) => item.value === query.trim() || item.label === query.trim())
  const close = () => {
    setOpen(false)
    setQuery('')
  }
  const add = (value: string) => {
    if (values.includes(value)) {
      onChange(values.filter((item) => item !== value))
      setQuery('')
      return
    }
    if (multiple) onChange([...values, value])
    else {
      onChange([value])
      close()
    }
    setQuery('')
  }
  const empty = values.length === 0
  return (
    <div
      className={`db-cell-multi fsdb-tokens${empty ? ' is-empty' : ''}`}
      ref={setBoxEl}
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div
        className={`db-cell-multi-box fsdb-tokens-box${empty ? ' is-empty' : ''}`}
        role="button"
        tabIndex={0}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={resolvedPlaceholder}
        onClick={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            setOpen(true)
          }
        }}
      >
        <TagChips>
          {values.map((value) => (
            <TagChip
              key={value}
              id={value}
              label={byValue.get(value)?.label ?? value}
              icon={byValue.get(value)?.icon}
              onClick={onChipClick ? () => onChipClick(value) : undefined}
              onRemove={removable ? () => onChange(values.filter((item) => item !== value)) : undefined}
            />
          ))}
        </TagChips>
      </div>
      {open ? (
        <DbMenu anchor={boxEl} onClose={close}>
          <PickPanel
            query={query}
            placeholder={resolvedPlaceholder}
            onQuery={setQuery}
            onEnter={() => {
              if (available[0]) add(available[0].value)
              else if (canCreate) add(query.trim())
            }}
            picked={
              values.length ? (
                <TagChips>
                  {values.map((value) => (
                    <TagChip
                      key={value}
                      id={value}
                      label={byValue.get(value)?.label ?? value}
                      icon={byValue.get(value)?.icon}
                      onRemove={() => onChange(values.filter((item) => item !== value))}
                    />
                  ))}
                </TagChips>
              ) : null
            }
            empty={!available.length && !canCreate ? <div className="db-search-empty">{t('select.noMatches')}</div> : null}
          >
            {available.map((item) => (
              <PickOption key={item.value} value={item.value} selected={values.includes(item.value)} onClick={() => add(item.value)}>
                <TagChip id={item.value} label={item.label} icon={item.icon} />
              </PickOption>
            ))}
            {canCreate ? (
              <PickOption value={`__create__:${query.trim()}`} onClick={() => add(query.trim())}>
                {t('select.addPrefix')} <TagChip id={query.trim()} label={query.trim()} />
              </PickOption>
            ) : null}
          </PickPanel>
        </DbMenu>
      ) : null}
    </div>
  )
}
