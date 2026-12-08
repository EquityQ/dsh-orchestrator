import { useEffect, useMemo, useRef, useState } from 'react'
import { computeActualTotalTokens, isActiveRunStatus, summarizeRun } from '../../shared/defaults.js'
import type {
  BootstrapSnapshot,
  GateResolutionAction,
  OrchestratorSseEvent,
  RunRecord,
  RunSummary,
  StartRunInput,
} from '../../shared/types.js'
import {
  abortRun,
  deleteRun,
  fetchBootstrap,
  fetchCatalog,
  fetchRun,
  rerun,
  resolveGate,
  saveSettings,
  startRun,
  subscribeEvents,
} from '../api.js'
import type { TranslateFn } from '../i18n.js'
import {
  AlertCircleIcon,
  CheckCircleIcon,
  FileIcon,
  FolderIcon,
  OrchestratorMark,
  PlusIcon,
  RefreshIcon,
  StopIcon,
  TrashIcon,
} from '../icons.js'
import { MarkdownView } from '../markdown.js'
import { PipelineStepper } from './PipelineStepper.js'
import { SettingsPanel } from './SettingsPanel.js'
import { StageCard } from './StageCard.js'
import { TaskComposer } from './TaskComposer.js'
import { buildTokenBreakdownTooltip, formatTokens, UsageDashboard } from './UsageDashboard.js'

interface WorkbenchProps {
  t: TranslateFn
  localeActive?: string
}

function statusTone(status: RunSummary['status']): 'brand' | 'success' | 'warn' | 'error' | undefined {
  if (status === 'running' || status === 'queued') return 'brand'
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'error'
  if (status === 'awaiting_plan_approval' || status === 'awaiting_review_decision') return 'warn'
  return undefined
}

function relativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return `${diffSec}s`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`
  return new Date(ts).toLocaleDateString()
}

function upsertSummary(list: RunSummary[], summary: RunSummary): RunSummary[] {
  const filtered = list.filter(item => item.id !== summary.id)
  return [summary, ...filtered].sort((a, b) => b.updatedAt - a.updatedAt)
}

export function Workbench({ t, localeActive = 'zh' }: WorkbenchProps) {
  const [bootstrap, setBootstrap] = useState<BootstrapSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [selectedRun, setSelectedRun] = useState<RunRecord | null>(null)
  const [view, setView] = useState<'main' | 'analytics' | 'settings'>('main')
  const [settingsFocusSection, setSettingsFocusSection] = useState<'pricing' | undefined>(undefined)
  const [filter, setFilter] = useState<'all' | 'active' | 'done'>('all')
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [launchError, setLaunchError] = useState<string | null>(null)
  const [gateFeedback, setGateFeedback] = useState('')
  const [gateBusy, setGateBusy] = useState(false)

  const selectedRunIdRef = useRef<string | null>(null)
  selectedRunIdRef.current = selectedRunId

  const loadInitial = async () => {
    setLoadError(null)
    try {
      const snap = await fetchBootstrap(false)
      setBootstrap(snap)
      setRuns(snap.runs)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    void loadInitial()
  }, [])

  useEffect(() => {
    const off = subscribeEvents((event: OrchestratorSseEvent) => {
      if (event.type === 'snapshot') {
        setRuns(event.runs)
        return
      }
      if (event.type === 'catalog.updated') {
        setBootstrap(prev => (prev ? { ...prev, catalog: event.catalog } : prev))
        return
      }
      if (event.type === 'settings.updated') {
        setBootstrap(prev => (prev ? { ...prev, settings: event.settings } : prev))
        return
      }
      if (event.type === 'run.created' || event.type === 'run.updated') {
        setRuns(prev => upsertSummary(prev, summarizeRun(event.run)))
        if (selectedRunIdRef.current === event.run.id) {
          setSelectedRun(event.run)
        }
        return
      }
      if (event.type === 'run.deleted') {
        setRuns(prev => prev.filter(r => r.id !== event.runId))
        if (selectedRunIdRef.current === event.runId) {
          setSelectedRunId(null)
          setSelectedRun(null)
        }
        return
      }

      if (
        event.type === 'usage.recorded' ||
        event.type === 'chat.phase.changed' ||
        event.type === 'session.override.updated'
      ) {
        return
      }

      if (selectedRunIdRef.current !== event.runId) return

      setSelectedRun(prev => {
        if (!prev || prev.id !== event.runId) return prev
        if (event.type === 'stage.started') {
          const exists = prev.stages.some(s => s.id === event.stage.id)
          if (exists) return prev
          return { ...prev, stages: [...prev.stages, event.stage] }
        }
        if (event.type === 'stage.delta') {
          return {
            ...prev,
            stages: prev.stages.map(s =>
              s.id !== event.stageId
                ? s
                : event.channel === 'reasoning'
                  ? { ...s, reasoningText: s.reasoningText + event.delta }
                  : { ...s, outputText: s.outputText + event.delta },
            ),
          }
        }
        if (event.type === 'stage.tool.started') {
          return {
            ...prev,
            stages: prev.stages.map(s =>
              s.id !== event.stageId
                ? s
                : { ...s, toolCalls: [...s.toolCalls, event.toolCall] },
            ),
          }
        }
        if (event.type === 'stage.tool.finished') {
          return {
            ...prev,
            stages: prev.stages.map(s =>
              s.id !== event.stageId
                ? s
                : {
                    ...s,
                    toolCalls: s.toolCalls.map(tc =>
                      tc.id === event.toolCall.id ? event.toolCall : tc,
                    ),
                  },
            ),
          }
        }
        if (event.type === 'stage.completed') {
          return {
            ...prev,
            stages: prev.stages.map(s => (s.id === event.stage.id ? event.stage : s)),
          }
        }
        if (event.type === 'gate.waiting') {
          return {
            ...prev,
            status:
              event.gate.kind === 'plan_approval'
                ? 'awaiting_plan_approval'
                : 'awaiting_review_decision',
            pendingGate: event.gate,
          }
        }
        return prev
      })
    })
    return off
  }, [])

  const selectRun = async (runId: string) => {
    setView('main')
    setSelectedRunId(runId)
    setGateFeedback('')
    try {
      const full = await fetchRun(runId)
      if (selectedRunIdRef.current === runId) {
        setSelectedRun(full)
      }
    } catch {
      // Handled gracefully if deleted concurrently.
    }
  }

  const handleRefreshCatalog = async () => {
    setRefreshingCatalog(true)
    try {
      const next = await fetchCatalog(true)
      setBootstrap(prev => (prev ? { ...prev, catalog: next } : prev))
    } finally {
      setRefreshingCatalog(false)
    }
  }

  const handleLaunch = async (input: StartRunInput) => {
    setLaunching(true)
    setLaunchError(null)
    try {
      const created = await startRun(input)
      setRuns(prev => upsertSummary(prev, summarizeRun(created)))
      setSelectedRunId(created.id)
      setSelectedRun(created)
      setView('main')
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaunching(false)
    }
  }

  const handleAbort = async (runId: string) => {
    const updated = await abortRun(runId)
    setSelectedRun(updated)
  }

  const handleRerun = async (runId: string) => {
    const created = await rerun(runId)
    setRuns(prev => upsertSummary(prev, summarizeRun(created)))
    setSelectedRunId(created.id)
    setSelectedRun(created)
  }

  const handleDelete = async (runId: string) => {
    await deleteRun(runId)
    setRuns(prev => prev.filter(r => r.id !== runId))
    if (selectedRunId === runId) {
      setSelectedRunId(null)
      setSelectedRun(null)
    }
  }

  const handleGate = async (action: GateResolutionAction) => {
    if (!selectedRun) return
    setGateBusy(true)
    try {
      const updated = await resolveGate(selectedRun.id, {
        action,
        feedback: gateFeedback.trim() || undefined,
      })
      setSelectedRun(updated)
      setGateFeedback('')
    } finally {
      setGateBusy(false)
    }
  }

  const filteredRuns = useMemo(() => {
    if (filter === 'active') return runs.filter(r => isActiveRunStatus(r.status))
    if (filter === 'done') return runs.filter(r => !isActiveRunStatus(r.status))
    return runs
  }, [runs, filter])

  const jumpToStage = (stageId: string) => {
    const el = document.getElementById(`orch-stage-${stageId}`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <div className="dsh-orch-root">
      {/* Left History Rail */}
      <aside className="dsh-orch-rail">
        <div className="dsh-orch-rail-head">
          <div className="dsh-orch-brand">
            <span className="dsh-orch-brand-icon">
              <OrchestratorMark size={16} />
            </span>
            <span>{t('brand.title')}</span>
          </div>
          <button
            type="button"
            className="dsh-orch-btn dsh-orch-btn-primary"
            style={{ padding: '5px 10px', fontSize: 12 }}
            onClick={() => {
              setSelectedRunId(null)
              setSelectedRun(null)
              setView('main')
            }}
          >
            <PlusIcon size={13} />
            {t('action.newRun')}
          </button>
        </div>

        <div className="dsh-orch-nav-tabs">
          <button
            type="button"
            className="dsh-orch-chip-tab"
            data-active={view === 'main'}
            onClick={() => {
              setSettingsFocusSection(undefined)
              setView('main')
            }}
          >
            {t('nav.workbench')}
          </button>
          <button
            type="button"
            className="dsh-orch-chip-tab"
            data-active={view === 'analytics'}
            onClick={() => {
              setSettingsFocusSection(undefined)
              setView('analytics')
            }}
          >
            {t('nav.analytics')}
          </button>
          <button
            type="button"
            className="dsh-orch-chip-tab"
            data-active={view === 'settings'}
            onClick={() => {
              setSettingsFocusSection(undefined)
              setView('settings')
            }}
          >
            {t('nav.settings')}
          </button>
        </div>

        <div className="dsh-orch-rail-filters">
          {(['all', 'active', 'done'] as const).map(tab => (
            <button
              key={tab}
              type="button"
              className="dsh-orch-chip-tab"
              data-active={filter === tab}
              onClick={() => setFilter(tab)}
            >
              {tab === 'all'
                ? t('history.filterAll')
                : tab === 'active'
                  ? t('history.filterActive')
                  : t('history.filterDone')}
            </button>
          ))}
        </div>

        <div className="dsh-orch-rail-list">
          {filteredRuns.length === 0 ? (
            <div style={{ padding: '24px 12px', textAlign: 'center', color: 'var(--orch-text-3)', fontSize: 12.5 }}>
              <div style={{ fontWeight: 500, color: 'var(--orch-text-2)', marginBottom: 4 }}>
                {t('history.empty')}
              </div>
              <div>{t('history.emptyHint')}</div>
            </div>
          ) : (
            filteredRuns.map(item => {
              const active = isActiveRunStatus(item.status)
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  className="dsh-orch-run-item"
                  data-selected={view === 'main' && selectedRunId === item.id}
                  onClick={() => void selectRun(item.id)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') void selectRun(item.id)
                  }}
                >
                  <div className="dsh-orch-run-item-top">
                    <span className="dsh-orch-run-title">{item.title}</span>
                    {!active && (
                      <button
                        type="button"
                        className="dsh-orch-btn-ghost"
                        style={{ padding: 2 }}
                        title={t('action.delete')}
                        onClick={e => {
                          e.stopPropagation()
                          void handleDelete(item.id)
                        }}
                      >
                        <TrashIcon size={12} />
                      </button>
                    )}
                  </div>
                  <div className="dsh-orch-run-meta">
                    <span className="dsh-orch-badge" data-tone={statusTone(item.status)}>
                      {item.status === 'running' && <span className="dsh-orch-pulse-dot" />}
                      {t(`status.${item.status}`)}
                    </span>
                    <span>{item.mode === 'two-layer' ? '2L' : '3L'}</span>
                    <span style={{ marginLeft: 'auto' }}>{relativeTime(item.updatedAt)}</span>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="dsh-orch-main">
        {loadError ? (
          <div className="dsh-orch-container">
            <div className="dsh-orch-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ color: 'var(--orch-error)' }}>{loadError}</span>
              <button type="button" className="dsh-orch-btn" onClick={() => void loadInitial()}>
                <RefreshIcon size={13} />
                {t('settings.retry')}
              </button>
            </div>
          </div>
        ) : !bootstrap ? (
          <div className="dsh-orch-container" style={{ color: 'var(--orch-text-3)' }}>
            Loading Orchestrator…
          </div>
        ) : view === 'analytics' ? (
          <div className="dsh-orch-container">
            <UsageDashboard
              t={t}
              localeActive={localeActive}
              onOpenPricing={() => {
                setSettingsFocusSection('pricing')
                setView('settings')
              }}
            />
          </div>
        ) : view === 'settings' ? (
          <div className="dsh-orch-container">
            <div>
              <button
                type="button"
                className="dsh-orch-btn"
                onClick={() => {
                  setSettingsFocusSection(undefined)
                  setView('main')
                }}
              >
                ← {t('brand.title')}
              </button>
            </div>
            <SettingsPanel
              t={t}
              localeActive={localeActive}
              initialBootstrap={bootstrap}
              focusSection={settingsFocusSection}
              onSaved={saved => {
                setBootstrap(prev => (prev ? { ...prev, settings: saved } : prev))
                void fetchBootstrap(false).then(snap => setBootstrap(snap)).catch(() => {})
              }}
            />
          </div>
        ) : !selectedRun ? (
          <TaskComposer
            catalog={bootstrap.catalog}
            settings={bootstrap.settings}
            chatBridge={bootstrap.chatBridge}
            localeActive={localeActive}
            workspaces={bootstrap.workspaces}
            defaultWorkspacePath={bootstrap.defaultWorkspacePath}
            refreshingCatalog={refreshingCatalog}
            launching={launching}
            error={launchError}
            onRefreshCatalog={() => void handleRefreshCatalog()}
            onLaunch={input => void handleLaunch(input)}
            onSyncToChat={async partial => {
              await saveSettings({
                ...bootstrap.settings,
                ...partial,
              })
              const refreshed = await fetchBootstrap(false)
              setBootstrap(refreshed)
            }}
            onOpenSettings={() => setView('settings')}
            t={t}
          />
        ) : (
          <div className="dsh-orch-container">
            {/* Run Header */}
            <div className="dsh-orch-header-row">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                  <span className="dsh-orch-badge" data-tone={statusTone(selectedRun.status)}>
                    {selectedRun.status === 'running' && <span className="dsh-orch-pulse-dot" />}
                    {t(`status.${selectedRun.status}`)}
                  </span>
                  <span className="dsh-orch-badge">
                    {selectedRun.mode === 'two-layer'
                      ? t('mode.twoLayer.name')
                      : t('mode.threeLayer.name')}
                  </span>
                  {selectedRun.finalVerdict && (
                    <span
                      className="dsh-orch-badge"
                      data-tone={
                        selectedRun.finalVerdict === 'APPROVE'
                          ? 'success'
                          : selectedRun.finalVerdict === 'NEEDS_REPLAN'
                            ? 'error'
                            : 'warn'
                      }
                    >
                      {t(`verdict.${selectedRun.finalVerdict}`)}
                    </span>
                  )}
                  {selectedRun.reviewSkippedReason && (
                    <span
                      className="dsh-orch-badge"
                      data-tone="success"
                      title={selectedRun.reviewSkippedReason}
                    >
                      {t('stage.fastTrackedBadge')}
                    </span>
                  )}
                  <span
                    className="dsh-orch-badge"
                    style={{ fontFamily: 'var(--orch-mono)' }}
                    title={buildTokenBreakdownTooltip(t, selectedRun.totalUsage)}
                  >
                    {t('deliverable.totalTokens', {
                      tokens: formatTokens(computeActualTotalTokens(selectedRun.totalUsage)),
                    })}
                  </span>
                </div>
                <h1 className="dsh-orch-h1" style={{ fontSize: 19 }}>{selectedRun.title}</h1>
                {selectedRun.workspacePath && (
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      marginTop: 5,
                      fontSize: 12,
                      color: 'var(--orch-text-3)',
                      fontFamily: 'var(--orch-mono)',
                    }}
                  >
                    <FolderIcon size={12} />
                    {selectedRun.workspacePath}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {isActiveRunStatus(selectedRun.status) ? (
                  <button
                    type="button"
                    className="dsh-orch-btn dsh-orch-btn-danger"
                    onClick={() => void handleAbort(selectedRun.id)}
                  >
                    <StopIcon size={12} />
                    {t('action.abort')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="dsh-orch-btn"
                    onClick={() => void handleRerun(selectedRun.id)}
                  >
                    <RefreshIcon size={13} />
                    {t('action.rerun')}
                  </button>
                )}
              </div>
            </div>

            <PipelineStepper run={selectedRun} onJumpToStage={jumpToStage} t={t} />

            {/* Original Task Prompt */}
            <div className="dsh-orch-card" style={{ padding: '12px 16px', background: 'var(--orch-surface)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--orch-text-3)', marginBottom: 4 }}>
                {t('composer.promptLabel')}
              </div>
              <div style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{selectedRun.prompt}</div>
            </div>

            {/* Human Approval / Decision Gate */}
            {selectedRun.pendingGate && (
              <div className="dsh-orch-gate-banner">
                <div style={{ fontWeight: 600, fontSize: 14 }}>
                  {selectedRun.pendingGate.kind === 'plan_approval'
                    ? t('gate.title.plan')
                    : t('gate.title.review')}
                </div>
                <div style={{ fontSize: 13, color: 'var(--orch-text-2)' }}>
                  {selectedRun.pendingGate.message}
                </div>
                <input
                  type="text"
                  className="dsh-orch-input"
                  value={gateFeedback}
                  onChange={e => setGateFeedback(e.target.value)}
                  placeholder={t('gate.feedbackPlaceholder')}
                />
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {selectedRun.pendingGate.kind === 'plan_approval' ? (
                    <>
                      <button
                        type="button"
                        className="dsh-orch-btn dsh-orch-btn-primary"
                        disabled={gateBusy}
                        onClick={() => void handleGate('approve')}
                      >
                        {t('action.approve')}
                      </button>
                      <button
                        type="button"
                        className="dsh-orch-btn"
                        disabled={gateBusy}
                        onClick={() => void handleGate('revise')}
                      >
                        {t('action.revisePlan')}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="dsh-orch-btn dsh-orch-btn-primary"
                        disabled={gateBusy}
                        onClick={() => void handleGate('revise')}
                      >
                        {t('action.reviseExec')}
                      </button>
                      <button
                        type="button"
                        className="dsh-orch-btn"
                        disabled={gateBusy}
                        onClick={() => void handleGate('replan')}
                      >
                        {t('action.replan')}
                      </button>
                      <button
                        type="button"
                        className="dsh-orch-btn"
                        disabled={gateBusy}
                        onClick={() => void handleGate('accept')}
                      >
                        {t('action.acceptAsIs')}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="dsh-orch-btn dsh-orch-btn-danger"
                    disabled={gateBusy}
                    onClick={() => void handleGate('abort')}
                  >
                    {t('action.cancel')}
                  </button>
                </div>
              </div>
            )}

            {/* Stage Timeline */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {selectedRun.stages.map(stage => (
                <StageCard key={stage.id} stage={stage} t={t} />
              ))}
            </div>

            {/* Final Deliverable Summary */}
            {selectedRun.status === 'completed' && (
              <section
                className="dsh-orch-card"
                style={{
                  borderColor: 'color-mix(in srgb, var(--orch-success) 35%, transparent)',
                  background: 'color-mix(in srgb, var(--orch-success) 4%, var(--orch-card))',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
                    <CheckCircleIcon size={16} style={{ color: 'var(--orch-success)' }} />
                    <span>{t('deliverable.title')}</span>
                  </div>
                  {selectedRun.finalVerdict && (
                    <span
                      className="dsh-orch-badge"
                      data-tone={selectedRun.finalVerdict === 'APPROVE' ? 'success' : 'warn'}
                    >
                      {t(`verdict.${selectedRun.finalVerdict}`)}
                    </span>
                  )}
                  {selectedRun.reviewSkippedReason && (
                    <span
                      className="dsh-orch-badge"
                      data-tone="success"
                      title={selectedRun.reviewSkippedReason}
                    >
                      {t('stage.fastTrackedBadge')} · {selectedRun.reviewSkippedReason}
                    </span>
                  )}
                </div>

                {selectedRun.modifiedFiles.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--orch-text-2)' }}>
                      {t('deliverable.modifiedFiles', { count: selectedRun.modifiedFiles.length })}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {selectedRun.modifiedFiles.map(file => (
                        <span
                          key={file}
                          className="dsh-orch-badge"
                          style={{ fontFamily: 'var(--orch-mono)' }}
                        >
                          <FileIcon size={11} />
                          {file}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {selectedRun.finalSummary && <MarkdownView text={selectedRun.finalSummary} />}
              </section>
            )}

            {selectedRun.status === 'failed' && selectedRun.error && (
              <section
                className="dsh-orch-card"
                style={{
                  borderColor: 'color-mix(in srgb, var(--orch-error) 40%, transparent)',
                  background: 'color-mix(in srgb, var(--orch-error) 6%, var(--orch-card))',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  color: 'var(--orch-error)',
                }}
              >
                <AlertCircleIcon size={16} />
                <span>{selectedRun.error}</span>
              </section>
            )}
          </div>
        )}
      </main>
    </div>
  )
}
