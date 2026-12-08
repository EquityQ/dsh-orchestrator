import { useState } from 'react'
import { DEFAULT_USD_TO_CNY_RATE, PRICING_PRESETS } from '../../shared/pricing.js'
import type {
  ModelCatalogSnapshot,
  ModelPricingRule,
  PricingConfig,
  PricingCurrency,
} from '../../shared/types.js'
import type { TranslateFn } from '../i18n.js'
import { PlusIcon, TrashIcon } from '../icons.js'

interface PricingEditorProps {
  pricing: PricingConfig
  catalog: ModelCatalogSnapshot
  localeActive?: string
  onChange: (next: PricingConfig) => void
  t: TranslateFn
}

function makeRuleId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export function PricingEditor({
  pricing,
  catalog,
  localeActive = 'zh',
  onChange,
  t,
}: PricingEditorProps) {
  const [catalogPick, setCatalogPick] = useState('')
  const [presetPick, setPresetPick] = useState('')
  const lang: 'zh' | 'en' = localeActive.startsWith('en') ? 'en' : 'zh'
  const rules = pricing?.rules ?? []
  const displayCurrency: PricingCurrency = pricing?.displayCurrency ?? 'CNY'
  const usdToCnyRate = pricing?.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE

  const updateRule = (id: string, patch: Partial<ModelPricingRule>) => {
    onChange({
      displayCurrency,
      usdToCnyRate,
      rules: rules.map(r => (r.id === id ? { ...r, ...patch } : r)),
    })
  }

  const removeRule = (id: string) => {
    onChange({
      displayCurrency,
      usdToCnyRate,
      rules: rules.filter(r => r.id !== id),
    })
  }

  const appendRule = (rule: Omit<ModelPricingRule, 'id'>) => {
    onChange({
      displayCurrency,
      usdToCnyRate,
      rules: [...rules, { ...rule, id: makeRuleId() }],
    })
  }

  const handleCatalogPick = (val: string) => {
    setCatalogPick('')
    if (!val) return
    const sep = val.indexOf('::')
    if (sep < 0) return
    const provider = val.slice(0, sep)
    const model = val.slice(sep + 2)
    appendRule({
      provider,
      model,
      currency: displayCurrency,
      inputPerMillion: 0,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
    })
  }

  const handlePresetPick = (presetId: string) => {
    setPresetPick('')
    const found = PRICING_PRESETS.find(p => p.id === presetId)
    if (!found) return
    appendRule({
      provider: found.provider,
      model: found.model,
      currency: found.currency,
      inputPerMillion: found.inputPerMillion,
      outputPerMillion: found.outputPerMillion,
      cacheReadPerMillion: found.cacheReadPerMillion,
      ...(found.cacheWritePerMillion !== undefined
        ? { cacheWritePerMillion: found.cacheWritePerMillion }
        : {}),
      label: found.label,
    })
  }

  const parseNum = (raw: string): number => {
    const num = Number(raw)
    if (!Number.isFinite(num) || num < 0) return 0
    return num
  }

  return (
    <div
      id="orch-pricing-section"
      className="dsh-orch-card"
      style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <div style={{ fontWeight: 600, fontSize: 13.5 }}>{t('pricing.title')}</div>
          <div style={{ fontSize: 12, color: 'var(--orch-text-3)', marginTop: 2 }}>
            {t('pricing.subtitle')}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <span style={{ color: 'var(--orch-text-2)' }}>{t('pricing.displayCurrency')}</span>
            <div className="dsh-orch-effort-row">
              {(['CNY', 'USD'] as const).map(cur => (
                <button
                  key={cur}
                  type="button"
                  className="dsh-orch-pill-btn"
                  data-active={displayCurrency === cur}
                  onClick={() =>
                    onChange({
                      displayCurrency: cur,
                      usdToCnyRate,
                      rules,
                    })
                  }
                >
                  {cur === 'CNY' ? '¥ CNY' : '$ USD'}
                </button>
              ))}
            </div>
          </div>

          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12,
              color: 'var(--orch-text-2)',
            }}
          >
            <span>{t('pricing.exchangeRate')}</span>
            <input
              type="number"
              step="0.05"
              min="0.01"
              className="dsh-orch-input dsh-orch-pricing-num"
              style={{ width: 68 }}
              value={usdToCnyRate}
              onChange={e => {
                const nextRate = Number(e.target.value)
                onChange({
                  displayCurrency,
                  usdToCnyRate: Number.isFinite(nextRate) && nextRate > 0 ? nextRate : 7.2,
                  rules,
                })
              }}
            />
            <span>CNY</span>
          </label>
        </div>
      </div>

      {/* Quick-add toolbar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {catalog.providers.length > 0 && (
          <select
            className="dsh-orch-select"
            style={{ width: 'auto', minWidth: 195 }}
            value={catalogPick}
            onChange={e => handleCatalogPick(e.target.value)}
          >
            <option value="">{t('pricing.addFromCatalog')}</option>
            {catalog.providers.map(p => (
              <optgroup key={p.id} label={p.name || p.id}>
                <option value={`${p.id}::*`}>
                  {p.id}/* — {t('pricing.channelAll')}
                </option>
                {p.models.map(m => (
                  <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                    {p.id}/{m.id}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        )}

        <select
          className="dsh-orch-select"
          style={{ width: 'auto', minWidth: 190 }}
          value={presetPick}
          onChange={e => handlePresetPick(e.target.value)}
        >
          <option value="">{t('pricing.addPreset')}</option>
          {PRICING_PRESETS.map(p => (
            <option key={p.id} value={p.id}>
              {p.name[lang]}
            </option>
          ))}
        </select>

        <button
          type="button"
          className="dsh-orch-btn"
          onClick={() =>
            appendRule({
              provider: '*',
              model: '*',
              currency: displayCurrency,
              inputPerMillion: 0,
              outputPerMillion: 0,
              cacheReadPerMillion: 0,
            })
          }
        >
          <PlusIcon size={13} />
          {t('pricing.addCustom')}
        </button>
      </div>

      {/* Rules table */}
      {rules.length === 0 ? (
        <div
          style={{
            padding: '14px 12px',
            borderRadius: 8,
            border: '1px dashed var(--orch-border-strong)',
            background: 'var(--orch-surface)',
            fontSize: 12,
            color: 'var(--orch-text-3)',
          }}
        >
          {t('pricing.empty')}
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="dsh-orch-pricing-table">
            <thead>
              <tr>
                <th>{t('pricing.colProvider')}</th>
                <th>{t('pricing.colModel')}</th>
                <th>{t('pricing.colCurrency')}</th>
                <th>{t('pricing.colInput')}</th>
                <th>{t('pricing.colOutput')}</th>
                <th>{t('pricing.colCache')}</th>
                <th>{t('pricing.colCacheWrite')}</th>
                <th style={{ width: 32 }} />
              </tr>
            </thead>
            <tbody>
              {rules.map(rule => (
                <tr key={rule.id}>
                  <td>
                    <input
                      type="text"
                      className="dsh-orch-input"
                      style={{ minWidth: 105, fontFamily: 'var(--orch-mono)', fontSize: 11.5 }}
                      value={rule.provider}
                      onChange={e => updateRule(rule.id, { provider: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      type="text"
                      className="dsh-orch-input"
                      style={{ minWidth: 135, fontFamily: 'var(--orch-mono)', fontSize: 11.5 }}
                      value={rule.model}
                      onChange={e => updateRule(rule.id, { model: e.target.value })}
                    />
                  </td>
                  <td>
                    <select
                      className="dsh-orch-select"
                      style={{ width: 74, fontSize: 11.5 }}
                      value={rule.currency}
                      onChange={e =>
                        updateRule(rule.id, {
                          currency: e.target.value === 'USD' ? 'USD' : 'CNY',
                        })
                      }
                    >
                      <option value="CNY">CNY</option>
                      <option value="USD">USD</option>
                    </select>
                  </td>
                  <td>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className="dsh-orch-input dsh-orch-pricing-num"
                      value={rule.inputPerMillion}
                      onChange={e =>
                        updateRule(rule.id, { inputPerMillion: parseNum(e.target.value) })
                      }
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className="dsh-orch-input dsh-orch-pricing-num"
                      value={rule.outputPerMillion}
                      onChange={e =>
                        updateRule(rule.id, { outputPerMillion: parseNum(e.target.value) })
                      }
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className="dsh-orch-input dsh-orch-pricing-num"
                      value={rule.cacheReadPerMillion}
                      onChange={e =>
                        updateRule(rule.id, { cacheReadPerMillion: parseNum(e.target.value) })
                      }
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className="dsh-orch-input dsh-orch-pricing-num"
                      placeholder={String(rule.inputPerMillion)}
                      value={rule.cacheWritePerMillion ?? ''}
                      onChange={e => {
                        const val = e.target.value
                        updateRule(rule.id, {
                          cacheWritePerMillion: val === '' ? undefined : parseNum(val),
                        })
                      }}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="dsh-orch-btn-ghost"
                      title={t('action.delete')}
                      onClick={() => removeRule(rule.id)}
                    >
                      <TrashIcon size={12} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div style={{ fontSize: 11.5, color: 'var(--orch-text-3)', lineHeight: 1.5 }}>
        {t('pricing.formulaHint')}
      </div>
    </div>
  )
}
