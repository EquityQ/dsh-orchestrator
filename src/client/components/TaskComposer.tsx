import { useState, type KeyboardEvent } from 'react'
import { getModelsForMode, isFollowPlannerRef } from '../../shared/defaults.js'
import { BUILTIN_PROMPT_TEMPLATES } from '../../shared/prompt-templates.js'
import type {
  ChatBridgeStatus,
  ModelCatalogSnapshot,
  ModelSelectionRef,
  ModelsByMode,
  OrchestrationMode,
  OrchestratorOptions,
  OrchestratorSettings,
  ReviewContextMode,
  StageRole,
  StartRunInput,
  ThreeLayerReviewPolicy,
  TwoLayerFinalReviewMode,
  WorkspaceOption,
} from '../../shared/types.js'
import type { TranslateFn } from '../i18n.js'
import {
  CheckCircleIcon,
  ChevronIcon,
  FolderIcon,
  LayersThreeIcon,
  LayersTwoIcon,
  PlayIcon,
  RefreshIcon,
  SlidersIcon,
  SparklesIcon,
} from '../icons.js'
import { ModelSelector } from './ModelSelector.js'

interface TaskComposerProps {
  catalog: ModelCatalogSnapshot
  settings: OrchestratorSettings
  chatBridge?: ChatBridgeStatus
  localeActive?: string
  workspaces: WorkspaceOption[]
  defaultWorkspacePath?: string
  refreshingCatalog: boolean
  launching: boolean
  error: string | null
  onRefreshCatalog: () => void
  onLaunch: (input: StartRunInput) => void
  onSyncToChat: (
    partial: Pick<OrchestratorSettings, 'defaultMode' | 'models' | 'modelsByMode' | 'options' | 'promptTemplateId'>,
  ) => Promise<void>
  onOpenSettings: () => void
  t: TranslateFn
}

function ToggleRow({
  label,
  hint,
  checked,
  onToggle,
}: {
  label: string
  hint: string
  checked: boolean
  onToggle: (next: boolean) => void
}) {
  return (
    <div
      className="dsh-orch-toggle-row"
      role="button"
      tabIndex={0}
      onClick={() => onToggle(!checked)}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onToggle(!checked)
        }
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--orch-text)' }}>{label}</div>
        <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)', lineHeight: 1.4 }}>{hint}</div>
      </div>
      <button
        type="button"
        className="dsh-orch-switch"
        data-checked={checked}
        aria-pressed={checked}
        onClick={e => {
          e.stopPropagation()
          onToggle(!checked)
        }}
      >
        <span className="dsh-orch-switch-thumb" />
      </button>
    </div>
  )
}

export function TaskComposer({
  catalog,
  settings,
  chatBridge,
  localeActive = 'zh',
  workspaces,
  defaultWorkspacePath,
  refreshingCatalog,
  launching,
  error,
  onRefreshCatalog,
  onLaunch,
  onSyncToChat,
  onOpenSettings,
  t,
}: TaskComposerProps) {
  const [mode, setMode] = useState<OrchestrationMode>(settings.defaultMode)
  const [modelsByMode, setModelsByMode] = useState<ModelsByMode>(settings.modelsByMode)
  const [options, setOptions] = useState<OrchestratorOptions>(settings.options)
  const [promptTemplateId, setPromptTemplateId] = useState<string>(settings.promptTemplateId)
  const [syncing, setSyncing] = useState(false)
  const [synced, setSynced] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [workspaceMode, setWorkspaceMode] = useState<'selected' | 'none' | 'custom'>(
    defaultWorkspacePath ? 'selected' : workspaces.length > 0 ? 'selected' : 'none',
  )
  const [selectedWorkspace, setSelectedWorkspace] = useState(
    defaultWorkspacePath ?? workspaces[0]?.path ?? '',
  )
  const [customPath, setCustomPath] = useState('')
  const [policyOpen, setPolicyOpen] = useState(false)

  const lang: 'zh' | 'en' = localeActive.startsWith('en') ? 'en' : 'zh'
  const roles: StageRole[] =
    mode === 'two-layer' ? ['planner', 'executor'] : ['planner', 'executor', 'reviewer']

  const activeModeModels = getModelsForMode(
    { models: settings.models, modelsByMode },
    mode,
  )
  const anyCustomModel = roles.some(r =>
    r === 'reviewer' ? !isFollowPlannerRef(activeModeModels[r]) : !activeModeModels[r].followDefault,
  )

  const updateActiveRoleModel = (role: StageRole, next: ModelSelectionRef) => {
    setModelsByMode(prev => {
      if (mode === 'two-layer') {
        if (role === 'reviewer') return prev
        return {
          ...prev,
          'two-layer': {
            ...prev['two-layer'],
            [role]: next,
          },
        }
      }
      return {
        ...prev,
        'three-layer': {
          ...prev['three-layer'],
          [role]: next,
        },
      }
    })
  }

  const resetActiveModeModels = () => {
    setModelsByMode(prev =>
      mode === 'two-layer'
        ? {
            ...prev,
            'two-layer': {
              planner: { followDefault: true },
              executor: { followDefault: true },
            },
          }
        : {
            ...prev,
            'three-layer': {
              planner: { followDefault: true },
              executor: { followDefault: true },
              reviewer: { followDefault: false, followPlanner: true },
            },
          },
    )
  }

  const resolvedWorkspacePath =
    workspaceMode === 'none'
      ? undefined
      : workspaceMode === 'custom'
        ? customPath.trim() || undefined
        : selectedWorkspace.trim() || undefined

  const canLaunch = prompt.trim().length > 0 && catalog.totalModels > 0 && !launching

  const triggerLaunch = () => {
    if (!canLaunch) return
    onLaunch({
      prompt: prompt.trim(),
      mode,
      workspacePath: resolvedWorkspacePath,
      models: activeModeModels,
      options,
      promptTemplateId,
      source: 'ui',
    })
  }

  const triggerSync = async () => {
    setSyncing(true)
    try {
      await onSyncToChat({
        defaultMode: mode,
        models: getModelsForMode({ models: settings.models, modelsByMode }, mode),
        modelsByMode,
        options,
        promptTemplateId,
      })
      setSynced(true)
      setTimeout(() => setSynced(false), 1800)
    } finally {
      setSyncing(false)
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      triggerLaunch()
    }
  }

  return (
    <div className="dsh-orch-container">
      <div className="dsh-orch-header-row">
        <div>
          <h1 className="dsh-orch-h1">{t('composer.heading')}</h1>
          <p className="dsh-orch-subtitle">{t('composer.subheading')}</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="dsh-orch-badge">
            {t('model.catalogCount', {
              providers: catalog.providers.length,
              models: catalog.totalModels,
            })}
          </span>
          <button
            type="button"
            className="dsh-orch-btn"
            onClick={onRefreshCatalog}
            disabled={refreshingCatalog}
          >
            <RefreshIcon size={13} />
            {refreshingCatalog ? t('action.refreshing') : t('action.refreshCatalog')}
          </button>
          <button type="button" className="dsh-orch-btn" onClick={onOpenSettings}>
            <SlidersIcon size={13} />
            {t('action.openSettings')}
          </button>
        </div>
      </div>

      {catalog.totalModels === 0 && (
        <div
          className="dsh-orch-card"
          style={{
            borderColor: 'color-mix(in srgb, var(--orch-warn) 45%, transparent)',
            background: 'color-mix(in srgb, var(--orch-warn) 7%, var(--orch-card))',
            fontSize: 13,
          }}
        >
          {t('model.noModels')}
        </div>
      )}

      {chatBridge?.enabled && (
        <div className="dsh-orch-bridge-banner">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 600 }}>
              <SparklesIcon size={14} style={{ color: 'var(--orch-brand)' }} />
              <span>{t('chat.bridgeTitle')}</span>
            </div>
            <button
              type="button"
              className="dsh-orch-btn"
              style={{ padding: '4px 10px', fontSize: 12 }}
              disabled={syncing}
              onClick={() => void triggerSync()}
            >
              {synced ? <CheckCircleIcon size={12} style={{ color: 'var(--orch-success)' }} /> : null}
              {synced ? t('action.syncedToChat') : t('action.syncToChat')}
            </button>
          </div>
          <div style={{ fontSize: 12, color: 'var(--orch-text-2)' }}>
            {t('chat.bridgeDesc')}
          </div>
          <div className="dsh-orch-bridge-chips">
            {chatBridge.models.map(m => (
              <span key={m.id} className="dsh-orch-bridge-chip">
                <span className="dsh-orch-badge" data-tone="brand">
                  {m.id === 'two-layer' ? t('chat.twoLayerChip') : t('chat.threeLayerChip')}
                </span>
                <span style={{ fontWeight: 550, color: 'var(--orch-text)' }}>{m.name}</span>
                <span style={{ fontFamily: 'var(--orch-mono)', fontSize: 11 }}>
                  {m.plannerLabel} → {m.executorLabel}
                  {m.reviewerLabel ? ` → ${m.reviewerLabel}` : ''}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Mode Selector */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--orch-text-2)' }}>
          {t('mode.title')}
        </div>
        <div className="dsh-orch-mode-grid">
          <button
            type="button"
            className="dsh-orch-mode-card"
            data-selected={mode === 'two-layer'}
            onClick={() => setMode('two-layer')}
          >
            <div className="dsh-orch-mode-top">
              <span className="dsh-orch-mode-name">
                <LayersTwoIcon size={16} />
                {t('mode.twoLayer.name')}
              </span>
              <span className="dsh-orch-badge" data-tone={mode === 'two-layer' ? 'brand' : undefined}>
                {t('mode.twoLayer.badge')}
              </span>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--orch-text-2)', lineHeight: 1.5 }}>
              {t('mode.twoLayer.desc')}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)', fontFamily: 'var(--orch-mono)' }}>
              {t('mode.twoLayer.flow')}
            </div>
          </button>

          <button
            type="button"
            className="dsh-orch-mode-card"
            data-selected={mode === 'three-layer'}
            onClick={() => setMode('three-layer')}
          >
            <div className="dsh-orch-mode-top">
              <span className="dsh-orch-mode-name">
                <LayersThreeIcon size={16} />
                {t('mode.threeLayer.name')}
              </span>
              <span className="dsh-orch-badge" data-tone={mode === 'three-layer' ? 'brand' : undefined}>
                {t('mode.threeLayer.badge')}
              </span>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--orch-text-2)', lineHeight: 1.5 }}>
              {t('mode.threeLayer.desc')}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)', fontFamily: 'var(--orch-mono)' }}>
              {t('mode.threeLayer.flow')}
            </div>
          </button>
        </div>
      </section>

      {/* Per-layer model assignment */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--orch-text-2)' }}>
            {t('composer.modelsHeading')}
          </span>
          {anyCustomModel && (
            <button
              type="button"
              className="dsh-orch-btn-ghost"
              style={{ fontSize: 12 }}
              onClick={resetActiveModeModels}
            >
              {t('action.applyDefaultPreset')}
            </button>
          )}
        </div>
        <div className="dsh-orch-role-grid">
          {roles.map(role => (
            <ModelSelector
              key={`${mode}:${role}`}
              role={role}
              value={activeModeModels[role]}
              plannerValue={role === 'reviewer' ? activeModeModels.planner : undefined}
              catalog={catalog}
              onChange={next => updateActiveRoleModel(role, next)}
              t={t}
            />
          ))}
        </div>
      </section>

      {/* Task Prompt & Workspace */}
      <section className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--orch-text-2)' }}>
            {t('composer.promptLabel')}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 220, flex: '0 1 380px' }}>
            <FolderIcon size={14} style={{ color: 'var(--orch-text-3)', flexShrink: 0 }} />
            <select
              className="dsh-orch-select"
              value={
                workspaceMode === 'none'
                  ? '__NONE__'
                  : workspaceMode === 'custom'
                    ? '__CUSTOM__'
                    : selectedWorkspace
              }
              onChange={e => {
                const v = e.target.value
                if (v === '__NONE__') setWorkspaceMode('none')
                else if (v === '__CUSTOM__') setWorkspaceMode('custom')
                else {
                  setWorkspaceMode('selected')
                  setSelectedWorkspace(v)
                }
              }}
              aria-label={t('composer.workspace')}
            >
              {workspaces.map(ws => (
                <option key={ws.path} value={ws.path}>
                  {ws.title} ({ws.path})
                </option>
              ))}
              <option value="__CUSTOM__">{t('composer.customPath')}</option>
              <option value="__NONE__">{t('composer.noWorkspace')}</option>
            </select>
          </div>
        </div>

        {workspaceMode === 'custom' && (
          <input
            type="text"
            className="dsh-orch-input"
            value={customPath}
            onChange={e => setCustomPath(e.target.value)}
            placeholder={t('composer.customPathPlaceholder')}
          />
        )}

        <textarea
          className="dsh-orch-textarea"
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('composer.promptPlaceholder')}
          rows={5}
        />

        {error && (
          <div style={{ fontSize: 12.5, color: 'var(--orch-error)' }}>
            {error}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="dsh-orch-btn-ghost"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}
            onClick={() => setPolicyOpen(v => !v)}
          >
            <ChevronIcon size={13} rotated={policyOpen} />
            {t('composer.policyToggle')}
          </button>

          <button
            type="button"
            className="dsh-orch-btn dsh-orch-btn-primary"
            disabled={!canLaunch}
            onClick={triggerLaunch}
          >
            <PlayIcon size={13} />
            {launching ? t('action.launching') : t('action.launch')}
          </button>
        </div>

        {policyOpen && (
          <div className="dsh-orch-policy-grid">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ fontSize: 12.5, fontWeight: 500 }}>{t('template.selectLabel')}</span>
              <select
                className="dsh-orch-select"
                style={{ width: 'auto', minWidth: 180 }}
                value={promptTemplateId}
                onChange={e => setPromptTemplateId(e.target.value)}
              >
                {BUILTIN_PROMPT_TEMPLATES.map(preset => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name[lang]}
                  </option>
                ))}
              </select>
            </div>

            {mode === 'two-layer' ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12.5, fontWeight: 500 }}>{t('opt.twoLayerFinalReview')}</span>
                <div className="dsh-orch-effort-row">
                  {(
                    [
                      ['auto', 'opt.twoLayerReview.auto'],
                      ['always', 'opt.twoLayerReview.always'],
                      ['off', 'opt.twoLayerReview.off'],
                    ] as const
                  ).map(([val, key]) => (
                    <button
                      key={val}
                      type="button"
                      className="dsh-orch-pill-btn"
                      data-active={options.twoLayerFinalReview === val}
                      onClick={() =>
                        setOptions(o => ({ ...o, twoLayerFinalReview: val as TwoLayerFinalReviewMode }))
                      }
                    >
                      {t(key)}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12.5, fontWeight: 500 }}>{t('opt.threeLayerReviewPolicy')}</span>
                <div className="dsh-orch-effort-row">
                  {(
                    [
                      ['adaptive', 'opt.threeLayerReview.adaptive'],
                      ['always', 'opt.threeLayerReview.always'],
                    ] as const
                  ).map(([val, key]) => (
                    <button
                      key={val}
                      type="button"
                      className="dsh-orch-pill-btn"
                      data-active={options.threeLayerReviewPolicy === val}
                      onClick={() =>
                        setOptions(o => ({ ...o, threeLayerReviewPolicy: val as ThreeLayerReviewPolicy }))
                      }
                    >
                      {t(key)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12.5, fontWeight: 500 }}>{t('opt.reviewContextMode')}</span>
              <div className="dsh-orch-effort-row">
                {(
                  [
                    ['diff-first', 'opt.reviewContext.diffFirst'],
                    ['full', 'opt.reviewContext.full'],
                  ] as const
                ).map(([val, key]) => (
                  <button
                    key={val}
                    type="button"
                    className="dsh-orch-pill-btn"
                    data-active={options.reviewContextMode === val}
                    onClick={() =>
                      setOptions(o => ({ ...o, reviewContextMode: val as ReviewContextMode }))
                    }
                  >
                    {t(key)}
                  </button>
                ))}
              </div>
            </div>

            {mode === 'three-layer' && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ fontSize: 12.5, fontWeight: 500 }}>{t('opt.maxReviewRounds')}</span>
                <div className="dsh-orch-effort-row">
                  {[1, 2, 3, 4, 5].map(n => (
                    <button
                      key={n}
                      type="button"
                      className="dsh-orch-pill-btn"
                      data-active={options.maxReviewRounds === n}
                      onClick={() => setOptions(o => ({ ...o, maxReviewRounds: n }))}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ fontSize: 12.5, fontWeight: 500 }}>{t('opt.maxStepsPerStage')}</span>
              <div className="dsh-orch-effort-row">
                {[8, 12, 18, 28, 40].map(n => (
                  <button
                    key={n}
                    type="button"
                    className="dsh-orch-pill-btn"
                    data-active={options.maxStepsPerStage === n}
                    onClick={() => setOptions(o => ({ ...o, maxStepsPerStage: n }))}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            <ToggleRow
              label={t('opt.requirePlanApproval')}
              hint={t('opt.requirePlanApprovalHint')}
              checked={options.requirePlanApproval}
              onToggle={v => setOptions(o => ({ ...o, requirePlanApproval: v }))}
            />

            {(mode === 'three-layer' || options.twoLayerFinalReview !== 'off') && (
              <ToggleRow
                label={t('opt.autoIterateOnReject')}
                hint={t('opt.autoIterateOnRejectHint')}
                checked={options.autoIterateOnReject}
                onToggle={v => setOptions(o => ({ ...o, autoIterateOnReject: v }))}
              />
            )}

            <ToggleRow
              label={t('opt.allowReplan')}
              hint={t('opt.allowReplanHint')}
              checked={options.allowReplan}
              onToggle={v => setOptions(o => ({ ...o, allowReplan: v }))}
            />

            <ToggleRow
              label={t('opt.workspaceToolsEnabled')}
              hint={t('opt.workspaceToolsEnabledHint')}
              checked={options.workspaceToolsEnabled}
              onToggle={v => setOptions(o => ({ ...o, workspaceToolsEnabled: v }))}
            />

            {(mode === 'three-layer' || options.twoLayerFinalReview !== 'off') &&
              options.workspaceToolsEnabled && (
                <ToggleRow
                  label={t('opt.reviewerCanRunCommands')}
                  hint={t('opt.reviewerCanRunCommandsHint')}
                  checked={options.reviewerCanRunCommands}
                  onToggle={v => setOptions(o => ({ ...o, reviewerCanRunCommands: v }))}
                />
              )}
          </div>
        )}
      </section>
    </div>
  )
}
