import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'
import { ConfirmDialog } from '@biu/biu-ui'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { ChevronRightIcon, CommandLineIcon, MagnifyingGlassIcon } from '@heroicons/react/16/solid'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  getAgentStatusesSnapshot,
  getAgentTerminalBinding,
  subscribeAgentStatuses,
} from '@biu/web-client/agent-status'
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
import type { AcpPresetAuthStatus, SessionAcpConfig } from '@biu/types/session'
import type { ApprovalMode } from '@biu/web-session-view'
import { copyText } from './copy-text.ts'
import { choiceKnob, knobValue, modelKnobs, modelModeSuffix, patchKnob } from './model-mode.tsx'
import { CHAT_I18N_NS } from './locales/index.ts'
import {
  acpPresetShortName,
  terminalCliDisplayLabel,
  type ComposerAcpConfigOption,
  type ComposerAcpModelCatalog,
  type ComposerAcpPreset,
} from './use-composer-acp.ts'

export type ComposerModelOption = {
  id: string
  label: string
  provider: string
  endpointId: string
  model: string
  note?: string
}

type Pane = 'root' | 'model' | 'acp' | 'acp-model' | 'acp-approval' | string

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

/** 仅允许安全的 ID 字符进入 shell 命令，避免注入。 */
export function biuCliCommand(agentId?: string | null): string {
  const id = String(agentId ?? '').trim()
  return id && /^[A-Za-z0-9._:-]+$/.test(id) ? `biu attach ${id}` : 'biu'
}

function isPresetInstalled(preset: ComposerAcpPreset): boolean {
  if (typeof preset.installed === 'boolean') return preset.installed
  return preset.installedNative ?? (preset.available && !preset.viaNpx)
}

export function resolvePresetAuthStatus(preset: ComposerAcpPreset): AcpPresetAuthStatus {
  const explicit = preset.status ?? preset.authStatus
  if (explicit === 'ready' || explicit === 'unauthenticated' || explicit === 'not_installed') {
    return explicit
  }
  if (!isPresetInstalled(preset)) return 'not_installed'
  if (preset.authenticated === false) return 'unauthenticated'
  return 'ready'
}

function canRunViaNpx(preset: ComposerAcpPreset): boolean {
  return resolvePresetAuthStatus(preset) === 'not_installed' && Boolean(preset.available && preset.viaNpx)
}

function acpDotClass(status: AcpPresetAuthStatus): string {
  if (status === 'ready') return 'is-ready'
  if (status === 'unauthenticated') return 'is-unauthenticated'
  return 'is-missing'
}

function acpStatusSortRank(status: AcpPresetAuthStatus): number {
  if (status === 'ready') return 2
  if (status === 'unauthenticated') return 1
  return 0
}

export function ComposerModelMenu<T extends ComposerModelOption = ComposerModelOption>(props: {
  models: T[]
  current: T
  endpointLabels: Record<string, string>
  mode: ModelModeValues
  capabilities: ModelCapabilities
  disabled?: boolean
  onSelect: (option: T) => unknown
  onMode: (next: Partial<ModelModeValues>) => void
  onAddModels: () => void
  acpSupported?: boolean
  acpPresets?: ComposerAcpPreset[]
  activeAcp?: SessionAcpConfig | null
  acpModels?: ComposerAcpModelCatalog | null
  acpModelsLoading?: boolean
  approvalMode?: ApprovalMode
  onSelectAcp?: (preset: ComposerAcpPreset) => unknown
  onSelectNative?: () => unknown
  onSelectAcpModel?: (modelId: string) => void
  onSelectAcpConfigOption?: (configId: string, value: string) => void
  onToggleApprovalMode?: () => void
  onSelectApprovalMode?: (mode: ApprovalMode) => void
  projectPath?: string
  /** 当前会话 / 代理 ID；原生模式下用于 `biu attach <agentId>`，交互式打开外部 CLI 时传给终端用于会话续聊 */
  agentId?: string | null
  /** 当前代理标题；交互式打开 CLI 终端时作为标签标题（图标已区分引擎） */
  agentTitle?: string | null
  onOpenCliTerminal?: (
    cliId: string | undefined,
    mode: 'shell' | 'interactive' | 'install',
    title?: string,
    initialCommand?: string,
    agentId?: string,
  ) => unknown
}) {
  const {
    models,
    current,
    endpointLabels,
    mode,
    capabilities,
    disabled,
    onSelect,
    onMode,
    onAddModels,
    acpSupported = false,
    acpPresets = [],
    activeAcp = null,
    acpModels = null,
    acpModelsLoading = false,
    approvalMode = 'auto',
    onSelectAcp,
    onSelectNative,
    onSelectAcpModel,
    onSelectAcpConfigOption,
    onToggleApprovalMode,
    onSelectApprovalMode,
    projectPath,
    agentId,
    agentTitle,
    onOpenCliTerminal,
  } = props
  const t = useT(CHAT_I18N_NS)
  const locale = useLocale()
  const [pane, setPane] = useState<Pane>('root')
  const [query, setQuery] = useState('')
  const [subModelQuery, setSubModelQuery] = useState('')
  const [installHint, setInstallHint] = useState<ComposerAcpPreset | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [flyBox, setFlyBox] = useState({ left: 0, top: 0 })
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null)
  const [flyoutEl, setFlyoutEl] = useState<HTMLDivElement | null>(null)
  const [pendingEngineSwitch, setPendingEngineSwitch] = useState<{
    cliLabel: string
    targetLabel: string
    proceed: () => unknown
  } | null>(null)
  const [engineSwitchBusy, setEngineSwitchBusy] = useState(false)
  const engineSwitchInFlightRef = useRef(false)
  const trimmedAgentId = agentId?.trim() || ''
  const activeTerminalBinding = useSyncExternalStore(
    subscribeAgentStatuses,
    () => {
      if (!trimmedAgentId) return null
      const snap = getAgentStatusesSnapshot().get(trimmedAgentId)
      return snap?.engine.kind === 'terminal-cli' ? snap.engine.terminal ?? null : null
    },
    () => null,
  )
  const isAcp = Boolean(activeAcp?.command)
  const showLocalCli = Boolean((acpSupported || isAcp) && acpPresets.length > 0 && onSelectAcp)
  const acpAvailableModels = acpModels?.availableModels ?? []
  const acpConfigOptions = acpModels?.configOptions ?? []
  const openAcpOption: ComposerAcpConfigOption | undefined =
    isAcp && pane.startsWith('acp-opt:')
      ? acpConfigOptions.find((opt) => `acp-opt:${opt.id}` === pane)
      : undefined
  const filteredAcpModels = useMemo(() => {
    const q = subModelQuery.trim().toLowerCase()
    if (!q) return acpAvailableModels
    return acpAvailableModels.filter(
      (item) =>
        item.modelId.toLowerCase().includes(q) ||
        (item.name ?? '').toLowerCase().includes(q) ||
        (item.description ?? '').toLowerCase().includes(q),
    )
  }, [acpAvailableModels, subModelQuery])
  const filteredAcpChoices = useMemo(() => {
    if (!openAcpOption) return []
    const q = subModelQuery.trim().toLowerCase()
    if (!q) return openAcpOption.options
    return openAcpOption.options.filter(
      (choice) =>
        choice.value.toLowerCase().includes(q) ||
        (choice.name ?? '').toLowerCase().includes(q) ||
        (choice.description ?? '').toLowerCase().includes(q),
    )
  }, [openAcpOption, subModelQuery])
  const knobs = isAcp ? [] : modelKnobs(capabilities)
  const openChoice = isAcp ? undefined : choiceKnob(capabilities, pane)
  const normalizedApprovalMode: ApprovalMode =
    approvalMode === 'hold' || approvalMode === 'accept-edits' ? approvalMode : 'auto'
  const approvalModeOptions: ReadonlyArray<{ id: ApprovalMode; label: string; hint: string }> = [
    { id: 'auto', label: t('approvalMode.auto'), hint: t('approvalMode.autoHint') },
    { id: 'accept-edits', label: t('approvalMode.acceptEdits'), hint: t('approvalMode.acceptEditsHint') },
    { id: 'hold', label: t('approvalMode.hold'), hint: t('approvalMode.holdHint') },
  ]
  const currentApprovalOption =
    approvalModeOptions.find((opt) => opt.id === normalizedApprovalMode) ?? approvalModeOptions[0]!
  const canPickApprovalMode = Boolean(onSelectApprovalMode)
  const showAcpApprovalRow = Boolean(isAcp && (onSelectApprovalMode || onToggleApprovalMode))
  const flyoutOpen =
    pane === 'model' ||
    pane === 'acp' ||
    pane === 'acp-model' ||
    (pane === 'acp-approval' && canPickApprovalMode) ||
    Boolean(openAcpOption) ||
    Boolean(openChoice)

  function acpOptionLabel(opt: ComposerAcpConfigOption): string {
    if (opt.id === 'model' || opt.category === 'model') return t('modelMenu.acpOptModel')
    if (opt.id === 'thought_level' || opt.category === 'thought_level') return t('modelMenu.acpOptThought')
    if (opt.id === 'mode' || opt.category === 'mode') return t('modelMenu.acpOptMode')
    return opt.name || opt.id
  }

  const sortedAcpPresets = useMemo(() => {
    if (acpPresets.length <= 1) return acpPresets
    return [...acpPresets].sort(
      (a, b) => acpStatusSortRank(resolvePresetAuthStatus(b)) - acpStatusSortRank(resolvePresetAuthStatus(a)),
    )
  }, [acpPresets])

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase()
    const visible = models.filter((m) => {
      if (!q) return true
      const label = localizeModelLabel(m, locale).toLowerCase()
      const note = localizeModelNote(m.note, locale).toLowerCase()
      return (
        label.includes(q) ||
        m.label.toLowerCase().includes(q) ||
        m.model.toLowerCase().includes(q) ||
        note.includes(q) ||
        (m.note || '').toLowerCase().includes(q)
      )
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

  function confirmEngineSwitchIfTakenOver(targetLabel: string, proceed: () => unknown) {
    if (engineSwitchInFlightRef.current) return
    const binding = activeTerminalBinding ?? getAgentTerminalBinding(agentId)
    if (!binding) {
      void proceed()
      return
    }
    setPendingEngineSwitch({
      cliLabel: terminalCliDisplayLabel(binding.cliId),
      targetLabel,
      proceed,
    })
  }

  function handlePresetClick(preset: ComposerAcpPreset) {
    if (!onSelectAcp) return
    if (resolvePresetAuthStatus(preset) === 'not_installed' && preset.installCommand) {
      setInstallHint((prev) => (prev?.id === preset.id ? null : preset))
      return
    }
    confirmEngineSwitchIfTakenOver(preset.label, () => {
      setInstallHint(null)
      onSelectAcp(preset)
    })
  }

  function handleCopyInstall(preset: ComposerAcpPreset) {
    if (!preset.installCommand) return
    void copyText(preset.installCommand).then((ok) => {
      if (!ok) return
      setCopiedId(preset.id)
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === preset.id ? null : prev))
      }, 1500)
    })
  }

  function handleOpenCliTerminal(
    cliId: string | undefined,
    openMode: 'shell' | 'interactive' | 'install',
    title?: string,
    initialCommand?: string,
  ) {
    const resolvedAgentId = openMode === 'interactive' ? agentId?.trim() || undefined : undefined
    const resolvedTitle =
      openMode === 'interactive' ? agentTitle?.trim() || title : title
    const launch = () => {
      if (onOpenCliTerminal) {
        return onOpenCliTerminal(cliId, openMode, resolvedTitle, initialCommand, resolvedAgentId)
      }
      emitAppEvent('biu:open-terminal-tab', {
        cliId,
        mode: openMode,
        cwd: projectPath,
        title: resolvedTitle,
        initialCommand,
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      })
    }
    const binding =
      openMode === 'interactive' ? (activeTerminalBinding ?? getAgentTerminalBinding(resolvedAgentId)) : null
    const requestedCli = cliId?.trim().toLowerCase() ?? ''
    const currentCli = binding?.cliId.trim().toLowerCase() ?? ''
    if (binding && requestedCli && currentCli && requestedCli !== currentCli && requestedCli !== 'biu') {
      const targetEngineLabel = title?.trim() || cliId?.trim() || t('modelMenu.localCliShort')
      confirmEngineSwitchIfTakenOver(targetEngineLabel, launch)
      return
    }
    void launch()
  }

  /** 在终端打开 BIU CLI：有会话时 `biu attach <agentId>`，否则 `biu`。 */
  function handleOpenBiuCli() {
    handleOpenCliTerminal('biu', 'interactive', t('modelMenu.nativeAgentLabel'), biuCliCommand(agentId))
  }

  function renderPresetRow(preset: ComposerAcpPreset, testIdPrefix: string) {
    const active =
      isAcp &&
      (activeAcp?.preset
        ? activeAcp.preset === preset.id
        : activeAcp?.command === preset.command &&
          JSON.stringify(activeAcp?.args ?? []) === JSON.stringify(preset.args ?? []))
    const status = resolvePresetAuthStatus(preset)
    const installed = status !== 'not_installed'
    const hintOpen = installHint?.id === preset.id
    const statusText =
      status === 'ready'
        ? t('modelMenu.acpReady')
        : status === 'unauthenticated'
          ? t('modelMenu.acpUnauthenticated')
          : t('modelMenu.acpNotInstalled')
    const itemClass = [
      'composer-model-item',
      active ? 'is-active' : '',
      !installed && !active ? 'is-uninstalled' : '',
      status === 'unauthenticated' ? 'is-unauthenticated' : '',
      hintOpen ? 'is-hint-open' : '',
    ]
      .filter(Boolean)
      .join(' ')
    const optionButton = (
      <button
        key={preset.id}
        type="button"
        role="option"
        aria-selected={active}
        disabled={disabled}
        title={preset.note}
        data-testid={`${testIdPrefix}-${preset.id}`}
        data-status={status}
        className={itemClass}
        onClick={() => handlePresetClick(preset)}
      >
        <AcpCliIcon preset={preset.id} command={preset.command} size={15} />
        <span className="composer-model-item-main">
          <span className="composer-model-item-label">{preset.label}</span>
          <span className={`composer-model-item-tag inline-flex items-center gap-1${status === 'unauthenticated' ? ' is-unauthenticated' : ''}`}>
            <span className={`composer-acp-dot ${acpDotClass(status)}`} aria-hidden />
            <span>{statusText}</span>
          </span>
        </span>
      </button>
    )
    if (!acpSupported || !installed) return optionButton
    return (
      <div key={preset.id} className="composer-acp-option-row">
        {optionButton}
        <button
          type="button"
          className="composer-acp-terminal-btn"
          data-testid={`composer-acp-terminal-${preset.id}`}
          title={t('modelMenu.openCliInTerminal', { name: preset.label })}
          aria-label={t('modelMenu.openCliInTerminal', { name: preset.label })}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            handleOpenCliTerminal(preset.id, 'interactive', preset.label)
          }}
        >
          <CommandLineIcon className="size-3.5" aria-hidden />
        </button>
      </div>
    )
  }

  const installHintBox =
    installHint && installHint.installCommand ? (
      <div className="composer-acp-install" data-testid="composer-acp-install-hint">
        <div className="composer-acp-install-title">
          {t('modelMenu.acpInstallTitle', { name: installHint.label })}
        </div>
        <code className="composer-acp-install-cmd">{installHint.installCommand}</code>
        <div className="composer-acp-install-actions">
          {acpSupported ? (
            <button
              type="button"
              className="composer-acp-install-btn is-primary"
              data-testid="composer-acp-install-terminal"
              onClick={() => {
                const target = installHint
                setInstallHint(null)
                handleOpenCliTerminal(target.id, 'install', undefined, target.installCommand)
              }}
            >
              {t('modelMenu.acpInstallInTerminal')}
            </button>
          ) : null}
          <button
            type="button"
            className="composer-acp-install-btn is-copy"
            data-testid="composer-acp-copy-install"
            onClick={() => handleCopyInstall(installHint)}
          >
            {copiedId === installHint.id ? t('copy.copied') : t('copy.copy')}
          </button>
          <button
            type="button"
            className="composer-acp-install-btn is-subtle"
            data-testid="composer-acp-use-anyway"
            onClick={() => {
              const target = installHint
              confirmEngineSwitchIfTakenOver(target.label, () => {
                setInstallHint(null)
                onSelectAcp?.(target)
              })
            }}
          >
            {canRunViaNpx(installHint) ? t('modelMenu.acpRunViaNpx') : t('modelMenu.acpUseAnyway')}
          </button>
        </div>
      </div>
    ) : null

  const activeAcpPreset = isAcp
    ? acpPresets.find(
        (preset) =>
          (activeAcp?.preset && preset.id === activeAcp.preset) ||
          (activeAcp?.command === preset.command &&
            JSON.stringify(activeAcp?.args ?? []) === JSON.stringify(preset.args ?? [])),
      )
    : undefined
  const activeAcpCliId = activeAcp?.preset || activeAcpPreset?.id || ''

  const currentAcpLabel = isAcp ? acpPresetShortName(activeAcp, acpPresets) : ''
  const currentAcpModelId = activeAcp?.configOptions?.model || activeAcp?.model || acpModels?.currentModelId || ''
  const currentAcpModelLabel =
    acpAvailableModels.find((m) => m.modelId === currentAcpModelId)?.name ||
    currentAcpModelId ||
    t('modelMenu.acpDefaultModel')

  const flyoutStyle = { left: flyBox.left, top: flyBox.top, zIndex: overlayZ(FLYOUT_Z, panelEl) }
  const flyout =
    pane === 'acp' && showLocalCli ? (
      <div
        ref={setFlyoutEl}
        className="composer-model-flyout is-acp"
        role="listbox"
        aria-label={t('modelMenu.localCli')}
        style={flyoutStyle}
      >
        <div className="composer-model-flyout-list">
          {onSelectNative ? (
            <div className="composer-model-group">
              <div className="composer-model-group-label">{t('modelMenu.nativeAgentGroup')}</div>
              <div className="composer-acp-option-row">
                <button
                  type="button"
                  role="option"
                  aria-selected={!isAcp}
                  disabled={disabled}
                  data-testid="composer-acp-option-native"
                  className={`composer-model-item${!isAcp ? ' is-active' : ''}`}
                  onClick={() => {
                    confirmEngineSwitchIfTakenOver(t('modelMenu.localCliShort'), () => {
                      setInstallHint(null)
                      onSelectNative()
                    })
                  }}
                >
                  <BiuOfficialAvatar size={15} className="shrink-0" />
                  <span className="composer-model-item-main">
                    <span className="composer-model-item-label">{t('modelMenu.nativeAgentLabel')}</span>
                    <span className="composer-model-item-tag inline-flex items-center gap-1">
                      <span className="composer-acp-dot is-ready" aria-hidden />
                      <span>{t('modelMenu.nativeAgentTag')}</span>
                    </span>
                  </span>
                </button>
                {acpSupported ? (
                  <button
                    type="button"
                    className="composer-acp-terminal-btn"
                    data-testid="composer-acp-terminal-biu"
                    title={t('modelMenu.openCliInTerminal', { name: t('modelMenu.nativeAgentLabel') })}
                    aria-label={t('modelMenu.openCliInTerminal', { name: t('modelMenu.nativeAgentLabel') })}
                    disabled={disabled}
                    onClick={(event) => {
                      event.stopPropagation()
                      handleOpenBiuCli()
                    }}
                  >
                    <CommandLineIcon className="size-3.5" aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <div className="composer-model-group">
            <div className="composer-model-group-label">{t('modelMenu.localCliGroup')}</div>
            {sortedAcpPresets.map((preset) => renderPresetRow(preset, 'composer-acp-option'))}
          </div>
        </div>
        {installHintBox}
        <div className="composer-acp-hint">{t('modelMenu.acpDefaultHint')}</div>
      </div>
    ) : openAcpOption ? (
      <div
        ref={setFlyoutEl}
        className="composer-model-flyout is-acp-models"
        role="listbox"
        aria-label={acpOptionLabel(openAcpOption)}
        style={flyoutStyle}
      >
        {openAcpOption.options.length > 6 ? (
          <div className="composer-model-search">
            <MagnifyingGlassIcon className="size-3.5 opacity-60" aria-hidden />
            <input
              type="search"
              value={subModelQuery}
              placeholder={t('modelMenu.acpSearchModel')}
              aria-label={t('modelMenu.acpSearchModel')}
              onChange={(e) => setSubModelQuery(e.target.value)}
            />
          </div>
        ) : null}
        <div className="composer-model-flyout-list">
          {filteredAcpChoices.length === 0 ? (
            <div className="composer-model-empty">{t('modelMenu.noMatch')}</div>
          ) : (
            filteredAcpChoices.map((choice) => {
              const currentVal = activeAcp?.configOptions?.[openAcpOption.id] || openAcpOption.currentValue || ''
              const active = choice.value === currentVal
              return (
                <button
                  key={choice.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={disabled}
                  title={choice.description}
                  data-testid={`composer-acp-opt-${openAcpOption.id}-${choice.value}`}
                  className={`composer-model-item${active ? ' is-active' : ''}`}
                  onClick={() => onSelectAcpConfigOption?.(openAcpOption.id, choice.value)}
                >
                  <span className="composer-model-item-label">{choice.name || choice.value}</span>
                </button>
              )
            })
          )}
        </div>
      </div>
    ) : pane === 'acp-model' && isAcp ? (
      <div
        ref={setFlyoutEl}
        className="composer-model-flyout is-acp-models"
        role="listbox"
        aria-label={t('modelMenu.acpSubModel')}
        style={flyoutStyle}
      >
        {acpAvailableModels.length > 6 ? (
          <div className="composer-model-search">
            <MagnifyingGlassIcon className="size-3.5 opacity-60" aria-hidden />
            <input
              type="search"
              value={subModelQuery}
              placeholder={t('modelMenu.acpSearchModel')}
              aria-label={t('modelMenu.acpSearchModel')}
              onChange={(e) => setSubModelQuery(e.target.value)}
            />
          </div>
        ) : null}
        <div className="composer-model-flyout-list">
          {acpModelsLoading && acpAvailableModels.length === 0 ? (
            <div className="composer-model-empty" data-testid="composer-acp-models-loading">
              {t('modelMenu.acpLoadingModels')}
            </div>
          ) : acpAvailableModels.length === 0 ? (
            <div className="composer-model-empty" data-testid="composer-acp-models-empty">
              {t('modelMenu.acpNoModels')}
            </div>
          ) : filteredAcpModels.length === 0 ? (
            <div className="composer-model-empty">{t('modelMenu.noMatch')}</div>
          ) : (
            filteredAcpModels.map((item) => {
              const active = item.modelId === currentAcpModelId
              return (
                <button
                  key={item.modelId}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={disabled}
                  data-testid={`composer-acp-submodel-${item.modelId}`}
                  className={`composer-model-item${active ? ' is-active' : ''}`}
                  onClick={() => onSelectAcpModel?.(item.modelId)}
                >
                  <span className="composer-model-item-label">{item.name || item.modelId}</span>
                </button>
              )
            })
          )}
        </div>
      </div>
    ) : pane === 'model' ? (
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
                  const active = !isAcp && option.id === current.id
                  const tag = tagFor(option, current, mode, capabilities)
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`composer-model-item${active ? ' is-active' : ''}`}
                      onClick={() =>
                        confirmEngineSwitchIfTakenOver(t('modelMenu.localCliShort'), () => onSelect(option))
                      }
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
    ) : pane === 'acp-approval' && isAcp && onSelectApprovalMode ? (
      <div
        ref={setFlyoutEl}
        className="composer-model-flyout is-compact"
        role="listbox"
        aria-label={t('approvalMode.label')}
        style={flyoutStyle}
      >
        {approvalModeOptions.map((opt) => {
          const active = opt.id === normalizedApprovalMode
          return (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={active}
              title={opt.hint}
              className={`composer-model-item${active ? ' is-active' : ''}`}
              data-testid={`acp-approval-option-${opt.id}`}
              disabled={disabled}
              onClick={() => {
                onSelectApprovalMode(opt.id)
                setPane('root')
              }}
            >
              <span className="composer-model-item-label">{opt.label}</span>
            </button>
          )
        })}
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
      {pendingEngineSwitch ? (
        <ConfirmDialog
          testId="composer-engine-switch-confirm"
          danger
          confirmDisabled={engineSwitchBusy}
          title={t('composer.engineSwitchConfirmTitle')}
          message={t('composer.engineSwitchConfirmMessage', {
            cli: pendingEngineSwitch.cliLabel,
            target: pendingEngineSwitch.targetLabel,
          })}
          confirmLabel={t('composer.engineSwitchConfirmAction')}
          onCancel={() => {
            if (engineSwitchInFlightRef.current) return
            setPendingEngineSwitch(null)
          }}
          onConfirm={() => {
            if (engineSwitchInFlightRef.current) return
            const next = pendingEngineSwitch
            engineSwitchInFlightRef.current = true
            setEngineSwitchBusy(true)
            void (async () => {
              try {
                await Promise.resolve(next.proceed())
              } finally {
                engineSwitchInFlightRef.current = false
                setEngineSwitchBusy(false)
                setPendingEngineSwitch(null)
              }
            })()
          }}
        />
      ) : null}
      {flyout && typeof document !== 'undefined'
        ? createPortal(flyout, overlayPortalRoot(panelEl) ?? document.body)
        : flyout}
      <div className="composer-model-panel" ref={setPanelEl} data-testid="composer-model-panel">
        {showAcpApprovalRow ? (
          <button
            type="button"
            className={`composer-model-row${canPickApprovalMode && pane === 'acp-approval' ? ' is-open' : ''}`}
            data-testid="acp-approval-toggle"
            data-approval-mode={normalizedApprovalMode}
            aria-label={t('dock.menuAria', {
              label: t('approvalMode.label'),
              current: currentApprovalOption.label,
            })}
            aria-haspopup={canPickApprovalMode ? 'listbox' : undefined}
            aria-expanded={canPickApprovalMode ? pane === 'acp-approval' : undefined}
            title={currentApprovalOption.hint}
            disabled={disabled}
            onClick={() => {
              if (canPickApprovalMode) {
                setPane((p) => (p === 'acp-approval' ? 'root' : 'acp-approval'))
                return
              }
              onToggleApprovalMode?.()
            }}
          >
            <span className="composer-model-row-label">{t('approvalMode.label')}</span>
            <span className="composer-model-row-val">{currentApprovalOption.label}</span>
            {canPickApprovalMode ? <ChevronRightIcon className="size-3.5 opacity-50" aria-hidden /> : null}
          </button>
        ) : null}
        {isAcp && acpConfigOptions.length > 0 && onSelectAcpConfigOption
          ? acpConfigOptions.map((opt) => {
              const currentVal = activeAcp?.configOptions?.[opt.id] || opt.currentValue || ''
              const currentLabel =
                opt.options.find((choice) => choice.value === currentVal)?.name ||
                currentVal ||
                t('modelMenu.acpDefaultModel')
              const optPane = `acp-opt:${opt.id}`
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`composer-model-row${pane === optPane ? ' is-open' : ''}`}
                  data-testid={`composer-acp-opt-row-${opt.id}`}
                  disabled={disabled}
                  onClick={() => {
                    setSubModelQuery('')
                    setPane((p) => (p === optPane ? 'root' : optPane))
                  }}
                >
                  <span className="composer-model-row-label">{acpOptionLabel(opt)}</span>
                  <span className="composer-model-row-val">{currentLabel}</span>
                  <ChevronRightIcon className="size-3.5 opacity-50" aria-hidden />
                </button>
              )
            })
          : null}
        {isAcp && acpConfigOptions.length === 0 && onSelectAcpModel ? (
          <button
            type="button"
            className={`composer-model-row${pane === 'acp-model' ? ' is-open' : ''}`}
            data-testid="composer-acp-submodel-row"
            aria-busy={acpModelsLoading || undefined}
            disabled={disabled}
            onClick={() => {
              setSubModelQuery('')
              setPane((p) => (p === 'acp-model' ? 'root' : 'acp-model'))
            }}
          >
            <span className="composer-model-row-label">{t('modelMenu.acpSubModel')}</span>
            <span className="composer-model-row-val">
              {acpModelsLoading && acpAvailableModels.length === 0
                ? t('modelMenu.acpLoadingModels')
                : currentAcpModelLabel}
            </span>
            <ChevronRightIcon className="size-3.5 opacity-50" aria-hidden />
          </button>
        ) : null}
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
        {showLocalCli ? (
          <button
            type="button"
            className={`composer-model-row${pane === 'acp' ? ' is-open' : ''}`}
            data-testid="composer-acp-row"
            disabled={disabled}
            onClick={() => {
              setInstallHint(null)
              setPane((p) => (p === 'acp' ? 'root' : 'acp'))
            }}
          >
            <span className="composer-model-row-label">{t('modelMenu.localCli')}</span>
            <span className="composer-model-row-val inline-flex items-center gap-1.5">
              {isAcp ? (
                <>
                  <AcpCliIcon preset={activeAcp?.preset} command={activeAcp?.command} size={14} />
                  <span>{currentAcpLabel}</span>
                </>
              ) : (
                <>
                  <BiuOfficialAvatar size={14} className="shrink-0" />
                  <span>{t('modelMenu.localCliShort')}</span>
                </>
              )}
            </span>
            <ChevronRightIcon className="size-3.5 opacity-50" aria-hidden />
          </button>
        ) : null}
        {!isAcp || !showLocalCli || !onSelectNative ? (
          <button
            type="button"
            className={`composer-model-row${pane === 'model' ? ' is-open' : ''}`}
            data-testid="composer-api-model-row"
            onClick={() => setPane((p) => (p === 'model' ? 'root' : 'model'))}
          >
            <span className="composer-model-row-label">{isAcp ? t('modelMenu.apiModels') : t('modelMenu.model')}</span>
            <span className="composer-model-row-val">
              {isAcp ? t('modelMenu.switchToApi') : localizeModelLabel(current, locale)}
            </span>
            <ChevronRightIcon className="size-3.5 opacity-50" aria-hidden />
          </button>
        ) : null}
      </div>
    </div>
  )
}
