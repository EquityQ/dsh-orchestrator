import { useState } from 'react'
import { computeActualTotalTokens } from '../../shared/defaults.js'
import type { ParsedPlan, ParsedReview, StageRecord, ToolCallRecord } from '../../shared/types.js'
import type { TranslateFn } from '../i18n.js'
import { buildTokenBreakdownTooltip, formatTokens } from './UsageDashboard.js'
import {
  AlertCircleIcon,
  BrainIcon,
  CheckCircleIcon,
  ChevronIcon,
  ShieldCheckIcon,
  TerminalIcon,
  ZapIcon,
} from '../icons.js'
import { MarkdownView } from '../markdown.js'

interface StageCardProps {
  stage: StageRecord
  t: TranslateFn
}

function formatDuration(ms?: number): string {
  if (ms === undefined) return ''
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const min = Math.floor(ms / 60_000)
  const sec = Math.round((ms % 60_000) / 1000)
  return `${min}m ${sec}s`
}

function ToolCallRow({ tc }: { tc: ToolCallRecord }) {
  const [open, setOpen] = useState(false)
  const tone =
    tc.status === 'running'
      ? 'brand'
      : tc.status === 'error'
        ? 'error'
        : 'success'

  return (
    <div className="dsh-orch-tool-row">
      <button type="button" className="dsh-orch-tool-summary" onClick={() => setOpen(v => !v)}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
          <ChevronIcon size={12} rotated={open} />
          <TerminalIcon size={12} style={{ color: 'var(--orch-text-3)', flexShrink: 0 }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {tc.argsPreview}
          </span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {tc.durationMs !== undefined && (
            <span style={{ color: 'var(--orch-text-3)', fontSize: 11 }}>
              {formatDuration(tc.durationMs)}
            </span>
          )}
          <span className="dsh-orch-badge" data-tone={tone}>
            {tc.status}
          </span>
        </span>
      </button>
      {open && (
        <div className="dsh-orch-tool-detail">
          <div style={{ color: 'var(--orch-text-3)', marginBottom: 4 }}>
            Args: {JSON.stringify(tc.args)}
          </div>
          {tc.output && <div>{tc.output}</div>}
        </div>
      )}
    </div>
  )
}

function StructuredPlanCard({ plan, t }: { plan: ParsedPlan; t: TranslateFn }) {
  return (
    <div className="dsh-orch-subcard">
      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--orch-planner)' }}>
        {t('stage.planCardTitle')}
      </div>
      {plan.summary && <div style={{ fontSize: 13 }}>{plan.summary}</div>}
      {plan.steps.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {plan.steps.map(step => (
            <div
              key={step.id}
              style={{
                display: 'flex',
                gap: 9,
                alignItems: 'flex-start',
                padding: '7px 10px',
                borderRadius: 8,
                background: 'var(--orch-card)',
                border: '1px solid var(--orch-border)',
              }}
            >
              <span className="dsh-orch-badge" data-tone="brand">
                {step.id}
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 550, fontSize: 12.5 }}>{step.title}</div>
                {step.detail && (
                  <div style={{ fontSize: 12, color: 'var(--orch-text-2)', marginTop: 2 }}>
                    {step.detail}
                  </div>
                )}
                {step.files && step.files.length > 0 && (
                  <div
                    style={{
                      fontSize: 11,
                      fontFamily: 'var(--orch-mono)',
                      color: 'var(--orch-text-3)',
                      marginTop: 4,
                    }}
                  >
                    {step.files.join(' · ')}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {plan.acceptanceCriteria.length > 0 && (
        <div>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--orch-text-2)', marginBottom: 4 }}>
            {t('stage.acceptance')}
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: 'var(--orch-text-2)' }}>
            {plan.acceptanceCriteria.map((c, idx) => (
              <li key={idx}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      {plan.risks.length > 0 && (
        <div>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--orch-text-2)', marginBottom: 4 }}>
            {t('stage.risks')}
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: 'var(--orch-text-2)' }}>
            {plan.risks.map((r, idx) => (
              <li key={idx}>{r}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function StructuredReviewCard({ review, t }: { review: ParsedReview; t: TranslateFn }) {
  const verdictTone =
    review.verdict === 'APPROVE'
      ? 'success'
      : review.verdict === 'NEEDS_REPLAN'
        ? 'error'
        : 'warn'

  return (
    <div className="dsh-orch-subcard">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--orch-reviewer)' }}>
          {t('stage.reviewCardTitle')}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {review.score !== undefined && (
            <span style={{ fontFamily: 'var(--orch-mono)', fontWeight: 650, fontSize: 13 }}>
              {review.score}/100
            </span>
          )}
          <span className="dsh-orch-badge" data-tone={verdictTone}>
            {t(`verdict.${review.verdict}`)}
          </span>
        </div>
      </div>

      {review.summary && <div style={{ fontSize: 13 }}>{review.summary}</div>}

      {review.dimensions && review.dimensions.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
          {review.dimensions.map((d, idx) => (
            <div
              key={idx}
              style={{
                padding: '7px 10px',
                borderRadius: 8,
                background: 'var(--orch-card)',
                border: '1px solid var(--orch-border)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 550 }}>
                <span>{d.name}</span>
                <span style={{ fontFamily: 'var(--orch-mono)' }}>{d.score}</span>
              </div>
              <div
                style={{
                  height: 4,
                  borderRadius: 99,
                  background: 'var(--orch-surface-2)',
                  marginTop: 5,
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    height: '100%',
                    width: `${Math.min(100, Math.max(0, d.score))}%`,
                    background: d.score >= 80 ? 'var(--orch-success)' : d.score >= 60 ? 'var(--orch-warn)' : 'var(--orch-error)',
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {review.findings.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--orch-text-2)' }}>
            {t('stage.findings')}
          </div>
          {review.findings.map((f, idx) => {
            const sevTone =
              f.severity === 'critical'
                ? 'error'
                : f.severity === 'major'
                  ? 'warn'
                  : undefined
            return (
              <div
                key={idx}
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--orch-card)',
                  border: '1px solid var(--orch-border)',
                  fontSize: 12.5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <span className="dsh-orch-badge" data-tone={sevTone}>
                    {f.severity}
                  </span>
                  <span style={{ fontWeight: 600 }}>{f.title}</span>
                  {f.file && (
                    <span style={{ fontFamily: 'var(--orch-mono)', fontSize: 11, color: 'var(--orch-text-3)' }}>
                      {f.file}
                    </span>
                  )}
                </div>
                {f.detail && (
                  <div style={{ color: 'var(--orch-text-2)', marginTop: 4 }}>{f.detail}</div>
                )}
                {f.suggestion && (
                  <div style={{ color: 'var(--orch-text-3)', fontSize: 12, marginTop: 3 }}>
                    → {f.suggestion}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {review.revisionInstructions && review.verdict !== 'APPROVE' && (
        <div style={{ fontSize: 12, color: 'var(--orch-text-2)' }}>
          <strong>{t('stage.revisionHint')}:</strong> {review.revisionInstructions}
        </div>
      )}
    </div>
  )
}

export function StageCard({ stage, t }: StageCardProps) {
  const [thinkingOpen, setThinkingOpen] = useState(stage.status === 'running')
  const [toolsOpen, setToolsOpen] = useState(true)

  const RoleIcon =
    stage.role === 'planner' ? BrainIcon : stage.role === 'executor' ? ZapIcon : ShieldCheckIcon

  const statusTone =
    stage.status === 'running'
      ? 'brand'
      : stage.status === 'completed'
        ? 'success'
        : stage.status === 'failed'
          ? 'error'
          : 'warn'

  const actualTotal = computeActualTotalTokens(stage.usage)
  const cacheTotal = (stage.usage.cacheReadTokens || 0) + (stage.usage.cacheWriteTokens || 0)

  return (
    <article id={`orch-stage-${stage.id}`} className="dsh-orch-stage-card">
      <header className="dsh-orch-stage-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
          <span className="dsh-orch-role-dot" data-role={stage.role}>
            <RoleIcon size={13} />
          </span>
          <span style={{ fontWeight: 600, fontSize: 13.5 }}>{t(`role.${stage.role}`)}</span>
          {stage.stageKind === 'final_review' && (
            <span className="dsh-orch-badge" data-tone="brand">
              {t('stage.finalReviewBadge')}
            </span>
          )}
          <span className="dsh-orch-badge">{t('stage.round', { round: stage.round })}</span>
          <span
            className="dsh-orch-badge"
            style={{ fontFamily: 'var(--orch-mono)', fontWeight: 500 }}
          >
            {stage.provider}/{stage.model}
            {stage.reasoningEffort ? ` · ${stage.reasoningEffort}` : ''}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: 'var(--orch-text-3)', fontVariantNumeric: 'tabular-nums' }}>
          {actualTotal > 0 && (
            <span title={buildTokenBreakdownTooltip(t, stage.usage)}>
              {formatTokens(actualTotal)} tok
              {cacheTotal > 0 && (
                <span style={{ opacity: 0.78, marginLeft: 4 }}>
                  ({t('usage.cachedInline', { cache: formatTokens(cacheTotal) })})
                </span>
              )}
            </span>
          )}
          {stage.durationMs !== undefined && <span>{formatDuration(stage.durationMs)}</span>}
          <span className="dsh-orch-badge" data-tone={statusTone}>
            {stage.status === 'running' && <span className="dsh-orch-pulse-dot" />}
            {stage.status === 'completed' && <CheckCircleIcon size={12} />}
            {stage.status === 'failed' && <AlertCircleIcon size={12} />}
            {t(`stage.${stage.status}`)}
          </span>
        </div>
      </header>

      <div className="dsh-orch-stage-body">
        {stage.reasoningText && (
          <div className="dsh-orch-disclosure">
            <button
              type="button"
              className="dsh-orch-disclosure-trigger"
              onClick={() => setThinkingOpen(v => !v)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <ChevronIcon size={13} rotated={thinkingOpen} />
                {stage.status === 'running' && !stage.outputText
                  ? t('stage.thinkingStreaming')
                  : t('stage.thinking')}
              </span>
              <span style={{ fontSize: 11, color: 'var(--orch-text-3)', fontFamily: 'var(--orch-mono)' }}>
                {stage.reasoningText.length} chars
              </span>
            </button>
            {thinkingOpen && <div className="dsh-orch-disclosure-body">{stage.reasoningText}</div>}
          </div>
        )}

        {stage.toolCalls.length > 0 && (
          <div className="dsh-orch-disclosure">
            <button
              type="button"
              className="dsh-orch-disclosure-trigger"
              onClick={() => setToolsOpen(v => !v)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <ChevronIcon size={13} rotated={toolsOpen} />
                {t('stage.tools')}
              </span>
              <span className="dsh-orch-badge">{stage.toolCalls.length}</span>
            </button>
            {toolsOpen && (
              <div style={{ padding: 8, borderTop: '1px solid var(--orch-border)' }}>
                <div className="dsh-orch-tool-list">
                  {stage.toolCalls.map(tc => (
                    <ToolCallRow key={tc.id} tc={tc} />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {stage.parsedPlan && <StructuredPlanCard plan={stage.parsedPlan} t={t} />}
        {stage.parsedReview && <StructuredReviewCard review={stage.parsedReview} t={t} />}

        {stage.outputText && <MarkdownView text={stage.outputText} />}

        {stage.error && (
          <div
            style={{
              padding: '9px 12px',
              borderRadius: 8,
              background: 'color-mix(in srgb, var(--orch-error) 10%, transparent)',
              color: 'var(--orch-error)',
              fontSize: 12.5,
            }}
          >
            {stage.error}
          </div>
        )}
      </div>
    </article>
  )
}
