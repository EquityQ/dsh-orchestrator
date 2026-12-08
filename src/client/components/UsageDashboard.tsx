import { useCallback, useEffect, useState } from 'react'
import { computeActualTotalTokens, computeTotalInputTokens } from '../../shared/defaults.js'
import { formatCost } from '../../shared/pricing.js'
import type {
  OrchestrationMode,
  StageRole,
  TurnAttributionRecord,
  UsageAnalyticsReport,
  UsageRecordSource,
  UsageTimeRangePreset,
} from '../../shared/types.js'
import { clearUsageLedger, fetchUsageAnalytics } from '../api.js'
import type { TranslateFn } from '../i18n.js'
import { ChevronIcon, RefreshIcon, SlidersIcon, TrashIcon } from '../icons.js'
import { sessionUsageStore } from '../session-store.js'

interface UsageDashboardProps {
  t: TranslateFn
  localeActive?: string
  sessionId?: string
  compact?: boolean
  initialScope?: 'session' | 'global'
  onOpenPricing?: () => void
}

export function formatTokens(n: number): string {
  const safe = Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`
  return String(safe)
}

export function buildTokenBreakdownTooltip(
  t: TranslateFn,
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens?: number
    totalTokens?: number
  },
): string {
  const cacheWrite = usage.cacheWriteTokens ?? 0
  return t('usage.tokenBreakdownTooltip', {
    total: computeActualTotalTokens(usage),
    uncachedIn: usage.inputTokens,
    cacheRead: usage.cacheReadTokens,
    cacheWrite,
    out: usage.outputTokens,
  })
}

export function formatDurationCompact(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

function dateInputToBounds(fromDate: string, toDate: string): { from?: number; to?: number } {
  const from = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : undefined
  const to = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : undefined
  return {
    ...(from !== undefined && Number.isFinite(from) ? { from } : {}),
    ...(to !== undefined && Number.isFinite(to) ? { to } : {}),
  }
}

function downloadBlob(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function csvCell(val: unknown): string {
  const str = String(val ?? '')
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function TimelineChart({
  report,
  t,
}: {
  report: UsageAnalyticsReport
  t: TranslateFn
}) {
  if (report.timeline.length === 0) return null
  const buckets = report.timeline
  const maxTotal = Math.max(1, ...buckets.map(b => b.totalTokens))
  const width = Math.max(320, buckets.length * 36)
  const height = 112
  const chartH = 84

  return (
    <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <span style={{ fontWeight: 600, fontSize: 13 }}>{t('usage.timelineTitle')}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 11.5, color: 'var(--orch-text-2)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: '#5b6ef5' }} />
            {t('role.planner')}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: '#0ea57a' }} />
            {t('role.executor')}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: '#8b5cf6' }} />
            {t('role.reviewer')}
          </span>
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          style={{ width: '100%', minWidth: Math.min(width, 420), height: 116, display: 'block' }}
        >
          {buckets.map((b, idx) => {
            const colW = width / buckets.length
            const barW = Math.min(24, Math.max(8, colW * 0.56))
            const x = idx * colW + (colW - barW) / 2
            const pH = (b.byRole.planner / maxTotal) * chartH
            const eH = (b.byRole.executor / maxTotal) * chartH
            const rH = (b.byRole.reviewer / maxTotal) * chartH
            const yR = chartH - rH
            const yE = yR - eH
            const yP = yE - pH
            const showLabel =
              buckets.length <= 12 || idx % Math.ceil(buckets.length / 10) === 0 || idx === buckets.length - 1

            return (
              <g key={b.bucket}>
                <title>
                  {`${b.bucket}: ${b.totalTokens} tokens (In:${b.totalInputTokens ?? computeTotalInputTokens(b)}, Cache:${(b.cacheReadTokens ?? 0) + (b.cacheWriteTokens ?? 0)}, Out:${b.outputTokens}, ${b.calls} calls) · P:${b.byRole.planner} E:${b.byRole.executor} R:${b.byRole.reviewer}`}
                </title>
                {rH > 0 && <rect x={x} y={yR} width={barW} height={rH} rx={2} fill="#8b5cf6" opacity={0.88} />}
                {eH > 0 && <rect x={x} y={yE} width={barW} height={eH} rx={2} fill="#0ea57a" opacity={0.88} />}
                {pH > 0 && <rect x={x} y={yP} width={barW} height={pH} rx={2} fill="#5b6ef5" opacity={0.88} />}
                {showLabel && (
                  <text
                    x={x + barW / 2}
                    y={height - 6}
                    textAnchor="middle"
                    fontSize="10"
                    fill="currentColor"
                    opacity={0.55}
                  >
                    {b.label}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

function TurnRow({
  turn,
  defaultExpanded,
  t,
}: {
  turn: TurnAttributionRecord
  defaultExpanded: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(defaultExpanded)

  return (
    <div
      style={{
        border: '1px solid var(--orch-border)',
        borderRadius: 9,
        background: 'var(--orch-surface)',
        overflow: 'hidden',
      }}
    >
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        style={{
          width: '100%',
          border: 'none',
          background: 'transparent',
          color: 'var(--orch-text)',
          padding: '9px 12px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          cursor: 'pointer',
          textAlign: 'left',
          fontFamily: 'inherit',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <ChevronIcon size={13} rotated={open} />
          <span className="dsh-orch-badge" data-tone={turn.mode === 'three-layer' ? 'brand' : undefined}>
            {turn.mode === 'two-layer' ? '2L' : '3L'}
          </span>
          <span className="dsh-orch-badge">{t('usage.turnLabel', { turn: turn.turn })}</span>
          <span
            style={{
              fontSize: 12.5,
              fontWeight: 500,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {turn.promptPreview}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, fontSize: 11.5, color: 'var(--orch-text-3)', fontVariantNumeric: 'tabular-nums' }}>
          {turn.verdict && (
            <span
              className="dsh-orch-badge"
              data-tone={
                turn.verdict === 'APPROVE'
                  ? 'success'
                  : turn.verdict === 'NEEDS_REPLAN'
                    ? 'error'
                    : 'warn'
              }
            >
              {t(`verdict.${turn.verdict}`)}
              {turn.score !== undefined ? ` ${turn.score}` : ''}
            </span>
          )}
          {turn.pricedSteps > 0 && (
            <span
              className="dsh-orch-badge"
              data-tone="brand"
              style={{ fontFamily: 'var(--orch-mono)' }}
            >
              {formatCost(turn.estimatedCost, turn.costCurrency, true)}
            </span>
          )}
          <span
            style={{ fontFamily: 'var(--orch-mono)' }}
            title={buildTokenBreakdownTooltip(t, turn)}
          >
            {formatTokens(turn.totalTokens)} tok
          </span>
          <span>{formatDurationCompact(turn.totalDurationMs)}</span>
        </div>
      </button>

      {open && (
        <div
          style={{
            borderTop: '1px solid var(--orch-border)',
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            background: 'var(--orch-card)',
          }}
        >
          {turn.steps.map(step => {
            const stepTotalIn = step.totalInputTokens ?? computeTotalInputTokens(step)
            const stepCache = step.cacheReadTokens + (step.cacheWriteTokens ?? 0)
            return (
              <div
                key={step.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: 12,
                  padding: '5px 8px',
                  borderRadius: 7,
                  background: 'var(--orch-surface)',
                  border: '1px solid var(--orch-border)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <span className="dsh-orch-badge">R{step.round}</span>
                  <span style={{ fontWeight: 600 }}>{t(`role.${step.role}`)}</span>
                  <span style={{ fontFamily: 'var(--orch-mono)', fontSize: 11.5 }}>
                    {step.provider}/{step.model}
                    {step.reasoningEffort ? ` · ${step.reasoningEffort}` : ''}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontFamily: 'var(--orch-mono)', fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                  {step.costMatched && (
                    <span style={{ color: 'var(--orch-brand)', fontWeight: 550 }}>
                      {formatCost(step.estimatedCost, step.costCurrency, true)}
                    </span>
                  )}
                  <span title={buildTokenBreakdownTooltip(t, step)}>
                    {formatTokens(stepTotalIn)}↑
                    {stepCache > 0 && (
                      <span style={{ color: 'var(--orch-text-3)', marginLeft: 3 }}>
                        ({t('usage.cachedInline', { cache: formatTokens(stepCache) })})
                      </span>
                    )}
                    {' / '}
                    {formatTokens(step.outputTokens)}↓ · {formatTokens(step.totalTokens)}
                  </span>
                  <span>{formatDurationCompact(step.durationMs)}</span>
                  {step.verdict && (
                    <span
                      className="dsh-orch-badge"
                      data-tone={step.verdict === 'APPROVE' ? 'success' : 'warn'}
                    >
                      {step.verdict}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function UsageDashboard({
  t,
  sessionId,
  compact = false,
  initialScope,
  onOpenPricing,
}: UsageDashboardProps) {
  const [scope, setScope] = useState<'session' | 'global'>(
    initialScope ?? (sessionId ? 'session' : 'global'),
  )
  const [range, setRange] = useState<UsageTimeRangePreset>('7d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [modeFilter, setModeFilter] = useState<'all' | OrchestrationMode>('all')
  const [sourceFilter, setSourceFilter] = useState<'all' | UsageRecordSource>('all')
  const [search, setSearch] = useState('')
  const [report, setReport] = useState<UsageAnalyticsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const customBounds = range === 'custom' ? dateInputToBounds(customFrom, customTo) : {}
      const data = await fetchUsageAnalytics({
        range,
        ...customBounds,
        mode: modeFilter,
        source: sourceFilter,
        ...(scope === 'session' && sessionId ? { sessionId } : {}),
        ...(search.trim() ? { search: search.trim() } : {}),
      })
      setReport(data)
    } finally {
      setLoading(false)
    }
  }, [range, customFrom, customTo, modeFilter, sourceFilter, scope, sessionId, search])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    return sessionUsageStore.subscribeUsageEvents(() => {
      void load()
    })
  }, [load])

  useEffect(() => {
    return sessionUsageStore.subscribeSettingsEvents(() => {
      void load()
    })
  }, [load])

  const handleExportJson = () => {
    if (!report) return
    downloadBlob(
      `orchestrator-usage-${range}.json`,
      JSON.stringify(report, null, 2),
      'application/json;charset=utf-8',
    )
  }

  const handleExportCsv = () => {
    if (!report) return
    const headers = [
      'turnKey',
      'mode',
      'source',
      'turn',
      'round',
      'role',
      'provider',
      'model',
      'effort',
      'inputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'totalInputTokens',
      'outputTokens',
      'totalTokens',
      'estimatedCost',
      'costCurrency',
      'durationMs',
      'status',
      'verdict',
      'promptPreview',
    ]
    const rows = [headers.join(',')]
    for (const turn of report.recentTurns) {
      for (const step of turn.steps) {
        rows.push(
          [
            turn.key,
            turn.mode,
            turn.source,
            turn.turn,
            step.round,
            step.role,
            step.provider,
            step.model,
            step.reasoningEffort ?? '',
            step.inputTokens,
            step.cacheReadTokens,
            step.cacheWriteTokens ?? 0,
            step.totalInputTokens ?? computeTotalInputTokens(step),
            step.outputTokens,
            step.totalTokens,
            step.costMatched ? step.estimatedCost : '',
            step.costCurrency,
            step.durationMs,
            step.status,
            step.verdict ?? '',
            turn.promptPreview,
          ]
            .map(csvCell)
            .join(','),
        )
      }
    }
    downloadBlob(`orchestrator-usage-${range}.csv`, rows.join('\n'), 'text/csv;charset=utf-8')
  }

  const handleClear = async () => {
    if (!confirmClear) {
      setConfirmClear(true)
      setTimeout(() => setConfirmClear(false), 3000)
      return
    }
    setConfirmClear(false)
    await clearUsageLedger()
    await load()
  }

  const rangeButtons: Array<{ id: UsageTimeRangePreset; key: string }> = [
    { id: 'today', key: 'usage.rangeToday' },
    { id: '24h', key: 'usage.range24h' },
    { id: '7d', key: 'usage.range7d' },
    { id: '30d', key: 'usage.range30d' },
    { id: 'all', key: 'usage.rangeAll' },
    { id: 'custom', key: 'usage.rangeCustom' },
  ]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 12 : 18 }}>
      {!compact && (
        <div className="dsh-orch-header-row">
          <div>
            <h1 className="dsh-orch-h1">{t('usage.title')}</h1>
            <p className="dsh-orch-subtitle">{t('usage.subtitle')}</p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {onOpenPricing && (
              <button type="button" className="dsh-orch-btn" onClick={onOpenPricing}>
                <SlidersIcon size={13} />
                {t('pricing.configureAction')}
              </button>
            )}
            <button type="button" className="dsh-orch-btn" onClick={() => void load()} disabled={loading}>
              <RefreshIcon size={13} />
              {t('action.refreshCatalog').replace('模型目录', '数据').replace('Models', 'Data')}
            </button>
            <button type="button" className="dsh-orch-btn" onClick={handleExportCsv} disabled={!report}>
              {t('usage.exportCsv')}
            </button>
            <button type="button" className="dsh-orch-btn" onClick={handleExportJson} disabled={!report}>
              {t('usage.exportJson')}
            </button>
            <button
              type="button"
              className="dsh-orch-btn dsh-orch-btn-danger"
              onClick={() => void handleClear()}
            >
              <TrashIcon size={12} />
              {confirmClear ? t('usage.clearConfirm') : t('usage.clear')}
            </button>
          </div>
        </div>
      )}

      {/* Filter Bar */}
      <div className="dsh-orch-card" style={{ padding: compact ? '10px 12px' : '12px 15px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          {sessionId && (
            <div className="dsh-orch-effort-row">
              <button
                type="button"
                className="dsh-orch-pill-btn"
                data-active={scope === 'session'}
                onClick={() => setScope('session')}
              >
                {t('usage.scopeSession')}
              </button>
              <button
                type="button"
                className="dsh-orch-pill-btn"
                data-active={scope === 'global'}
                onClick={() => setScope('global')}
              >
                {t('usage.scopeGlobal')}
              </button>
            </div>
          )}

          <div className="dsh-orch-effort-row">
            {rangeButtons.map(rb => (
              <button
                key={rb.id}
                type="button"
                className="dsh-orch-pill-btn"
                data-active={range === rb.id}
                onClick={() => setRange(rb.id)}
              >
                {t(rb.key)}
              </button>
            ))}
          </div>
        </div>

        {range === 'custom' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="date"
              className="dsh-orch-input"
              style={{ width: 'auto' }}
              value={customFrom}
              onChange={e => setCustomFrom(e.target.value)}
            />
            <span style={{ color: 'var(--orch-text-3)' }}>→</span>
            <input
              type="date"
              className="dsh-orch-input"
              style={{ width: 'auto' }}
              value={customTo}
              onChange={e => setCustomTo(e.target.value)}
            />
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <select
            className="dsh-orch-select"
            style={{ width: 'auto', minWidth: 115 }}
            value={modeFilter}
            onChange={e => setModeFilter(e.target.value as 'all' | OrchestrationMode)}
          >
            <option value="all">{t('usage.filterModeAll')}</option>
            <option value="two-layer">{t('chat.twoLayerChip')}</option>
            <option value="three-layer">{t('chat.threeLayerChip')}</option>
          </select>

          <select
            className="dsh-orch-select"
            style={{ width: 'auto', minWidth: 120 }}
            value={sourceFilter}
            onChange={e => setSourceFilter(e.target.value as 'all' | UsageRecordSource)}
          >
            <option value="all">{t('usage.filterSourceAll')}</option>
            <option value="chat">{t('usage.sourceChat')}</option>
            <option value="workbench">{t('usage.sourceWorkbench')}</option>
            <option value="command">{t('usage.sourceCommand')}</option>
            <option value="tool">{t('usage.sourceTool')}</option>
          </select>

          <input
            type="text"
            className="dsh-orch-input"
            style={{ flex: 1, minWidth: 160 }}
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('usage.searchPlaceholder')}
          />
        </div>
      </div>

      {report && (() => {
        const totals = report.totals
        const totalInput = totals.totalInputTokens ?? computeTotalInputTokens(totals)
        const cacheTotal = totals.cacheReadTokens + totals.cacheWriteTokens
        const totalsTooltip = buildTokenBreakdownTooltip(t, totals)
        return (
        <>
          {/* KPI Cards */}
          <div className="dsh-orch-kpi-grid">
            <div className="dsh-orch-kpi-card">
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)' }}>{t('usage.kpiTokens')}</div>
              <div className="dsh-orch-kpi-val" title={totalsTooltip}>
                {formatTokens(totals.totalTokens)}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                {t('usage.kpiInOut', {
                  in: formatTokens(totalInput),
                  out: formatTokens(totals.outputTokens),
                })}
              </div>
              {cacheTotal > 0 && (
                <div style={{ fontSize: 11, color: 'var(--orch-text-3)' }}>
                  {totals.cacheWriteTokens > 0
                    ? t('usage.kpiCacheIncludedRW', {
                        read: formatTokens(totals.cacheReadTokens),
                        write: formatTokens(totals.cacheWriteTokens),
                      })
                    : t('usage.kpiCacheIncluded', { cache: formatTokens(cacheTotal) })}
                </div>
              )}
            </div>

            <div className="dsh-orch-kpi-card">
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)' }}>{t('usage.kpiCost')}</div>
              <div className="dsh-orch-kpi-val">
                {totals.pricedCalls > 0
                  ? formatCost(totals.estimatedCost, totals.costCurrency, true)
                  : '—'}
              </div>
              {totals.pricedCalls === 0 && onOpenPricing ? (
                <button
                  type="button"
                  onClick={onOpenPricing}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    textAlign: 'left',
                    fontFamily: 'inherit',
                    fontSize: 11.5,
                    color: 'var(--orch-brand)',
                    cursor: 'pointer',
                  }}
                >
                  {t('usage.kpiCostUnconfigured')}
                </button>
              ) : (
                <div style={{ fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                  {t('usage.kpiCostCoverage', {
                    priced: totals.pricedCalls,
                    total: totals.calls,
                  })}
                </div>
              )}
            </div>

            <div className="dsh-orch-kpi-card">
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)' }}>{t('usage.kpiCache')}</div>
              <div className="dsh-orch-kpi-val">{Math.round(totals.cacheHitRate * 100)}%</div>
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                {totals.cacheWriteTokens > 0
                  ? t('usage.kpiCacheReadWrite', {
                      read: formatTokens(totals.cacheReadTokens),
                      write: formatTokens(totals.cacheWriteTokens),
                    })
                  : t('usage.kpiCacheRead', {
                      read: formatTokens(totals.cacheReadTokens),
                      totalIn: formatTokens(totalInput),
                    })}
              </div>
            </div>

            <div className="dsh-orch-kpi-card">
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)' }}>{t('usage.kpiCalls')}</div>
              <div className="dsh-orch-kpi-val">{totals.calls}</div>
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                {t('usage.kpiAvgLatency', {
                  ms: formatDurationCompact(totals.avgDurationMs),
                  turns: totals.turns,
                })}
              </div>
            </div>

            <div className="dsh-orch-kpi-card">
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)' }}>{t('usage.kpiApproval')}</div>
              <div className="dsh-orch-kpi-val">
                {totals.firstPassApprovalRate === null
                  ? '—'
                  : `${Math.round(totals.firstPassApprovalRate * 100)}%`}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-2)' }}>
                {t('usage.kpiModelsActive', { count: report.byModel.length })}
              </div>
            </div>
          </div>

          <TimelineChart report={report} t={t} />

          {/* Model Breakdown Table */}
          {report.byModel.length > 0 && (
            <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontWeight: 600, fontSize: 13 }}>{t('usage.modelsTableTitle')}</div>
              <div style={{ overflowX: 'auto' }}>
                <table className="dsh-orch-table">
                  <thead>
                    <tr>
                      <th>{t('usage.colModel')}</th>
                      <th>{t('usage.colCalls')}</th>
                      <th>{t('usage.colInput')}</th>
                      {!compact && <th>{t('usage.colCache')}</th>}
                      <th>{t('usage.colOutput')}</th>
                      <th>{t('usage.colTotal')}</th>
                      <th>{t('usage.colCost')}</th>
                      <th>{t('usage.colShare')}</th>
                      {!compact && <th>{t('usage.colAvgMs')}</th>}
                      <th>{t('usage.colRoles')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.byModel.map(m => {
                      const mTotalIn = m.totalInputTokens ?? computeTotalInputTokens(m)
                      const mHitRate =
                        m.cacheHitRate ??
                        (mTotalIn > 0 ? Math.min(1, m.cacheReadTokens / mTotalIn) : 0)
                      const mInputTooltip = t('usage.inputBreakdownTooltip', {
                        totalIn: mTotalIn,
                        uncachedIn: m.inputTokens,
                        cacheRead: m.cacheReadTokens,
                        cacheWrite: m.cacheWriteTokens,
                      })
                      const mTokenTooltip = buildTokenBreakdownTooltip(t, m)
                      return (
                        <tr key={`${m.provider}::${m.model}`}>
                          <td style={{ fontFamily: 'var(--orch-mono)', fontWeight: 550 }}>
                            {m.provider}/{m.model}
                          </td>
                          <td>{m.calls}</td>
                          <td title={mInputTooltip}>{formatTokens(mTotalIn)}</td>
                          {!compact && (
                            <td title={mInputTooltip}>
                              {m.cacheWriteTokens > 0
                                ? t('usage.cacheRWShort', {
                                    read: formatTokens(m.cacheReadTokens),
                                    write: formatTokens(m.cacheWriteTokens),
                                  })
                                : m.cacheReadTokens > 0
                                  ? `${formatTokens(m.cacheReadTokens)} (${Math.round(mHitRate * 100)}%)`
                                  : '0'}
                            </td>
                          )}
                          <td>{formatTokens(m.outputTokens)}</td>
                          <td style={{ fontWeight: 600 }} title={mTokenTooltip}>
                            {formatTokens(m.totalTokens)}
                          </td>
                          <td
                            style={{ fontFamily: 'var(--orch-mono)' }}
                            title={m.matchedRuleLabel ?? undefined}
                          >
                            {formatCost(m.estimatedCost, m.costCurrency, m.costMatched)}
                          </td>
                          <td>
                            <span className="dsh-orch-share-bar">
                              <span
                                style={{
                                  display: 'block',
                                  height: '100%',
                                  width: `${Math.min(100, m.sharePct)}%`,
                                  background: 'var(--orch-brand)',
                                }}
                              />
                            </span>
                            <span>{m.sharePct}%</span>
                          </td>
                          {!compact && <td>{formatDurationCompact(m.avgDurationMs)}</td>}
                          <td>
                            <div style={{ display: 'flex', gap: 4 }}>
                              {m.rolesUsed.map((r: StageRole) => (
                                <span key={r} className="dsh-orch-badge">
                                  {r === 'planner' ? 'P' : r === 'executor' ? 'E' : 'R'}
                                </span>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Per-Turn Model Attribution Explorer */}
          <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{t('usage.turnsTitle')}</div>
            {report.recentTurns.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--orch-text-3)', padding: '12px 0' }}>
                {t('usage.turnsEmpty')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {report.recentTurns.map((turn, idx) => (
                  <TurnRow key={turn.key} turn={turn} defaultExpanded={idx === 0} t={t} />
                ))}
              </div>
            )}
          </div>
        </>
        )
      })()}
    </div>
  )
}
