import { Fragment, useEffect, useState } from 'react'
import { formatCost } from '../../shared/pricing.js'
import {
  BUILTIN_PROMPT_TEMPLATES,
  getPromptTemplatePreset,
} from '../../shared/prompt-templates.js'
import type { SessionUsageReport } from '../../shared/types.js'
import { setSessionOverride } from '../api.js'
import type { TranslateFn } from '../i18n.js'
import { OrchestratorMark } from '../icons.js'
import { sessionUsageStore } from '../session-store.js'
import {
  buildTokenBreakdownTooltip,
  formatDurationCompact,
  formatTokens,
  UsageDashboard,
} from './UsageDashboard.js'

function useSessionUsage(sessionId?: string): SessionUsageReport | undefined {
  const [report, setReport] = useState<SessionUsageReport | undefined>(() =>
    sessionId ? sessionUsageStore.getSnapshot(sessionId) : undefined,
  )

  useEffect(() => {
    if (!sessionId) {
      setReport(undefined)
      return
    }
    setReport(sessionUsageStore.getSnapshot(sessionId))
    return sessionUsageStore.subscribeSession(sessionId, () => {
      setReport(sessionUsageStore.getSnapshot(sessionId))
    })
  }, [sessionId])

  return report
}

export function TurnAttributionStrip({
  sessionId,
  turn,
  onInspect,
  t,
}: {
  sessionId?: string
  turn?: number
  onInspect: () => void
  t: TranslateFn
}) {
  const report = useSessionUsage(sessionId)
  if (!sessionId || !turn || !report) return null

  const turnRec = report.turns.find(tr => tr.turn === turn)
  if (!turnRec || turnRec.steps.length === 0) return null

  const roleShort = (step: { role: string; phase: string }) =>
    step.phase === 'final_review'
      ? 'P✓'
      : step.role === 'planner'
        ? 'P'
        : step.role === 'executor'
          ? 'E'
          : 'R'

  return (
    <div className="dsh-orch-turn-strip">
      <span className="dsh-orch-badge" data-tone={turnRec.mode === 'three-layer' ? 'brand' : undefined}>
        <OrchestratorMark size={11} />
        {turnRec.mode === 'two-layer' ? t('chat.twoLayerChip') : t('chat.threeLayerChip')}
      </span>

      {turnRec.steps.map((step, idx) => (
        <Fragment key={step.id}>
          {idx > 0 && <span style={{ opacity: 0.45 }}>→</span>}
          <span
            className="dsh-orch-turn-strip-pill"
            title={buildTokenBreakdownTooltip(t, step)}
          >
            <strong>{roleShort(step)}</strong>
            <span>{step.model}</span>
            <span style={{ opacity: 0.65 }}>{formatTokens(step.totalTokens)}</span>
          </span>
        </Fragment>
      ))}

      {turnRec.verdict && (
        <span
          className="dsh-orch-badge"
          data-tone={turnRec.verdict === 'APPROVE' ? 'success' : 'warn'}
        >
          {t(`verdict.${turnRec.verdict}`)}
          {turnRec.score !== undefined ? ` ${turnRec.score}` : ''}
        </span>
      )}

      <span
        style={{ fontFamily: 'var(--orch-mono)', marginLeft: 'auto' }}
        title={buildTokenBreakdownTooltip(t, turnRec)}
      >
        {formatTokens(turnRec.totalTokens)}
        {turnRec.pricedSteps > 0
          ? ` · ${formatCost(turnRec.estimatedCost, turnRec.costCurrency, true)}`
          : ''}
        {` · ${formatDurationCompact(turnRec.totalDurationMs)}`}
      </span>

      <button
        type="button"
        onClick={onInspect}
        style={{
          border: 'none',
          background: 'transparent',
          color: 'var(--dsw-alias-brand-primary, #3b6ff5)',
          fontSize: 11.5,
          fontWeight: 550,
          cursor: 'pointer',
          padding: '0 2px',
        }}
      >
        {t('usage.turnDetails')} ↗
      </button>
    </div>
  )
}

export function SessionHeaderPill({
  sessionId,
  localeActive = 'zh',
  onOpenSidebar,
  t,
}: {
  sessionId?: string
  localeActive?: string
  onOpenSidebar: () => void
  t: TranslateFn
}) {
  const report = useSessionUsage(sessionId)
  if (!sessionId || !report) return null
  const active = report.activeState
  const hasHistory = report.totals.calls > 0
  const override = report.override
  if (!active && !hasHistory && !override) return null

  const lang: 'zh' | 'en' = localeActive.startsWith('en') ? 'en' : 'zh'
  const isRunning = Boolean(active && active.phase !== 'done')
  const overrideTemplateName = override?.promptTemplateId
    ? getPromptTemplatePreset(override.promptTemplateId).name[lang]
    : undefined

  let label: string
  if (isRunning && active) {
    label = `${t(`phase.${active.phase}`)}${active.activeModel ? ` · ${active.activeModel}` : ''}`
  } else if (overrideTemplateName) {
    label = `${overrideTemplateName}${report.totals.pricedCalls > 0 ? ` · ${formatCost(report.totals.estimatedCost, report.totals.costCurrency, true)}` : ''}`
  } else {
    const costSuffix =
      report.totals.pricedCalls > 0
        ? ` · ${formatCost(report.totals.estimatedCost, report.totals.costCurrency, true)}`
        : ''
    label = `Orchestrator · ${formatTokens(report.totals.totalTokens)}${costSuffix}`
  }

  return (
    <button type="button" className="dsh-orch-header-pill" onClick={onOpenSidebar}>
      {isRunning ? (
        <span className="dsh-orch-pulse-dot" />
      ) : (
        <OrchestratorMark size={12} />
      )}
      <span>{label}</span>
    </button>
  )
}

export function ModelPickerOrchestratorOptions({
  sessionId,
  locked = false,
  dismiss,
  reportFailure,
  onOpenSettings,
  localeActive = 'zh',
  t,
}: {
  sessionId?: string
  locked?: boolean
  dismiss?: () => void
  reportFailure?: (message: string) => void
  onOpenSettings: () => void
  localeActive?: string
  t: TranslateFn
}) {
  const report = useSessionUsage(sessionId)
  const [saving, setSaving] = useState(false)
  const [extraOpen, setExtraOpen] = useState(false)
  const [extraDraft, setExtraDraft] = useState('')
  const lang: 'zh' | 'en' = localeActive.startsWith('en') ? 'en' : 'zh'

  const activeTemplateId = report?.override?.promptTemplateId ?? ''
  const activeExtra = report?.override?.extraInstruction ?? ''
  const hasOverride = Boolean(activeTemplateId || activeExtra)

  useEffect(() => {
    if (!extraOpen) {
      setExtraDraft(activeExtra)
    }
  }, [activeExtra, extraOpen])

  const applyPatch = async (patch: { promptTemplateId?: string | null; extraInstruction?: string | null }) => {
    if (!sessionId || locked || saving) return
    setSaving(true)
    try {
      const res = await setSessionOverride(sessionId, patch)
      sessionUsageStore.setLocalOverride(sessionId, res.override)
    } catch (err) {
      reportFailure?.(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="dsh-orch-picker-panel">
      <div className="dsh-orch-picker-head">
        <span>{t('override.pickerTitle')}</span>
        {hasOverride && sessionId && (
          <span className="dsh-orch-badge" data-tone="warn">
            {t('override.activeBadge')}
          </span>
        )}
      </div>

      {!sessionId ? (
        <div style={{ padding: '0 4px 2px', fontSize: 11, color: 'var(--orch-text-3)', lineHeight: 1.4 }}>
          {t('override.noSessionHint')}
        </div>
      ) : (
        <>
          <div className="dsh-orch-picker-pills">
            <button
              type="button"
              className="dsh-orch-picker-pill"
              data-active={!activeTemplateId}
              disabled={locked || saving}
              onClick={e => {
                e.stopPropagation()
                void applyPatch({ promptTemplateId: null })
              }}
            >
              {t('override.followGlobal')}
            </button>
            {BUILTIN_PROMPT_TEMPLATES.map(preset => {
              const selected = activeTemplateId === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="dsh-orch-picker-pill"
                  data-active={selected}
                  disabled={locked || saving}
                  onClick={e => {
                    e.stopPropagation()
                    void applyPatch({ promptTemplateId: preset.id })
                  }}
                >
                  {preset.name[lang]}
                </button>
              )
            })}
          </div>

          <div className="dsh-orch-picker-extra">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <button
                type="button"
                className="dsh-orch-picker-extra-toggle"
                onClick={e => {
                  e.stopPropagation()
                  setExtraDraft(activeExtra)
                  setExtraOpen(v => !v)
                }}
              >
                {extraOpen ? '▾ ' : '▸ '}
                {t('override.extraToggle')}
                {!extraOpen && activeExtra ? ` · ${activeExtra.slice(0, 18)}${activeExtra.length > 18 ? '…' : ''}` : ''}
              </button>
              {hasOverride && (
                <button
                  type="button"
                  className="dsh-orch-picker-extra-toggle"
                  disabled={locked || saving}
                  onClick={e => {
                    e.stopPropagation()
                    setExtraDraft('')
                    setExtraOpen(false)
                    void applyPatch({ promptTemplateId: null, extraInstruction: null })
                  }}
                >
                  {t('override.clearOverride')}
                </button>
              )}
            </div>

            {extraOpen && (
              <div
                style={{ display: 'flex', alignItems: 'center', gap: 5 }}
                onClick={e => e.stopPropagation()}
                onMouseDown={e => e.stopPropagation()}
              >
                <input
                  type="text"
                  className="dsh-orch-input"
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  value={extraDraft}
                  placeholder={t('override.extraPlaceholder')}
                  disabled={locked || saving}
                  onChange={e => setExtraDraft(e.target.value)}
                  onKeyDown={e => {
                    e.stopPropagation()
                    if (e.key === 'Enter') {
                      void applyPatch({ extraInstruction: extraDraft.trim() || null })
                    }
                  }}
                />
                <button
                  type="button"
                  className="dsh-orch-pill-btn"
                  data-active="true"
                  disabled={locked || saving}
                  onClick={e => {
                    e.stopPropagation()
                    void applyPatch({ extraInstruction: extraDraft.trim() || null })
                  }}
                >
                  {t('override.saveExtra')}
                </button>
              </div>
            )}
          </div>
        </>
      )}

      <button
        type="button"
        role="menuitem"
        className="dsh-orch-picker-shortcut"
        onClick={() => {
          dismiss?.()
          onOpenSettings()
        }}
      >
        <OrchestratorMark size={14} />
        <span>{t('chat.modelPickerShortcut')}</span>
      </button>
    </div>
  )
}

export function SessionSidebarPanel({
  sessionId,
  localeActive = 'zh',
  t,
}: {
  sessionId?: string
  localeActive?: string
  t: TranslateFn
}) {
  const [tab, setTab] = useState<'turns' | 'timeline'>('turns')
  const [resetBusy, setResetBusy] = useState(false)
  const report = useSessionUsage(sessionId)
  const lang: 'zh' | 'en' = localeActive.startsWith('en') ? 'en' : 'zh'

  const handleResetOverride = async () => {
    if (!sessionId || resetBusy) return
    setResetBusy(true)
    try {
      const res = await setSessionOverride(sessionId, {
        promptTemplateId: null,
        extraInstruction: null,
      })
      sessionUsageStore.setLocalOverride(sessionId, res.override)
    } finally {
      setResetBusy(false)
    }
  }

  return (
    <div className="dsh-orch-sidebar-pane">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 650, fontSize: 13.5 }}>
          <OrchestratorMark size={15} style={{ color: 'var(--dsw-alias-brand-primary, #3b6ff5)' }} />
          <span>{t('sidebar.tabTitle')}</span>
        </div>
        <div className="dsh-orch-effort-row">
          <button
            type="button"
            className="dsh-orch-pill-btn"
            data-active={tab === 'turns'}
            onClick={() => setTab('turns')}
          >
            {t('sidebar.tabTurns')}
          </button>
          <button
            type="button"
            className="dsh-orch-pill-btn"
            data-active={tab === 'timeline'}
            onClick={() => setTab('timeline')}
          >
            {t('sidebar.tabTimeline')}
          </button>
        </div>
      </div>

      {sessionId && report?.override && (
        <div className="dsh-orch-override-banner">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600 }}>
              {t('override.sidebarBanner')}
            </span>
            <button
              type="button"
              className="dsh-orch-pill-btn"
              disabled={resetBusy}
              onClick={() => void handleResetOverride()}
            >
              {t('override.resetToDefault')}
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
            <span className="dsh-orch-badge" data-tone="warn">
              {report.override.promptTemplateId
                ? getPromptTemplatePreset(report.override.promptTemplateId).name[lang]
                : t('override.followGlobal')}
            </span>
            {report.override.extraInstruction && (
              <span style={{ fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                {report.override.extraInstruction}
              </span>
            )}
          </div>
        </div>
      )}

      {tab === 'timeline' ? (
        <UsageDashboard
          t={t}
          localeActive={localeActive}
          sessionId={sessionId}
          compact
          initialScope={sessionId ? 'session' : 'global'}
        />
      ) : !report || (report.turns.length === 0 && !report.activeState) ? (
        <div
          className="dsh-orch-card"
          style={{ textAlign: 'center', padding: '24px 16px', color: 'var(--orch-text-3)' }}
        >
          <div style={{ fontWeight: 600, color: 'var(--orch-text-2)', marginBottom: 6 }}>
            {t('sidebar.emptySession')}
          </div>
          <div style={{ fontSize: 12 }}>{t('sidebar.emptySessionHint')}</div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {report.activeState && report.activeState.phase !== 'done' && (
            <div className="dsh-orch-bridge-banner" style={{ padding: '10px 12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
                <span className="dsh-orch-pulse-dot" />
                <span>{t(`phase.${report.activeState.phase}`)}</span>
                <span className="dsh-orch-badge">
                  R{report.activeState.round}/{report.activeState.maxReviewRounds}
                </span>
              </div>
              {report.activeState.activeModel && (
                <div style={{ fontFamily: 'var(--orch-mono)', fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                  {report.activeState.activeProvider}/{report.activeState.activeModel}
                </div>
              )}
            </div>
          )}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))',
              gap: 8,
            }}
          >
            <div
              className="dsh-orch-kpi-card"
              style={{ padding: '10px 12px' }}
              title={buildTokenBreakdownTooltip(t, report.totals)}
            >
              <div style={{ fontSize: 11, color: 'var(--orch-text-3)' }}>{t('usage.kpiTokens')}</div>
              <div style={{ fontSize: 16, fontWeight: 650, fontFamily: 'var(--orch-mono)' }}>
                {formatTokens(report.totals.totalTokens)}
              </div>
              {report.totals.cacheReadTokens + report.totals.cacheWriteTokens > 0 && (
                <div style={{ fontSize: 10.5, color: 'var(--orch-text-3)' }}>
                  {t('usage.cachedInline', {
                    cache: formatTokens(
                      report.totals.cacheReadTokens + report.totals.cacheWriteTokens,
                    ),
                  })}
                </div>
              )}
            </div>
            <div className="dsh-orch-kpi-card" style={{ padding: '10px 12px' }}>
              <div style={{ fontSize: 11, color: 'var(--orch-text-3)' }}>{t('usage.kpiCalls')}</div>
              <div style={{ fontSize: 16, fontWeight: 650, fontFamily: 'var(--orch-mono)' }}>
                {report.totals.calls}
              </div>
            </div>
            {report.totals.pricedCalls > 0 && (
              <div className="dsh-orch-kpi-card" style={{ padding: '10px 12px' }}>
                <div style={{ fontSize: 11, color: 'var(--orch-text-3)' }}>{t('usage.kpiCost')}</div>
                <div style={{ fontSize: 16, fontWeight: 650, fontFamily: 'var(--orch-mono)', color: 'var(--orch-brand)' }}>
                  {formatCost(report.totals.estimatedCost, report.totals.costCurrency, true)}
                </div>
              </div>
            )}
          </div>

          {[...report.turns].reverse().map(turn => (
            <div key={turn.key} className="dsh-orch-card" style={{ padding: '11px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="dsh-orch-badge" data-tone="brand">
                    {turn.mode === 'two-layer' ? '2L' : '3L'}
                  </span>
                  <span className="dsh-orch-badge">{t('usage.turnLabel', { turn: turn.turn })}</span>
                </div>
                <span
                  style={{ fontFamily: 'var(--orch-mono)', fontSize: 11, color: 'var(--orch-text-3)' }}
                  title={buildTokenBreakdownTooltip(t, turn)}
                >
                  {formatTokens(turn.totalTokens)}
                  {turn.pricedSteps > 0
                    ? ` · ${formatCost(turn.estimatedCost, turn.costCurrency, true)}`
                    : ''}
                  {` · ${formatDurationCompact(turn.totalDurationMs)}`}
                </span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--orch-text-2)' }}>{turn.promptPreview}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {turn.steps.map(step => (
                  <div
                    key={step.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      fontSize: 11.5,
                      padding: '4px 8px',
                      borderRadius: 6,
                      background: 'var(--orch-surface)',
                      border: '1px solid var(--orch-border)',
                    }}
                  >
                    <span>
                      <strong>
                        R{step.round} ·{' '}
                        {step.phase === 'final_review'
                          ? t('stage.finalReviewBadge')
                          : t(`role.${step.role}`)}
                      </strong>
                      {' · '}
                      <span style={{ fontFamily: 'var(--orch-mono)' }}>
                        {step.provider}/{step.model}
                      </span>
                    </span>
                    <span
                      style={{ fontFamily: 'var(--orch-mono)', color: 'var(--orch-text-3)' }}
                      title={buildTokenBreakdownTooltip(t, step)}
                    >
                      {step.costMatched
                        ? `${formatCost(step.estimatedCost, step.costCurrency, true)} · `
                        : ''}
                      {formatTokens(step.totalTokens)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
