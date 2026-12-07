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
  const expectedRoles: StageRole[] =
    run.mode === 'two-layer' ? ['planner', 'executor'] : ['planner', 'executor', 'reviewer']

  const latestByRole = new Map<StageRole, StageRecord>()
  for (const s of run.stages) {
    latestByRole.set(s.role, s)
  }

  return (
    <div className="dsh-orch-stepper">
      {expectedRoles.map((role, idx) => {
        const stage = latestByRole.get(role)
        const Icon = ROLE_ICON[role]
        const status = stage?.status ?? 'pending'
        const isRunning = status === 'running'
        const isDone = status === 'completed'

        return (
          <Fragment key={role}>
            {idx > 0 && <span className="dsh-orch-step-arrow">→</span>}
            <button
              type="button"
              className="dsh-orch-step-node"
              data-status={status}
              onClick={() => stage && onJumpToStage(stage.id)}
              disabled={!stage}
              style={{ opacity: stage ? 1 : 0.62 }}
            >
              <span className="dsh-orch-role-dot" data-role={role} style={{ width: 20, height: 20 }}>
                <Icon size={12} />
              </span>
              <span style={{ fontWeight: 550 }}>{t(`role.${role}`)}</span>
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
