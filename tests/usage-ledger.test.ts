import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageLedgerStore } from '../src/host/usage-ledger.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-ledger-'))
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

describe('UsageLedgerStore', () => {
  it('filters by time ranges, aggregates models/roles/modes, and reloads from JSONL', () => {
    const dir = makeTempDir()
    const store = new UsageLedgerStore(dir)
    const now = new Date('2026-12-07T15:30:00').getTime()
    const hr = 3600 * 1000
    const day = 24 * hr

    // Today (1h ago) - 3-layer Turn 1 (first-pass APPROVE)
    store.record({
      timestamp: now - hr,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'sess-1',
      turn: 1,
      turnPromptPreview: 'Add login flow',
      round: 1,
      role: 'planner',
      phase: 'planning',
      provider: 'google',
      model: 'gemini-4-neon',
      inputTokens: 400,
      outputTokens: 200,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      totalTokens: 600,
      durationMs: 1000,
      status: 'completed',
    })
    store.record({
      timestamp: now - hr + 2000,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'sess-1',
      turn: 1,
      turnPromptPreview: 'Add login flow',
      round: 1,
      role: 'executor',
      phase: 'executing',
      provider: 'deepseek',
      model: 'deepseek-v4.1',
      inputTokens: 800,
      outputTokens: 400,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      totalTokens: 1200,
      durationMs: 2000,
      status: 'completed',
    })
    store.record({
      timestamp: now - hr + 5000,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'sess-1',
      turn: 1,
      turnPromptPreview: 'Add login flow',
      round: 1,
      role: 'reviewer',
      phase: 'reviewing',
      provider: 'google',
      model: 'gemini-4-neon',
      inputTokens: 600,
      outputTokens: 150,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 750,
      durationMs: 1500,
      status: 'completed',
    })
    store.attachReviewOutcome('sess-1', 1, 1, 'APPROVE', 96)

    // 3 days ago - 2-layer Turn 2
    store.record({
      timestamp: now - 3 * day,
      source: 'workbench',
      mode: 'two-layer',
      runId: 'run-2',
      turn: 1,
      turnPromptPreview: 'Quick script',
      round: 1,
      role: 'executor',
      phase: 'executor',
      provider: 'deepseek',
      model: 'deepseek-v4.1',
      inputTokens: 300,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 400,
      durationMs: 800,
      status: 'completed',
    })

    // 15 days ago - outside 7d, inside 30d
    store.record({
      timestamp: now - 15 * day,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'sess-2',
      turn: 1,
      turnPromptPreview: 'Old review',
      round: 1,
      role: 'reviewer',
      phase: 'reviewing',
      provider: 'google',
      model: 'gemini-4-neon',
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 600,
      durationMs: 900,
      status: 'completed',
      verdict: 'REQUEST_CHANGES',
      score: 70,
    })

    // Today range -> hourly timeline + only the 3 calls from today (cache included in totalTokens)
    const todayRep = store.queryAnalytics({ range: 'today' }, now)
    expect(todayRep.totals.calls).toBe(3)
    expect(todayRep.totals.totalInputTokens).toBe(2200)
    expect(todayRep.totals.totalTokens).toBe(2950)
    expect(todayRep.totals.firstPassApprovalRate).toBe(1)
    expect(todayRep.totals.cacheHitRate).toBeCloseTo(400 / (1800 + 400), 4)
    expect(todayRep.timeline[0].bucket).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:00$/)
    expect(todayRep.byModel[0].model).toBe('gemini-4-neon')
    expect(todayRep.byModel[0].totalTokens).toBe(1550)

    // 7d range -> daily timeline + 4 calls (excludes 15d old)
    const sevenRep = store.queryAnalytics({ range: '7d' }, now)
    expect(sevenRep.totals.calls).toBe(4)
    expect(sevenRep.byMode['two-layer'].calls).toBe(1)
    expect(sevenRep.byMode['three-layer'].calls).toBe(3)
    expect(sevenRep.timeline[0].bucket).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    // 30d range -> all 5 calls, 1st-pass approval rate = 1/2 = 0.5
    const thirtyRep = store.queryAnalytics({ range: '30d' }, now)
    expect(thirtyRep.totals.calls).toBe(5)
    expect(thirtyRep.totals.firstPassApprovalRate).toBe(0.5)

    // Custom date range & search filter
    const customRep = store.queryAnalytics(
      { range: 'custom', from: now - 4 * day, to: now - 2 * day, search: 'script' },
      now,
    )
    expect(customRep.totals.calls).toBe(1)
    expect(customRep.recentTurns[0].promptPreview).toBe('Quick script')

    // Session report
    const sessRep = store.getSessionReport('sess-1')
    expect(sessRep.turns).toHaveLength(1)
    expect(sessRep.turns[0].verdict).toBe('APPROVE')
    expect(sessRep.turns[0].steps.map(s => s.role)).toEqual(['planner', 'executor', 'reviewer'])

    // Reload from disk
    const reloaded = new UsageLedgerStore(dir)
    expect(reloaded.listEntries()).toHaveLength(5)
    expect(reloaded.getSessionReport('sess-1').turns[0].score).toBe(96)

    // Clear
    reloaded.clear()
    expect(reloaded.listEntries()).toHaveLength(0)
  })

  it('includes cacheReadTokens and cacheWriteTokens without double-counting, upgrades legacy JSONL, and preserves larger authoritative totals', () => {
    const dir = makeTempDir()
    const now = new Date('2026-12-07T16:00:00').getTime()

    // Pre-populate disk with a legacy JSONL entry whose totalTokens omitted cache
    const legacyEntry = {
      id: 'legacy-1',
      timestamp: now - 30_000,
      source: 'chat',
      mode: 'two-layer',
      sessionId: 'sess-cache',
      turn: 1,
      turnPromptPreview: 'Legacy entry without cached total',
      round: 1,
      role: 'planner',
      phase: 'planning',
      provider: 'anthropic',
      model: 'claude-sonnet',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheWriteTokens: 200,
      totalTokens: 150,
      durationMs: 1100,
      status: 'completed',
    }
    writeFileSync(path.join(dir, 'usage-ledger.jsonl'), `${JSON.stringify(legacyEntry)}\n`, 'utf8')

    const store = new UsageLedgerStore(dir)
    const entries = store.listEntries()
    expect(entries).toHaveLength(1)
    // Legacy record upgraded: 100 + 50 + 800 + 200 = 1150
    expect(entries[0].totalTokens).toBe(1150)

    // Entry where provider already included cache in totalTokens -> must NOT double-count
    store.record({
      timestamp: now - 20_000,
      source: 'chat',
      mode: 'two-layer',
      sessionId: 'sess-cache',
      turn: 1,
      turnPromptPreview: 'Legacy entry without cached total',
      round: 1,
      role: 'executor',
      phase: 'executing',
      provider: 'google',
      model: 'gemini-4-neon',
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      totalTokens: 800,
      durationMs: 900,
      status: 'completed',
    })

    // Entry where provider reports larger authoritative totalTokens (e.g., extra reasoning tokens)
    store.record({
      timestamp: now - 10_000,
      source: 'chat',
      mode: 'two-layer',
      sessionId: 'sess-cache',
      turn: 2,
      turnPromptPreview: 'Authoritative larger total',
      round: 1,
      role: 'planner',
      phase: 'planning',
      provider: 'google',
      model: 'gemini-4-neon',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
      totalTokens: 420,
      durationMs: 700,
      status: 'completed',
    })

    const rep = store.queryAnalytics({ range: 'all' }, now)
    // Total: 1150 + 800 + 420 = 2370; Total Input = (100+800+200) + (200+500) + (100+100+50) = 2050
    expect(rep.totals.totalTokens).toBe(2370)
    expect(rep.totals.totalInputTokens).toBe(2050)
    expect(rep.totals.cacheReadTokens).toBe(1400)
    expect(rep.totals.cacheWriteTokens).toBe(250)
    expect(rep.totals.cacheHitRate).toBeCloseTo(1400 / 2050, 5)

    const anthropic = rep.byModel.find(m => m.provider === 'anthropic')!
    expect(anthropic.totalInputTokens).toBe(1100)
    expect(anthropic.totalTokens).toBe(1150)
    expect(anthropic.cacheHitRate).toBeCloseTo(800 / 1100, 5)

    expect(rep.byRole.planner.cacheReadTokens).toBe(900)
    expect(rep.byRole.planner.cacheWriteTokens).toBe(250)
    expect(rep.byRole.planner.totalInputTokens).toBe(1350)
    expect(rep.byRole.planner.totalTokens).toBe(1570)
    expect(rep.byMode['two-layer'].totalTokens).toBe(2370)
    expect(rep.timeline[0].totalInputTokens).toBe(2050)
    expect(rep.timeline[0].cacheReadTokens).toBe(1400)
    expect(rep.timeline[0].cacheWriteTokens).toBe(250)

    const sessRep = store.getSessionReport('sess-cache')
    expect(sessRep.turns[0].totalInputTokens).toBe(1800)
    expect(sessRep.turns[0].cacheWriteTokens).toBe(200)
    expect(sessRep.turns[0].totalTokens).toBe(1950)
    expect(sessRep.turns[0].steps[0].totalInputTokens).toBe(1100)
    expect(sessRep.turns[0].steps[0].cacheWriteTokens).toBe(200)
    expect(sessRep.turns[0].steps[0].totalTokens).toBe(1150)
  })
})
