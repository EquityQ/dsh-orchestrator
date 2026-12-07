import { useEffect, useState } from 'react'
import { DEFAULT_SETTINGS, getModelsForMode } from '../../shared/defaults.js'
import type {
  BootstrapSnapshot,
  ModelSelectionRef,
  OrchestrationMode,
  OrchestratorSettings,
  ReviewContextMode,
  StageRole,
  ThreeLayerReviewPolicy,
  TwoLayerFinalReviewMode,
} from '../../shared/types.js'
import { fetchBootstrap, fetchCatalog, saveSettings } from '../api.js'
import type { TranslateFn } from '../i18n.js'
import { RefreshIcon } from '../icons.js'
import { ModelSelector } from './ModelSelector.js'
import { PricingEditor } from './PricingEditor.js'
import { PromptTemplateEditor } from './PromptTemplateEditor.js'

interface SettingsPanelProps {
  t: TranslateFn
  localeActive?: string
  initialBootstrap?: BootstrapSnapshot
  focusSection?: 'pricing'
  onSaved?: (saved: OrchestratorSettings) => void
}

export function SettingsPanel({
  t,
  localeActive = 'zh',
  initialBootstrap,
  focusSection,
  onSaved,
}: SettingsPanelProps) {
  const [bootstrap, setBootstrap] = useState<BootstrapSnapshot | null>(initialBootstrap ?? null)
  const [draft, setDraft] = useState<OrchestratorSettings>(
    initialBootstrap?.settings ?? structuredClone(DEFAULT_SETTINGS),
  )
  const [savedSnapshot, setSavedSnapshot] = useState<OrchestratorSettings>(
    initialBootstrap?.settings ?? structuredClone(DEFAULT_SETTINGS),
  )
  const [saving, setSaving] = useState(false)
  const [savedFlag, setSavedFlag] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [modelTab, setModelTab] = useState<OrchestrationMode>(
    initialBootstrap?.settings.defaultMode ?? 'three-layer',
  )
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (initialBootstrap) return
    void fetchBootstrap(false)
      .then(snap => {
        setBootstrap(snap)
        setDraft(snap.settings)
        setSavedSnapshot(snap.settings)
      })
      .catch(err => setError(err instanceof Error ? err.message : String(err)))
  }, [initialBootstrap])

  useEffect(() => {
    if (focusSection !== 'pricing' || typeof document === 'undefined') return
    const timer = setTimeout(() => {
      document.getElementById('orch-pricing-section')?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      })
    }, 40)
    return () => clearTimeout(timer)
  }, [focusSection, bootstrap])

  const commitSettings = async (next: OrchestratorSettings) => {
    setSaving(true)
    setError(null)
    try {
      const synced: OrchestratorSettings = {
        ...next,
        models: getModelsForMode(next, next.defaultMode),
      }
      const saved = await saveSettings(synced)
      setDraft(saved)
      setSavedSnapshot(saved)
      setSavedFlag(true)
      setTimeout(() => setSavedFlag(false), 1800)
      onSaved?.(saved)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const refreshModels = async () => {
    setRefreshing(true)
    try {
      const catalog = await fetchCatalog(true)
      setBootstrap(prev => (prev ? { ...prev, catalog } : prev))
    } finally {
      setRefreshing(false)
    }
  }

  if (!bootstrap) {
    return (
      <div className="dsh-orch-settings-wrap">
        {error ? <div style={{ color: 'var(--orch-error)' }}>{error}</div> : <div>Loading…</div>}
      </div>
    )
  }

  const roles: StageRole[] = ['planner', 'executor', 'reviewer']
  const tabRoles: StageRole[] =
    modelTab === 'two-layer' ? ['planner', 'executor'] : ['planner', 'executor', 'reviewer']
  const tabModels = getModelsForMode(draft, modelTab)

  const updateTabRole = (role: StageRole, next: ModelSelectionRef) => {
    setDraft(d => {
      if (modelTab === 'two-layer') {
        if (role === 'reviewer') return d
        return {
          ...d,
          modelsByMode: {
            ...d.modelsByMode,
            'two-layer': {
              ...d.modelsByMode['two-layer'],
              [role]: next,
            },
          },
        }
      }
      return {
        ...d,
        modelsByMode: {
          ...d.modelsByMode,
          'three-layer': {
            ...d.modelsByMode['three-layer'],
            [role]: next,
          },
        },
      }
    })
  }

  const copyModeModels = (from: OrchestrationMode) => {
    setDraft(d => {
      if (from === 'two-layer') {
        return {
          ...d,
          modelsByMode: {
            ...d.modelsByMode,
            'three-layer': {
              ...d.modelsByMode['three-layer'],
              planner: d.modelsByMode['two-layer'].planner,
              executor: d.modelsByMode['two-layer'].executor,
            },
          },
        }
      }
      return {
        ...d,
        modelsByMode: {
          ...d.modelsByMode,
          'two-layer': {
            planner: d.modelsByMode['three-layer'].planner,
            executor: d.modelsByMode['three-layer'].executor,
          },
        },
      }
    })
  }

  return (
    <div className="dsh-orch-settings-wrap">
      <div className="dsh-orch-header-row">
        <div>
          <h2 className="dsh-orch-h1" style={{ fontSize: 18 }}>{t('settings.title')}</h2>
          <p className="dsh-orch-subtitle">{t('settings.subtitle')}</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {JSON.stringify(draft) !== JSON.stringify(savedSnapshot) && (
            <span className="dsh-orch-badge" data-tone="warn">
              {t('settings.unsaved')}
            </span>
          )}
          <button
            type="button"
            className="dsh-orch-btn"
            disabled={refreshing}
            onClick={() => void refreshModels()}
          >
            <RefreshIcon size={13} />
            {refreshing ? t('action.refreshing') : t('action.refreshCatalog')}
          </button>
          <button
            type="button"
            className="dsh-orch-btn"
            disabled={saving}
            onClick={() => void commitSettings(structuredClone(DEFAULT_SETTINGS))}
          >
            {t('action.resetDefaults')}
          </button>
          <button
            type="button"
            className="dsh-orch-btn dsh-orch-btn-primary"
            disabled={saving}
            onClick={() => void commitSettings(draft)}
          >
            {savedFlag ? t('action.saved') : t('action.saveSettings')}
          </button>
        </div>
      </div>

      {error && <div style={{ color: 'var(--orch-error)', fontSize: 12.5 }}>{error}</div>}

      {/* Default Mode */}
      <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ fontWeight: 600, fontSize: 13 }}>{t('mode.title')}</div>
        <div className="dsh-orch-mode-grid">
          <button
            type="button"
            className="dsh-orch-mode-card"
            data-selected={draft.defaultMode === 'two-layer'}
            onClick={() => setDraft(d => ({ ...d, defaultMode: 'two-layer' }))}
          >
            <div className="dsh-orch-mode-name">{t('mode.twoLayer.name')}</div>
            <div style={{ fontSize: 12, color: 'var(--orch-text-2)' }}>{t('mode.twoLayer.flow')}</div>
          </button>
          <button
            type="button"
            className="dsh-orch-mode-card"
            data-selected={draft.defaultMode === 'three-layer'}
            onClick={() => setDraft(d => ({ ...d, defaultMode: 'three-layer' }))}
          >
            <div className="dsh-orch-mode-name">{t('mode.threeLayer.name')}</div>
            <div style={{ fontSize: 12, color: 'var(--orch-text-2)' }}>{t('mode.threeLayer.flow')}</div>
          </button>
        </div>
      </div>

      {/* Independent Per-Mode Model Defaults */}
      <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div className="dsh-orch-effort-row">
            <button
              type="button"
              className="dsh-orch-pill-btn"
              data-active={modelTab === 'two-layer'}
              style={{ padding: '5px 12px', fontSize: 12 }}
              onClick={() => setModelTab('two-layer')}
            >
              {t('mode.modelsTabTwo')}
            </button>
            <button
              type="button"
              className="dsh-orch-pill-btn"
              data-active={modelTab === 'three-layer'}
              style={{ padding: '5px 12px', fontSize: 12 }}
              onClick={() => setModelTab('three-layer')}
            >
              {t('mode.modelsTabThree')}
            </button>
          </div>
          <button
            type="button"
            className="dsh-orch-btn-ghost"
            style={{ fontSize: 12 }}
            onClick={() => copyModeModels(modelTab === 'two-layer' ? 'three-layer' : 'two-layer')}
          >
            {modelTab === 'two-layer' ? t('mode.copyFromThree') : t('mode.copyFromTwo')}
          </button>
        </div>

        <div className="dsh-orch-role-grid">
          {tabRoles.map(role => (
            <ModelSelector
              key={`${modelTab}:${role}`}
              role={role}
              value={tabModels[role]}
              plannerValue={role === 'reviewer' ? tabModels.planner : undefined}
              catalog={bootstrap.catalog}
              onChange={next => updateTabRole(role, next)}
              t={t}
            />
          ))}
        </div>
      </div>

      {/* Default Policies */}
      <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ fontWeight: 600, fontSize: 13 }}>{t('composer.policyToggle')}</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
            <span>{t('opt.maxReviewRounds')}</span>
            <select
              className="dsh-orch-select"
              value={draft.options.maxReviewRounds}
              onChange={e =>
                setDraft(d => ({
                  ...d,
                  options: { ...d.options, maxReviewRounds: Number(e.target.value) },
                }))
              }
            >
              {[1, 2, 3, 4, 5].map(n => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
            <span>{t('opt.maxStepsPerStage')}</span>
            <select
              className="dsh-orch-select"
              value={draft.options.maxStepsPerStage}
              onChange={e =>
                setDraft(d => ({
                  ...d,
                  options: { ...d.options, maxStepsPerStage: Number(e.target.value) },
                }))
              }
            >
              {[8, 12, 18, 28, 40].map(n => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
            <span>{t('opt.twoLayerFinalReview')}</span>
            <select
              className="dsh-orch-select"
              value={draft.options.twoLayerFinalReview}
              onChange={e =>
                setDraft(d => ({
                  ...d,
                  options: {
                    ...d.options,
                    twoLayerFinalReview: e.target.value as TwoLayerFinalReviewMode,
                  },
                }))
              }
            >
              <option value="auto">{t('opt.twoLayerReview.auto')}</option>
              <option value="always">{t('opt.twoLayerReview.always')}</option>
              <option value="off">{t('opt.twoLayerReview.off')}</option>
            </select>
            <span style={{ fontSize: 11, color: 'var(--orch-text-3)', lineHeight: 1.35 }}>
              {t('opt.twoLayerFinalReviewHint')}
            </span>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
            <span>{t('opt.threeLayerReviewPolicy')}</span>
            <select
              className="dsh-orch-select"
              value={draft.options.threeLayerReviewPolicy}
              onChange={e =>
                setDraft(d => ({
                  ...d,
                  options: {
                    ...d.options,
                    threeLayerReviewPolicy: e.target.value as ThreeLayerReviewPolicy,
                  },
                }))
              }
            >
              <option value="adaptive">{t('opt.threeLayerReview.adaptive')}</option>
              <option value="always">{t('opt.threeLayerReview.always')}</option>
            </select>
            <span style={{ fontSize: 11, color: 'var(--orch-text-3)', lineHeight: 1.35 }}>
              {t('opt.threeLayerReviewPolicyHint')}
            </span>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
            <span>{t('opt.reviewContextMode')}</span>
            <select
              className="dsh-orch-select"
              value={draft.options.reviewContextMode}
              onChange={e =>
                setDraft(d => ({
                  ...d,
                  options: {
                    ...d.options,
                    reviewContextMode: e.target.value as ReviewContextMode,
                  },
                }))
              }
            >
              <option value="diff-first">{t('opt.reviewContext.diffFirst')}</option>
              <option value="full">{t('opt.reviewContext.full')}</option>
            </select>
            <span style={{ fontSize: 11, color: 'var(--orch-text-3)', lineHeight: 1.35 }}>
              {t('opt.reviewContextModeHint')}
            </span>
          </label>
        </div>

        {(
          [
            ['requirePlanApproval', 'opt.requirePlanApproval'],
            ['autoIterateOnReject', 'opt.autoIterateOnReject'],
            ['allowReplan', 'opt.allowReplan'],
            ['workspaceToolsEnabled', 'opt.workspaceToolsEnabled'],
            ['reviewerCanRunCommands', 'opt.reviewerCanRunCommands'],
          ] as const
        ).map(([field, key]) => (
          <label
            key={field}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              cursor: 'pointer',
              padding: '4px 0',
            }}
          >
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 500 }}>{t(key)}</div>
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)' }}>{t(`${key}Hint`)}</div>
            </div>
            <input
              type="checkbox"
              checked={draft.options[field]}
              onChange={e =>
                setDraft(d => ({
                  ...d,
                  options: { ...d.options, [field]: e.target.checked },
                }))
              }
            />
          </label>
        ))}
      </div>

      {/* Prompt Templates & Editable Role Prompts */}
      <PromptTemplateEditor
        settings={draft}
        localeActive={localeActive}
        onChange={setDraft}
        t={t}
      />

      {/* Channel & Model Unit Pricing */}
      <PricingEditor
        pricing={draft.pricing ?? DEFAULT_SETTINGS.pricing}
        catalog={bootstrap.catalog}
        localeActive={localeActive}
        onChange={pricing => setDraft(d => ({ ...d, pricing }))}
        t={t}
      />

      {/* Connected Catalog Overview */}
      <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontWeight: 600, fontSize: 13 }}>{t('settings.catalogTitle')}</span>
          <span className="dsh-orch-badge">
            {t('model.catalogCount', {
              providers: bootstrap.catalog.providers.length,
              models: bootstrap.catalog.totalModels,
            })}
          </span>
        </div>
        {bootstrap.catalog.providers.map(p => (
          <div
            key={p.id}
            style={{
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--orch-surface)',
              border: '1px solid var(--orch-border)',
              fontSize: 12,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
              <span>{p.name || p.id}</span>
              <span style={{ color: 'var(--orch-text-3)' }}>
                {p.error ? p.error : `${p.models.length} models`}
              </span>
            </div>
            {p.models.length > 0 && (
              <div style={{ color: 'var(--orch-text-2)', marginTop: 4, fontFamily: 'var(--orch-mono)', fontSize: 11.5 }}>
                {p.models.map(m => m.id).join(' · ')}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
