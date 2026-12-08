import type { ModelPricingRule, PricingConfig, PricingCurrency } from './types.js'

export const DEFAULT_USD_TO_CNY_RATE = 7.2
const MAX_PRICING_RULES = 100

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  displayCurrency: 'CNY',
  usdToCnyRate: DEFAULT_USD_TO_CNY_RATE,
  rules: [],
}

export interface PricingPreset {
  id: string
  name: { zh: string; en: string }
  provider: string
  model: string
  currency: PricingCurrency
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
  cacheWritePerMillion?: number
  label: string
}

export const PRICING_PRESETS: PricingPreset[] = [
  {
    id: 'deepseek-chat',
    name: { zh: 'DeepSeek 官方参考 (CNY)', en: 'DeepSeek Official Ref (CNY)' },
    provider: 'deepseek',
    model: 'deepseek-*',
    currency: 'CNY',
    inputPerMillion: 2,
    outputPerMillion: 8,
    cacheReadPerMillion: 0.2,
    label: 'DeepSeek Ref',
  },
  {
    id: 'google-gemini-pro',
    name: { zh: 'Google Gemini Pro 参考 (USD)', en: 'Google Gemini Pro Ref (USD)' },
    provider: 'google',
    model: 'gemini-*',
    currency: 'USD',
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.31,
    label: 'Gemini Pro Ref',
  },
  {
    id: 'google-gemini-flash',
    name: { zh: 'Google Gemini Flash 参考 (USD)', en: 'Google Gemini Flash Ref (USD)' },
    provider: 'google',
    model: 'gemini-*-flash*',
    currency: 'USD',
    inputPerMillion: 0.3,
    outputPerMillion: 2.5,
    cacheReadPerMillion: 0.075,
    label: 'Gemini Flash Ref',
  },
  {
    id: 'openai-gpt',
    name: { zh: 'OpenAI GPT 通用参考 (USD)', en: 'OpenAI GPT Ref (USD)' },
    provider: 'openai',
    model: '*',
    currency: 'USD',
    inputPerMillion: 2.5,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.625,
    label: 'OpenAI Ref',
  },
  {
    id: 'anthropic-claude',
    name: { zh: 'Anthropic Claude Sonnet 参考 (USD)', en: 'Claude Sonnet Ref (USD)' },
    provider: 'anthropic',
    model: 'claude-*',
    currency: 'USD',
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
    label: 'Claude Sonnet Ref',
  },
  {
    id: 'free-channel',
    name: { zh: '免费 / 额度包通道 (¥0)', en: 'Free / Quota Plan (¥0)' },
    provider: '*',
    model: '*',
    currency: 'CNY',
    inputPerMillion: 0,
    outputPerMillion: 0,
    cacheReadPerMillion: 0,
    label: 'Free / Quota',
  },
]

function clampPrice(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  if (value > 1_000_000) return 1_000_000
  return Math.round(value * 1_000_000) / 1_000_000
}

function clampExchangeRate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_USD_TO_CNY_RATE
  }
  const bounded = Math.min(1000, Math.max(0.01, value))
  return Math.round(bounded * 10_000) / 10_000
}

function normalizeCurrency(value: unknown, fallback: PricingCurrency = 'CNY'): PricingCurrency {
  return value === 'USD' ? 'USD' : value === 'CNY' ? 'CNY' : fallback
}

export function normalizePricingRule(raw: unknown, fallbackIndex = 0): ModelPricingRule | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const provider = typeof obj.provider === 'string' ? obj.provider.trim() : ''
  const model = typeof obj.model === 'string' ? obj.model.trim() : ''
  if (!provider && !model) return null

  const cleanProvider = provider || '*'
  const cleanModel = model || '*'
  const id =
    typeof obj.id === 'string' && obj.id.trim().length > 0
      ? obj.id.trim().slice(0, 80)
      : `rule-${fallbackIndex}-${cleanProvider}-${cleanModel}`
  const label =
    typeof obj.label === 'string' && obj.label.trim().length > 0
      ? obj.label.trim().slice(0, 80)
      : undefined

  const hasCacheWrite =
    obj.cacheWritePerMillion !== undefined &&
    obj.cacheWritePerMillion !== null &&
    obj.cacheWritePerMillion !== ''

  return {
    id,
    provider: cleanProvider,
    model: cleanModel,
    currency: normalizeCurrency(obj.currency, 'CNY'),
    inputPerMillion: clampPrice(obj.inputPerMillion),
    outputPerMillion: clampPrice(obj.outputPerMillion),
    cacheReadPerMillion: clampPrice(obj.cacheReadPerMillion),
    ...(hasCacheWrite ? { cacheWritePerMillion: clampPrice(obj.cacheWritePerMillion) } : {}),
    ...(label ? { label } : {}),
  }
}

export function normalizePricingConfig(raw: unknown): PricingConfig {
  if (!raw || typeof raw !== 'object') {
    return {
      displayCurrency: 'CNY',
      usdToCnyRate: DEFAULT_USD_TO_CNY_RATE,
      rules: [],
    }
  }
  const obj = raw as Record<string, unknown>
  const rawRules = Array.isArray(obj.rules) ? obj.rules : []
  const rules: ModelPricingRule[] = []
  for (let i = 0; i < rawRules.length && rules.length < MAX_PRICING_RULES; i += 1) {
    const normalized = normalizePricingRule(rawRules[i], i)
    if (normalized) rules.push(normalized)
  }
  return {
    displayCurrency: normalizeCurrency(obj.displayCurrency, 'CNY'),
    usdToCnyRate: clampExchangeRate(obj.usdToCnyRate),
    rules,
  }
}

export function globMatches(pattern: string, value: string): boolean {
  const cleanPattern = pattern.trim()
  if (!cleanPattern) return false
  if (cleanPattern === '*') return true
  const escaped = cleanPattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '.*')
  return new RegExp(`^${escaped}$`, 'i').test(value.trim())
}

function scorePatternMatch(pattern: string, value: string): { tier: 'exact' | 'glob' | 'wild'; literalLen: number } | null {
  const clean = pattern.trim()
  if (!clean) return null
  if (clean === '*') return { tier: 'wild', literalLen: 0 }
  if (!clean.includes('*')) {
    return clean.toLowerCase() === value.trim().toLowerCase()
      ? { tier: 'exact', literalLen: clean.length }
      : null
  }
  if (!globMatches(clean, value)) return null
  return { tier: 'glob', literalLen: clean.replace(/\*/g, '').length }
}

/**
 * Provider-first specificity rule matching:
 * exact/exact > exact/glob > exact/* > glob/exact > glob/glob > glob/* > asterisk/exact > asterisk/glob > asterisk/asterisk.
 */
export function matchPricingRule(
  provider: string,
  model: string,
  rules: readonly ModelPricingRule[],
): ModelPricingRule | undefined {
  let bestRule: ModelPricingRule | undefined
  let bestScore = -1

  for (const rule of rules) {
    const pMatch = scorePatternMatch(rule.provider, provider)
    if (!pMatch) continue
    const mMatch = scorePatternMatch(rule.model, model)
    if (!mMatch) continue

    let score = 0
    if (pMatch.tier === 'exact') {
      if (mMatch.tier === 'exact') score = 1000
      else if (mMatch.tier === 'glob') score = 800 + mMatch.literalLen
      else score = 600
    } else if (pMatch.tier === 'glob') {
      if (mMatch.tier === 'exact') score = 500 + pMatch.literalLen
      else if (mMatch.tier === 'glob') score = 400 + pMatch.literalLen + mMatch.literalLen
      else score = 300 + pMatch.literalLen
    } else {
      if (mMatch.tier === 'exact') score = 200
      else if (mMatch.tier === 'glob') score = 100 + mMatch.literalLen
      else score = 10
    }

    if (score > bestScore) {
      bestScore = score
      bestRule = rule
    }
  }

  return bestRule
}

export function roundCost(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0
  return Math.round(amount * 1_000_000) / 1_000_000
}

export function convertCurrency(
  amount: number,
  from: PricingCurrency,
  to: PricingCurrency,
  usdToCnyRate: number,
): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0
  if (from === to) return roundCost(amount)
  const rate = clampExchangeRate(usdToCnyRate)
  const converted = from === 'USD' && to === 'CNY' ? amount * rate : amount / rate
  return roundCost(converted)
}

export function estimateTokenCost(
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens?: number
  },
  provider: string,
  model: string,
  pricing: PricingConfig,
): { cost: number; currency: PricingCurrency; matched: boolean; rule?: ModelPricingRule } {
  const displayCurrency = pricing.displayCurrency ?? 'CNY'
  const rule = matchPricingRule(provider, model, pricing.rules ?? [])
  if (!rule) {
    return { cost: 0, currency: displayCurrency, matched: false }
  }

  const input = Math.max(0, usage.inputTokens || 0)
  const output = Math.max(0, usage.outputTokens || 0)
  const cacheRead = Math.max(0, usage.cacheReadTokens || 0)
  const cacheWrite = Math.max(0, usage.cacheWriteTokens || 0)
  const cacheWriteRate =
    rule.cacheWritePerMillion !== undefined ? rule.cacheWritePerMillion : rule.inputPerMillion
  const rawCost =
    (input * rule.inputPerMillion +
      output * rule.outputPerMillion +
      cacheRead * rule.cacheReadPerMillion +
      cacheWrite * cacheWriteRate) /
    1_000_000

  return {
    cost: convertCurrency(rawCost, rule.currency, displayCurrency, pricing.usdToCnyRate),
    currency: displayCurrency,
    matched: true,
    rule,
  }
}

export function formatCost(cost: number, currency: PricingCurrency, matched = true): string {
  if (!matched) return '—'
  const sym = currency === 'USD' ? '$' : '¥'
  const safe = Number.isFinite(cost) && cost > 0 ? cost : 0
  if (safe === 0) return `${sym}0.00`
  if (safe < 0.0001) return `<${sym}0.0001`
  if (safe < 0.01) return `${sym}${safe.toFixed(4)}`
  if (safe < 1) return `${sym}${safe.toFixed(3)}`
  return `${sym}${safe.toFixed(2)}`
}
