import { useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { ChevronRightIcon, MagnifyingGlassIcon } from '@heroicons/react/16/solid'
import {
  inferModelCapabilities,
  localizeEndpointLabel,
  localizeKnobLabel,
  localizeModelLabel,
  localizeModelNote,
  type ModelCapabilities,
  type ModelKnob,
  type ModelModeValues,
} from '../shared/model-catalog.ts'
import { useLocale, useT } from '@biu/public-i18n/react'
import { choiceKnob, knobValue, modelKnobs, modelModeSuffix, patchKnob } from './model-mode.tsx'
import { CHAT_I18N_NS } from './locales/index.ts'

export type ComposerModelOption = {
  id: string
  label: string
  provider: string
  endpointId: string
  model: string
  note?: string
}

type Pane = 'root' | 'model' | string

const FLYOUT_GAP = 6
const FLYOUT_PAD = 8
/** 二级菜单要比一级 panel / 同级 tip 更高；遇到聊天浮层时走 overlayZ 抬升。 */
const FLYOUT_Z = 260

function groupTitle(key: string, labels: Record<string, string>) {
  const raw =
    labels[key] ||
    (key === 'deepseek' ? 'DeepSeek' : key === 'anthropic' ? 'Claude' : key === 'openai' ? 'GPT' : key)
  return localizeEndpointLabel({ id: key, label: raw })
}

function tagFor(
  option: ComposerModelOption,
  current: ComposerModelOption,
  mode: ModelModeValues,
  currentCaps: ModelCapabilities,
) {
  if (option.id === current.id) return modelModeSuffix(mode, currentCaps)
  const caps = inferModelCapabilities(option.model, option.provider as 'deepseek' | 'openai' | 'anthropic')
  return modelModeSuffix({ thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' }, caps)
}

function toggleOn(knob: Extract<ModelKnob, { kind: 'toggle' }>, mode: ModelModeValues) {
  return knobValue(knob, mode) === knob.on
}

export function ComposerModelMenu<T extends ComposerModelOption = ComposerModelOption>(props: {
  models: T[]
  current: T
  endpointLabels: Record<string, string>
  mode: ModelModeValues
  capabilities: ModelCapabilities
  disabled?: boolean
  onSelect: (option: T) => void
  onMode: (next: Partial<ModelModeValues>) => void
  onAddModels: () => void
}) {
  const { models, current, endpointLabels, mode, capabilities, disabled, onSelect, onMode, onAddModels } = props
  const t = useT(CHAT_I18N_NS)
  const locale = useLocale()
  const [pane, setPane] = useState<Pane>('root')
  const [query, setQuery] = useState('')
  const [flyBox, setFlyBox] = useState({ left: 0, top: 0 })
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null)
  const [flyoutEl, setFlyoutEl] = useState<HTMLDivElement | null>(null)
  const knobs = modelKnobs(capabilities)
  const openChoice = choiceKnob(capabilities, pane)
  const flyoutOpen = pane === 'model' || Boolean(openChoice)

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase()
    const visible = models.filter((m) => {
      if (!q) return true
      const label = localizeModelLabel(m, locale).toLowerCase()
      const note = localizeModelNote(m.note, locale).toLowerCase()
      return label.includes(q) || m.label.toLowerCase().includes(q) || m.model.toLowerCase().includes(q) || note.includes(q) || (m.note || '').toLowerCase().includes(q)
    })
    const order = ['deepseek', 'anthropic', 'openai']
    const map = new Map<string, T[]>()
    for (const m of visible) {
      const key = m.endpointId || m.provider
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(m)
    }
    const keys = [...order.filter((k) => map.has(k)), ...[...map.keys()].filter((k) => !order.includes(k))]
    return keys.map((key) => ({ id: key, title: groupTitle(key, endpointLabels), items: map.get(key)! }))
  }, [models, query, endpointLabels, locale])

  useLayoutEffect(() => {
    if (!flyoutOpen || !panelEl || !flyoutEl) return
    let active = true
    const update = () => {
      void computePosition(panelEl, flyoutEl, {
        placement: 'right-end',
        strategy: 'fixed',
        middleware: [offset(FLYOUT_GAP), flip({ padding: FLYOUT_PAD }), shift({ padding: FLYOUT_PAD })],
      }).then(({ x, y }) => {
        if (!active) return
        setFlyBox({ left: Math.round(x), top: Math.round(y) })
      })
    }
    const cleanup = autoUpdate(panelEl, flyoutEl, update)
    return () => {
      active = false
      cleanup()
    }
  }, [flyoutEl, flyoutOpen, pane, panelEl])

  const flyoutStyle = { left: flyBox.left, top: flyBox.top, zIndex: overlayZ(FLYOUT_Z, panelEl) }
  const flyout =
    pane === 'model' ? (
      <div
        ref={setFlyoutEl}
        className="composer-model-flyout"
        role="listbox"
        aria-label={t('modelMenu.selectModel')}
        style={flyoutStyle}
      >
        <div className="composer-model-search">
          <MagnifyingGlassIcon className="size-3.5 opacity-60" aria-hidden />
          <input
            type="search"
            value={query}
            placeholder={t('modelMenu.searchPlaceholder')}
            aria-label={t('modelMenu.searchPlaceholder')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="composer-model-flyout-list">
          {models.length === 0 ? (
            <div className="composer-model-empty">{t('modelMenu.noConfigured')}</div>
          ) : grouped.every((g) => !g.items.length) ? (
            <div className="composer-model-empty">{t('modelMenu.noMatch')}</div>
          ) : (
            grouped.map((group) => (
              <div key={group.id} className="composer-model-group">
                <div className="composer-model-group-label">{group.title}</div>
                {group.items.map((option) => {
                  const active = option.id === current.id
                  const tag = tagFor(option, current, mode, capabilities)
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`composer-model-item${active ? ' is-active' : ''}`}
                      onClick={() => onSelect(option)}
                    >
                      <span className="composer-model-item-main">
                        <span className="composer-model-item-label">{localizeModelLabel(option, locale)}</span>
                        {tag ? <span className="composer-model-item-tag">{tag}</span> : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>
        <button type="button" className="composer-model-add-models" data-testid="open-model-config" onClick={onAddModels}>
          {t('modelMenu.addModels')}
        </button>
      </div>
    ) : openChoice ? (
      <div
        ref={setFlyoutEl}
        className="composer-model-flyout is-compact"
        role="listbox"
        aria-label={localizeKnobLabel(openChoice, locale)}
        style={flyoutStyle}
      >
        {openChoice.options.map((item) => {
          const active = knobValue(openChoice, mode) === item.value
          return (
            <button
              key={item.value}
              type="button"
              role="option"
              aria-selected={active}
              className={`composer-model-item${active ? ' is-active' : ''}`}
              data-testid={`${openChoice.id}-${item.value}`}
              disabled={disabled}
              onClick={() => onMode(patchKnob(openChoice, item.value))}
            >
              <span className="composer-model-item-label">{item.label}</span>
            </button>
          )
        })}
      </div>
    ) : null

  return (
    <div className="composer-model-pop" data-testid="composer-model-menu">
      {flyout && typeof document !== 'undefined'
        ? createPortal(flyout, overlayPortalRoot(panelEl) ?? document.body)
        : flyout}
      <div className="composer-model-panel" ref={setPanelEl} data-testid="composer-model-panel">
        {knobs.map((knob) => {
          if (knob.kind === 'toggle') {
            const on = toggleOn(knob, mode)
            return (
              <button
                key={knob.id}
                type="button"
                role="switch"
                aria-checked={on}
                className="composer-model-row"
                data-testid={`${knob.id}-toggle`}
                disabled={disabled}
                onClick={() => onMode(patchKnob(knob, on ? knob.off : knob.on))}
              >
                <span className="composer-model-row-label">{knob.label}</span>
                <span className={`composer-model-switch${on ? ' is-on' : ''}`} aria-hidden />
              </button>
            )
          }
          const valueLabel = knob.options.find((item) => item.value === knobValue(knob, mode))?.label ?? ''
          return (
            <button
              key={knob.id}
              type="button"
              className={`composer-model-row${pane === knob.id ? ' is-open' : ''}`}
              disabled={disabled}
              onClick={() => setPane((p) => (p === knob.id ? 'root' : knob.id))}
            >
              <span className="composer-model-row-label">{knob.label}</span>
              <span className="composer-model-row-val">{valueLabel}</span>
              <ChevronRightIcon className="size-3.5 opacity-50" aria-hidden />
            </button>
          )
        })}
        <button
          type="button"
          className={`composer-model-row${pane === 'model' ? ' is-open' : ''}`}
          onClick={() => setPane((p) => (p === 'model' ? 'root' : 'model'))}
        >
          <span className="composer-model-row-label">{t('modelMenu.model')}</span>
          <span className="composer-model-row-val">{localizeModelLabel(current, locale)}</span>
          <ChevronRightIcon className="size-3.5 opacity-50" aria-hidden />
        </button>
      </div>
    </div>
  )
}
