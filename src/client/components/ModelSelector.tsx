import { type ConcreteOrDefaultModelRef, isFollowPlannerRef } from '../../shared/defaults.js'
import type {
  CatalogModel,
  ModelCatalogSnapshot,
  ModelSelectionRef,
  StageRole,
} from '../../shared/types.js'
import type { TranslateFn } from '../i18n.js'
import { BrainIcon, ShieldCheckIcon, ZapIcon } from '../icons.js'

interface ModelSelectorProps {
  role: StageRole
  value: ModelSelectionRef
  plannerValue?: ModelSelectionRef
  catalog: ModelCatalogSnapshot
  onChange: (next: ModelSelectionRef) => void
  t: TranslateFn
}

function formatCtxWindow(tokens?: number): string | undefined {
  if (!tokens || tokens <= 0) return undefined
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`
  }
  return String(tokens)
}

function findCatalogModel(
  catalog: ModelCatalogSnapshot,
  provider?: string,
  model?: string,
): CatalogModel | undefined {
  if (!provider || !model) return undefined
  return catalog.providers.find(p => p.id === provider)?.models.find(m => m.id === model)
}

const ROLE_ICON: Record<StageRole, typeof BrainIcon> = {
  planner: BrainIcon,
  executor: ZapIcon,
  reviewer: ShieldCheckIcon,
}

export function ModelSelector({
  role,
  value,
  plannerValue,
  catalog,
  onChange,
  t,
}: ModelSelectorProps) {
  const Icon = ROLE_ICON[role]
  const followsPlanner = role === 'reviewer' && isFollowPlannerRef(value)
  const effectiveRef: ConcreteOrDefaultModelRef = followsPlanner
    ? plannerValue && !isFollowPlannerRef(plannerValue)
      ? plannerValue
      : { followDefault: true }
    : isFollowPlannerRef(value)
      ? { followDefault: true }
      : value

  const selectValue = followsPlanner
    ? '__PLANNER__'
    : effectiveRef.followDefault
      ? '__DEFAULT__'
      : `${effectiveRef.provider}::${effectiveRef.model}`

  const resolvedModel: CatalogModel | undefined = effectiveRef.followDefault
    ? findCatalogModel(
        catalog,
        catalog.defaultSelection?.provider,
        catalog.defaultSelection?.model,
      )
    : findCatalogModel(catalog, effectiveRef.provider, effectiveRef.model)

  const defaultLabel = catalog.defaultSelection
    ? `${t('model.followDefault')} (${catalog.defaultSelection.model})`
    : t('model.followDefault')

  const plannerTargetLabel =
    plannerValue && !isFollowPlannerRef(plannerValue)
      ? plannerValue.followDefault
        ? catalog.defaultSelection?.model ?? t('model.defaultTag')
        : plannerValue.model
      : catalog.defaultSelection?.model ?? t('model.defaultTag')

  const followPlannerLabel = `${t('model.followPlanner')} · ${plannerTargetLabel}`

  const handleSelectChange = (raw: string) => {
    if (raw === '__PLANNER__' && role === 'reviewer') {
      onChange({ followDefault: false, followPlanner: true })
      return
    }
    if (raw === '__DEFAULT__') {
      onChange({ followDefault: true })
      return
    }
    const sep = raw.indexOf('::')
    if (sep === -1) return
    const provider = raw.slice(0, sep)
    const model = raw.slice(sep + 2)
    const meta = findCatalogModel(catalog, provider, model)
    onChange({
      followDefault: false,
      provider,
      model,
      ...(meta?.reasoning?.defaultEffort ? { reasoningEffort: meta.reasoning.defaultEffort } : {}),
    })
  }

  const ctxLabel = formatCtxWindow(resolvedModel?.contextWindow)
  const efforts = resolvedModel?.reasoning?.efforts ?? []

  return (
    <div className="dsh-orch-role-card">
      <div className="dsh-orch-role-head">
        <span className="dsh-orch-role-dot" data-role={role}>
          <Icon size={14} />
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 600, fontSize: 13, lineHeight: 1.25 }}>
            {t(`role.${role}`)}
          </div>
          <div style={{ fontSize: 11, color: 'var(--orch-text-3)' }}>
            {t(`role.${role}.tag`)}
          </div>
        </div>
        {ctxLabel && <span className="dsh-orch-badge">{ctxLabel}</span>}
      </div>

      <div style={{ fontSize: 12, color: 'var(--orch-text-2)', lineHeight: 1.4 }}>
        {t(`role.${role}.hint`)}
      </div>

      <select
        className="dsh-orch-select"
        value={selectValue}
        onChange={e => handleSelectChange(e.target.value)}
        aria-label={t(`role.${role}`)}
      >
        {role === 'reviewer' && <option value="__PLANNER__">{followPlannerLabel}</option>}
        <option value="__DEFAULT__">{defaultLabel}</option>
        {catalog.providers.map(provider =>
          provider.models.length > 0 ? (
            <optgroup key={provider.id} label={provider.name || provider.id}>
              {provider.models.map(m => (
                <option key={`${provider.id}::${m.id}`} value={`${provider.id}::${m.id}`}>
                  {m.name}
                  {m.badge?.text ? ` · ${m.badge.text}` : ''}
                </option>
              ))}
            </optgroup>
          ) : null,
        )}
      </select>

      {followsPlanner ? (
        <div style={{ fontSize: 11, color: 'var(--orch-text-3)', lineHeight: 1.4 }}>
          {t('model.followPlannerHint')}
        </div>
      ) : (
        !effectiveRef.followDefault &&
        efforts.length > 0 && (
          <div className="dsh-orch-effort-row">
            <span style={{ fontSize: 11, color: 'var(--orch-text-3)', marginRight: 2 }}>
              {t('model.effort')}:
            </span>
            <button
              type="button"
              className="dsh-orch-pill-btn"
              data-active={!effectiveRef.reasoningEffort}
              onClick={() =>
                onChange({
                  followDefault: false,
                  provider: effectiveRef.provider,
                  model: effectiveRef.model,
                })
              }
            >
              {t('model.effortAuto')}
            </button>
            {efforts.map(effort => (
              <button
                key={effort.id}
                type="button"
                className="dsh-orch-pill-btn"
                data-active={effectiveRef.reasoningEffort === effort.id}
                onClick={() =>
                  onChange({
                    followDefault: false,
                    provider: effectiveRef.provider,
                    model: effectiveRef.model,
                    reasoningEffort: effort.id,
                  })
                }
              >
                {effort.name || effort.id}
              </button>
            ))}
          </div>
        )
      )}
    </div>
  )
}
