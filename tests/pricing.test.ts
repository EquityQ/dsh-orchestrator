import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageLedgerStore } from '../src/host/usage-ledger.js'
import {
  convertCurrency,
  estimateTokenCost,
  formatCost,
  matchPricingRule,
  normalizePricingConfig,
} from '../src/shared/pricing.js'
import type { PricingConfig } from '../src/shared/types.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-pricing-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup race.
    }
  }
})

describe('Pricing utilities and UsageLedgerStore cost estimation', () => {
  it('normalizes pricing rules, clamps bounds, and drops invalid empty entries', () => {
    const config = normalizePricingConfig({
      displayCurrency: 'USD',
      usdToCnyRate: -5,
      rules: [
        null,
        { provider: '', model: '', currency: 'USD', inputPerMillion: 1 },
        {
          id: 'r1',
          provider: ' google ',
          model: ' gemini-* ',
          currency: 'USD',
          inputPerMillion: 1.25,
          outputPerMillion: -10,
          cacheReadPerMillion: 0.31,
        },
      ],
    })

    expect(config.displayCurrency).toBe('USD')
    expect(config.usdToCnyRate).toBe(7.2)
    expect(config.rules).toHaveLength(1)
    expect(config.rules[0].provider).toBe('google')
    expect(config.rules[0].model).toBe('gemini-*')
    expect(config.rules[0].outputPerMillion).toBe(0)
  })

  it('matches pricing rules by provider-first specificity and converts currencies', () => {
    const pricing: PricingConfig = {
      displayCurrency: 'CNY',
      usdToCnyRate: 7.2,
      rules: [
        {
          id: 'global-fallback',
          provider: '*',
          model: '*',
          currency: 'CNY',
          inputPerMillion: 1,
          outputPerMillion: 2,
          cacheReadPerMillion: 0,
        },
        {
          id: 'global-exact-model',
          provider: '*',
          model: 'gemini-4-neon',
          currency: 'USD',
          inputPerMillion: 2,
          outputPerMillion: 8,
          cacheReadPerMillion: 0.5,
        },
        {
          id: 'provider-wildcard',
          provider: 'google',
          model: '*',
          currency: 'USD',
          inputPerMillion: 1.5,
          outputPerMillion: 6,
          cacheReadPerMillion: 0.3,
        },
        {
          id: 'provider-glob',
          provider: 'google',
          model: 'gemini-*',
          currency: 'USD',
          inputPerMillion: 1.2,
          outputPerMillion: 5,
          cacheReadPerMillion: 0.25,
        },
        {
          id: 'exact-hit',
          provider: 'google',
          model: 'gemini-4-neon',
          currency: 'USD',
          inputPerMillion: 1.25,
          outputPerMillion: 10,
          cacheReadPerMillion: 0.31,
          label: 'Gemini 4 Exact',
        },
      ],
    }

    expect(matchPricingRule('google', 'gemini-4-neon', pricing.rules)?.id).toBe('exact-hit')
    expect(matchPricingRule('google', 'gemini-4-flash', pricing.rules)?.id).toBe('provider-glob')
    expect(matchPricingRule('google', 'custom-other', pricing.rules)?.id).toBe('provider-wildcard')
    expect(matchPricingRule('other-proxy', 'gemini-4-neon', pricing.rules)?.id).toBe(
      'global-exact-model',
    )
    expect(matchPricingRule('unknown', 'unknown', pricing.rules)?.id).toBe('global-fallback')

    expect(convertCurrency(1, 'USD', 'CNY', 7.2)).toBe(7.2)
    expect(convertCurrency(7.2, 'CNY', 'USD', 7.2)).toBe(1)

    const est = estimateTokenCost(
      { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 1_000_000 },
      'google',
      'gemini-4-neon',
      pricing,
    )
    // USD = 1.25 + 5 + 0.31 = 6.56; CNY = 6.56 * 7.2 = 47.232
    expect(est.matched).toBe(true)
    expect(est.currency).toBe('CNY')
    expect(est.cost).toBe(47.232)

    const unpriced = estimateTokenCost(
      { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0 },
      'google',
      'gemini-4-neon',
      { displayCurrency: 'CNY', usdToCnyRate: 7.2, rules: [] },
    )
    expect(unpriced.matched).toBe(false)
    expect(unpriced.cost).toBe(0)

    expect(formatCost(0, 'CNY', false)).toBe('—')
    expect(formatCost(0, 'CNY', true)).toBe('¥0.00')
    expect(formatCost(0.00005, 'USD', true)).toBe('<$0.0001')
    expect(formatCost(0.0042, 'CNY', true)).toBe('¥0.0042')
    expect(formatCost(0.128, 'USD', true)).toBe('$0.128')
    expect(formatCost(12.5, 'CNY', true)).toBe('¥12.50')
  })

  it('aggregates estimatedCost across totals, byModel, byRole, byMode, and session reports', () => {
    const dir = makeTempDir()
    const store = new UsageLedgerStore(dir)
    const now = Date.now()

    store.record({
      timestamp: now - 10_000,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'sess-cost',
      turn: 1,
      turnPromptPreview: 'Check cost rollup',
      round: 1,
      role: 'planner',
      phase: 'planning',
      provider: 'google',
      model: 'gemini-4-neon',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 1_000_000,
      durationMs: 1200,
      status: 'completed',
    })
    store.record({
      timestamp: now - 5_000,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'sess-cost',
      turn: 1,
      turnPromptPreview: 'Check cost rollup',
      round: 1,
      role: 'executor',
      phase: 'executing',
      provider: 'deepseek',
      model: 'deepseek-v4.1',
      inputTokens: 0,
      outputTokens: 500_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 500_000,
      durationMs: 1400,
      status: 'completed',
    })
    store.record({
      timestamp: now - 1_000,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'sess-cost',
      turn: 1,
      turnPromptPreview: 'Check cost rollup',
      round: 1,
      role: 'reviewer',
      phase: 'reviewing',
      provider: 'unpriced-proxy',
      model: 'custom-model',
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 12_000,
      durationMs: 900,
      status: 'completed',
      verdict: 'APPROVE',
    })

    const pricing: PricingConfig = {
      displayCurrency: 'CNY',
      usdToCnyRate: 7.2,
      rules: [
        {
          id: 'g',
          provider: 'google',
          model: 'gemini-*',
          currency: 'USD',
          inputPerMillion: 1,
          outputPerMillion: 4,
          cacheReadPerMillion: 0,
        },
        {
          id: 'd',
          provider: 'deepseek',
          model: '*',
          currency: 'CNY',
          inputPerMillion: 2,
          outputPerMillion: 8,
          cacheReadPerMillion: 0,
        },
      ],
    }

    const rep = store.queryAnalytics({ range: 'all' }, now, pricing)
    // Planner = $1 * 7.2 = 7.2 CNY; Executor = 0.5M * 8 = 4 CNY; Reviewer = unpriced
    expect(rep.totals.pricedCalls).toBe(2)
    expect(rep.totals.unpricedCalls).toBe(1)
    expect(rep.totals.costCurrency).toBe('CNY')
    expect(rep.totals.estimatedCost).toBe(11.2)
    expect(rep.byRole.planner.estimatedCost).toBe(7.2)
    expect(rep.byRole.executor.estimatedCost).toBe(4)
    expect(rep.byRole.reviewer.estimatedCost).toBe(0)
    expect(rep.byMode['three-layer'].estimatedCost).toBe(11.2)
    expect(rep.recentTurns[0].pricedSteps).toBe(2)
    expect(rep.recentTurns[0].estimatedCost).toBe(11.2)

    const unpricedModel = rep.byModel.find(m => m.provider === 'unpriced-proxy')!
    expect(unpricedModel.costMatched).toBe(false)
    expect(unpricedModel.estimatedCost).toBe(0)

    const sessRep = store.getSessionReport('sess-cost', undefined, pricing)
    expect(sessRep.totals.estimatedCost).toBe(11.2)
    expect(sessRep.turns[0].steps[0].costMatched).toBe(true)
    expect(sessRep.turns[0].steps[2].costMatched).toBe(false)
  })

  it('prices cacheWriteTokens with explicit cacheWritePerMillion or falls back to inputPerMillion', () => {
    const dir = makeTempDir()
    const store = new UsageLedgerStore(dir)
    const now = Date.now()

    const config = normalizePricingConfig({
      displayCurrency: 'USD',
      usdToCnyRate: 7.2,
      rules: [
        {
          id: 'anthropic-explicit',
          provider: 'anthropic',
          model: 'claude-*',
          currency: 'USD',
          inputPerMillion: 3,
          outputPerMillion: 15,
          cacheReadPerMillion: 0.3,
          cacheWritePerMillion: 3.75,
        },
        {
          id: 'fallback-rule',
          provider: 'openai',
          model: '*',
          currency: 'USD',
          inputPerMillion: 2,
          outputPerMillion: 8,
          cacheReadPerMillion: 0.5,
        },
      ],
    })

    expect(config.rules[0].cacheWritePerMillion).toBe(3.75)
    expect(config.rules[1].cacheWritePerMillion).toBeUndefined()

    // Explicit cacheWritePerMillion: 1M*3 + 0 + 1M*0.3 + 1M*3.75 = $7.05
    const explicitEst = estimateTokenCost(
      {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
      },
      'anthropic',
      'claude-sonnet',
      config,
    )
    expect(explicitEst.cost).toBe(7.05)

    // Omitted cacheWritePerMillion falls back to inputPerMillion: 1M*2 + 0 + 1M*0.5 + 1M*2 = $4.5
    const fallbackEst = estimateTokenCost(
      {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
      },
      'openai',
      'gpt-5',
      config,
    )
    expect(fallbackEst.cost).toBe(4.5)

    // UsageLedgerStore includes cacheWriteTokens in aggregated cost
    store.record({
      timestamp: now - 2000,
      source: 'chat',
      mode: 'two-layer',
      sessionId: 'sess-cw',
      turn: 1,
      turnPromptPreview: 'Cache write billing',
      round: 1,
      role: 'planner',
      phase: 'planning',
      provider: 'anthropic',
      model: 'claude-sonnet',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      totalTokens: 3_000_000,
      durationMs: 1000,
      status: 'completed',
    })

    const rep = store.queryAnalytics({ range: 'all' }, now, config)
    expect(rep.totals.estimatedCost).toBe(7.05)
    expect(rep.totals.totalTokens).toBe(3_000_000)
  })
})
