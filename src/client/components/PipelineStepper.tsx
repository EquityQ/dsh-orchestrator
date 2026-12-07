import { Fragment } from 'react'
import type { RunRecord, StageRecord, StageRole } from '../../shared/types.js'
import type { TranslateFn } from '../i18n.js'
import { BrainIcon, CheckCircleIcon, ShieldCheckIcon, ZapIcon } from '../icons.js'

interface PipelineStepperProps {
  run: RunRecord
  onJumpToStage: (stageId: string) => void
  t: TranslateFn
}

const ROLE_ICON: Record<StageRole, typeof BrainIcon> = {
  planner: BrainIcon,
  executor: ZapIcon,
  reviewer: ShieldCheckIcon,
}

export function PipelineStepper({ run, onJumpToStage, t }: PipelineStepperProps) {
  type StepNode = {
    key: string
    role: StageRole
    label: string
    stage?: StageRecord
  }

  let initialPlanner: StageRecord | undefined
  let latestExecutor: StageRecord | undefined
  let latestReviewer: StageRecord | undefined
  let latestFinalCheck: StageRecord | undefined

  for (const s of run.stages) {
    if (s.stageKind === 'final_review') {
      latestFinalCheck = s
    } else if (s.role === 'planner') {
      initialPlanner = s
    } else if (s.role === 'executor') {
      latestExecutor = s
    } else if (s.role === 'reviewer') {
      latestReviewer = s
    }
  }

  const nodes: StepNode[] =
    run.mode === 'two-layer'
      ? [
          { key: 'planner', role: 'planner', label: t('role.planner'), stage: initialPlanner },
          { key: 'executor', role: 'executor', label: t('role.executor'), stage: latestExecutor },
          ...(latestFinalCheck
            ? [
                {
                  key: 'final_review',
                  role: 'reviewer' as StageRole,
                  label: t('stage.finalReviewBadge'),
                  stage: latestFinalCheck,
                },
              ]
            : []),
        ]
      : [
          { key: 'planner', role: 'planner', label: t('role.planner'), stage: initialPlanner },
          { key: 'executor', role: 'executor', label: t('role.executor'), stage: latestExecutor },
          { key: 'reviewer', role: 'reviewer', label: t('role.reviewer'), stage: latestReviewer },
        ]

  return (
    <div className="dsh-orch-stepper">
      {nodes.map((node, idx) => {
        const stage = node.stage
        const Icon = ROLE_ICON[node.role]
        const status = stage?.status ?? 'pending'
        const isRunning = status === 'running'
        const isDone = status === 'completed'

        return (
          <Fragment key={node.key}>
            {idx > 0 && <span className="dsh-orch-step-arrow">→</span>}
            <button
              type="button"
              className="dsh-orch-step-node"
              data-status={status}
              onClick={() => stage && onJumpToStage(stage.id)}
              disabled={!stage}
              style={{ opacity: stage ? 1 : 0.62 }}
            >
              <span
                className="dsh-orch-role-dot"
                data-role={node.role}
                style={{ width: 20, height: 20 }}
              >
                <Icon size={12} />
              </span>
              <span style={{ fontWeight: 550 }}>{node.label}</span>
              {isRunning && <span className="dsh-orch-pulse-dot" />}
              {isDone && (
                <CheckCircleIcon size={13} style={{ color: 'var(--orch-success)' }} />
              )}
              {stage && (
                <span style={{ fontSize: 11, color: 'var(--orch-text-3)', fontFamily: 'var(--orch-mono)' }}>
                  {stage.model}
                </span>
              )}
            </button>
          </Fragment>
        )
      })}
      {run.mode === 'three-layer' && (
        <span className="dsh-orch-badge" style={{ marginLeft: 'auto' }}>
          {t('stage.round', { round: run.currentRound })} / {run.maxReviewRounds}
        </span>
      )}
    </div>
  )
}
