import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { computeTotalInputTokens, normalizeTokenUsage } from '../shared/defaults.js'
import { DEFAULT_PRICING_CONFIG, estimateTokenCost, roundCost } from '../shared/pricing.js'
import type {
  OrchestrationMode,
  PricingConfig,
  ReviewVerdict,
  SessionOverrideState,
  SessionUsageReport,
  StageRole,
  TurnAttributionRecord,
  TurnAttributionStep,
  UsageAnalyticsReport,
  UsageLedgerEntry,
  UsageModelStats,
  UsageQueryFilter,
  UsageRoleStats,
  UsageTimelineBucket,
  UsageTimeRangePreset,
} from '../shared/types.js'

const MAX_LEDGER_ENTRIES = 10_000

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function localDayStartMs(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function resolveTimeBounds(
  filter: UsageQueryFilter,
  now = Date.now(),
): { range: UsageTimeRangePreset; from?: number; to?: number } {
  const range: UsageTimeRangePreset = filter.range ?? '7d'
  switch (range) {
    case 'today':
      return { range, from: localDayStartMs(now), to: now }
    case '24h':
      return { range, from: now - 24 * 60 * 60 * 1000, to: now }
    case '7d':
      return { range, from: now - 7 * 24 * 60 * 60 * 1000, to: now }
    case '30d':
      return { range, from: now - 30 * 24 * 60 * 60 * 1000, to: now }
    case 'custom':
      return { range, from: filter.from, to: filter.to }
    case 'all':
    default:
      return { range: 'all' }
  }
}

function emptyRoleStats(): UsageRoleStats {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 0,
    totalTokens: 0,
    avgDurationMs: 0,
    sharePct: 0,
    estimatedCost: 0,
  }
}

function turnKeyOf(entry: UsageLedgerEntry): string {
  const scope = entry.sessionId ?? entry.runId ?? entry.id
  return `${scope}::${entry.turn ?? 1}`
}

function atomicWriteFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, filePath)
}

/**
 * Persistent append-first JSONL ledger recording per-call, per-turn, and per-model
 * usage and attribution across both DSH direct chat and Orchestrator Workbench.
 */
export class UsageLedgerStore {
  readonly filePath: string
  private entries: UsageLedgerEntry[] = []

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'usage-ledger.jsonl')
    mkdirSync(dataDir, { recursive: true })
    this.load()
  }

  private load(): void {
    if (!existsSync(this.filePath)) return
    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch {
      return
    }
    const loaded: UsageLedgerEntry[] = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as UsageLedgerEntry
        if (
          parsed &&
          typeof parsed.id === 'string' &&
          typeof parsed.timestamp === 'number' &&
          typeof parsed.provider === 'string' &&
          typeof parsed.model === 'string'
        ) {
          const normalized = normalizeTokenUsage(parsed)
          loaded.push({
            ...parsed,
            ...normalized,
            durationMs: Math.max(
              0,
              typeof parsed.durationMs === 'number' && Number.isFinite(parsed.durationMs)
                ? parsed.durationMs
                : 0,
            ),
          })
        }
      } catch {
        // Ignore corrupted line.
      }
    }
    this.entries = loaded.slice(-MAX_LEDGER_ENTRIES)
  }

  private rewriteAll(): void {
    const content =
      this.entries.length === 0
        ? ''
        : `${this.entries.map(e => JSON.stringify(e)).join('\n')}\n`
    atomicWriteFile(this.filePath, content)
  }

  record(input: Omit<UsageLedgerEntry, 'id'> & { id?: string }): UsageLedgerEntry {
    const normalized = normalizeTokenUsage(input)
    const entry: UsageLedgerEntry = {
      ...input,
      id: input.id ?? randomUUID(),
      ...normalized,
      durationMs: Math.max(0, input.durationMs || 0),
    }

    this.entries.push(entry)
    if (this.entries.length > MAX_LEDGER_ENTRIES) {
      this.entries = this.entries.slice(-MAX_LEDGER_ENTRIES)
      this.rewriteAll()
    } else {
      mkdirSync(path.dirname(this.filePath), { recursive: true })
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8')
    }
    return structuredClone(entry)
  }

  attachReviewOutcome(
    sessionId: string,
    turn: number,
    round: number,
    verdict: ReviewVerdict,
    score?: number,
  ): UsageLedgerEntry | undefined {
    let target: UsageLedgerEntry | undefined
    const isReviewPhaseEntry = (candidate: UsageLedgerEntry): boolean =>
      candidate.role === 'reviewer' || candidate.phase === 'final_review'

    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const candidate = this.entries[i]
      if (
        candidate.sessionId === sessionId &&
        candidate.turn === turn &&
        isReviewPhaseEntry(candidate) &&
        candidate.round === round
      ) {
        target = candidate
        break
      }
    }
    if (!target) {
      for (let i = this.entries.length - 1; i >= 0; i -= 1) {
        const candidate = this.entries[i]
        if (
          candidate.sessionId === sessionId &&
          candidate.turn === turn &&
          isReviewPhaseEntry(candidate)
        ) {
          target = candidate
          break
        }
      }
    }
    if (!target) return undefined

    target.verdict = verdict
    if (score !== undefined) target.score = score
    this.rewriteAll()
    return structuredClone(target)
  }

  clear(): void {
    this.entries = []
    this.rewriteAll()
  }

  listEntries(): UsageLedgerEntry[] {
    return structuredClone(this.entries)
  }

  queryAnalytics(
    filter: UsageQueryFilter = {},
    now = Date.now(),
    pricing: PricingConfig = DEFAULT_PRICING_CONFIG,
  ): UsageAnalyticsReport {
    const bounds = resolveTimeBounds(filter, now)
    const filtered = this.filterEntries(filter, bounds.from, bounds.to)
    return this.aggregate(filtered, bounds.range, bounds.from, bounds.to, 100, pricing)
  }

  getSessionReport(
    sessionId: string,
    activeState?: SessionUsageReport['activeState'],
    pricing: PricingConfig = DEFAULT_PRICING_CONFIG,
    override?: SessionOverrideState,
  ): SessionUsageReport {
    const matching = this.entries.filter(e => e.sessionId === sessionId)
    const agg = this.aggregate(matching, 'all', undefined, undefined, 500, pricing)
    const turns = [...agg.recentTurns].sort((a, b) => a.turn - b.turn || a.startedAt - b.startedAt)
    return {
      sessionId,
      ...(activeState ? { activeState } : {}),
      ...(override ? { override } : {}),
      totals: agg.totals,
      byModel: agg.byModel,
      turns,
    }
  }

  private filterEntries(
    filter: UsageQueryFilter,
    from?: number,
    to?: number,
  ): UsageLedgerEntry[] {
    const search = filter.search?.trim().toLowerCase() || ''
    return this.entries.filter(entry => {
      if (from !== undefined && entry.timestamp < from) return false
      if (to !== undefined && entry.timestamp > to) return false
      if (filter.mode && filter.mode !== 'all' && entry.mode !== filter.mode) return false
      if (filter.source && filter.source !== 'all' && entry.source !== filter.source) return false
      if (filter.sessionId && entry.sessionId !== filter.sessionId) return false
      if (search) {
        const haystack = [
          entry.turnPromptPreview ?? '',
          entry.provider,
          entry.model,
          entry.sessionId ?? '',
          entry.runId ?? '',
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(search)) return false
      }
      return true
    })
  }

  private aggregate(
    list: UsageLedgerEntry[],
    range: UsageTimeRangePreset,
    from: number | undefined,
    to: number | undefined,
    maxTurns: number,
    pricing: PricingConfig = DEFAULT_PRICING_CONFIG,
  ): UsageAnalyticsReport {
    const displayCurrency = pricing.displayCurrency ?? 'CNY'
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let totalTokens = 0
    let totalDurationMs = 0
    let estimatedCost = 0
    let pricedCalls = 0
    let unpricedCalls = 0

    const sessionSet = new Set<string>()
    const modelAccum = new Map<
      string,
      {
        provider: string
        model: string
        calls: number
        inputTokens: number
        outputTokens: number
        cacheReadTokens: number
        cacheWriteTokens: number
        totalInputTokens: number
        totalTokens: number
        durationMs: number
        estimatedCost: number
        costMatched: boolean
        matchedRuleLabel?: string
        roles: Set<StageRole>
        modes: Set<OrchestrationMode>
      }
    >()

    const roleAccum: Record<
      StageRole,
      {
        calls: number
        input: number
        output: number
        cacheRead: number
        cacheWrite: number
        totalInput: number
        total: number
        duration: number
        estimatedCost: number
      }
    > = {
      planner: {
        calls: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalInput: 0,
        total: 0,
        duration: 0,
        estimatedCost: 0,
      },
      executor: {
        calls: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalInput: 0,
        total: 0,
        duration: 0,
        estimatedCost: 0,
      },
      reviewer: {
        calls: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalInput: 0,
        total: 0,
        duration: 0,
        estimatedCost: 0,
      },
    }

    const modeTurnSets: Record<OrchestrationMode, Set<string>> = {
      'two-layer': new Set(),
      'three-layer': new Set(),
    }
    const modeStats: Record<
      OrchestrationMode,
      { calls: number; totalTokens: number; estimatedCost: number }
    > = {
      'two-layer': { calls: 0, totalTokens: 0, estimatedCost: 0 },
      'three-layer': { calls: 0, totalTokens: 0, estimatedCost: 0 },
    }

    const useHourly =
      range === 'today' ||
      range === '24h' ||
      (range === 'custom' && from !== undefined && to !== undefined && to - from <= 48 * 3600 * 1000)

    const bucketMap = new Map<string, UsageTimelineBucket>()
    const turnMap = new Map<string, TurnAttributionRecord>()

    for (const entry of list) {
      const u = normalizeTokenUsage(entry)
      const entryTotalInput = computeTotalInputTokens(u)
      const costInfo = estimateTokenCost(
        {
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cacheReadTokens: u.cacheReadTokens,
          cacheWriteTokens: u.cacheWriteTokens,
        },
        entry.provider,
        entry.model,
        pricing,
      )
      if (costInfo.matched) {
        pricedCalls += 1
        estimatedCost += costInfo.cost
      } else {
        unpricedCalls += 1
      }

      inputTokens += u.inputTokens
      outputTokens += u.outputTokens
      cacheReadTokens += u.cacheReadTokens
      cacheWriteTokens += u.cacheWriteTokens
      totalTokens += u.totalTokens
      totalDurationMs += entry.durationMs

      if (entry.sessionId) sessionSet.add(`s:${entry.sessionId}`)
      else if (entry.runId) sessionSet.add(`r:${entry.runId}`)

      // Model stats
      const mKey = `${entry.provider}\0${entry.model}`
      let mAgg = modelAccum.get(mKey)
      if (!mAgg) {
        mAgg = {
          provider: entry.provider,
          model: entry.model,
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalInputTokens: 0,
          totalTokens: 0,
          durationMs: 0,
          estimatedCost: 0,
          costMatched: false,
          roles: new Set(),
          modes: new Set(),
        }
        modelAccum.set(mKey, mAgg)
      }
      mAgg.calls += 1
      mAgg.inputTokens += u.inputTokens
      mAgg.outputTokens += u.outputTokens
      mAgg.cacheReadTokens += u.cacheReadTokens
      mAgg.cacheWriteTokens += u.cacheWriteTokens
      mAgg.totalInputTokens += entryTotalInput
      mAgg.totalTokens += u.totalTokens
      mAgg.durationMs += entry.durationMs
      if (costInfo.matched) {
        mAgg.costMatched = true
        mAgg.estimatedCost += costInfo.cost
        if (!mAgg.matchedRuleLabel && costInfo.rule) {
          mAgg.matchedRuleLabel =
            costInfo.rule.label || `${costInfo.rule.provider}/${costInfo.rule.model}`
        }
      }
      mAgg.roles.add(entry.role)
      mAgg.modes.add(entry.mode)

      // Role stats
      const rAgg = roleAccum[entry.role]
      rAgg.calls += 1
      rAgg.input += u.inputTokens
      rAgg.output += u.outputTokens
      rAgg.cacheRead += u.cacheReadTokens
      rAgg.cacheWrite += u.cacheWriteTokens
      rAgg.totalInput += entryTotalInput
      rAgg.total += u.totalTokens
      rAgg.duration += entry.durationMs
      if (costInfo.matched) rAgg.estimatedCost += costInfo.cost

      // Mode stats
      const tKey = turnKeyOf(entry)
      modeTurnSets[entry.mode].add(tKey)
      modeStats[entry.mode].calls += 1
      modeStats[entry.mode].totalTokens += u.totalTokens
      if (costInfo.matched) modeStats[entry.mode].estimatedCost += costInfo.cost

      // Timeline bucket
      const dt = new Date(entry.timestamp)
      const datePart = `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`
      const bucketKey = useHourly ? `${datePart} ${pad2(dt.getHours())}:00` : datePart
      const bucketLabel = useHourly
        ? `${pad2(dt.getHours())}:00`
        : `${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`
      let bucket = bucketMap.get(bucketKey)
      if (!bucket) {
        bucket = {
          bucket: bucketKey,
          label: bucketLabel,
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalInputTokens: 0,
          totalTokens: 0,
          byRole: { planner: 0, executor: 0, reviewer: 0 },
        }
        bucketMap.set(bucketKey, bucket)
      }
      bucket.calls += 1
      bucket.inputTokens += u.inputTokens
      bucket.outputTokens += u.outputTokens
      bucket.cacheReadTokens += u.cacheReadTokens
      bucket.cacheWriteTokens += u.cacheWriteTokens
      bucket.totalInputTokens += entryTotalInput
      bucket.totalTokens += u.totalTokens
      bucket.byRole[entry.role] += u.totalTokens

      // Turn grouping
      let turnRec = turnMap.get(tKey)
      if (!turnRec) {
        turnRec = {
          key: tKey,
          source: entry.source,
          mode: entry.mode,
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
          ...(entry.runId ? { runId: entry.runId } : {}),
          turn: entry.turn ?? 1,
          promptPreview: entry.turnPromptPreview || '(untitled prompt)',
          startedAt: entry.timestamp,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalInputTokens: 0,
          totalDurationMs: 0,
          estimatedCost: 0,
          costCurrency: displayCurrency,
          pricedSteps: 0,
          steps: [],
        }
        turnMap.set(tKey, turnRec)
      }
      if (entry.timestamp < turnRec.startedAt) turnRec.startedAt = entry.timestamp
      if (entry.turnPromptPreview && turnRec.promptPreview === '(untitled prompt)') {
        turnRec.promptPreview = entry.turnPromptPreview
      }
      turnRec.totalTokens += u.totalTokens
      turnRec.inputTokens += u.inputTokens
      turnRec.outputTokens += u.outputTokens
      turnRec.cacheReadTokens += u.cacheReadTokens
      turnRec.cacheWriteTokens += u.cacheWriteTokens
      turnRec.totalInputTokens += entryTotalInput
      turnRec.totalDurationMs += entry.durationMs
      if (costInfo.matched) {
        turnRec.pricedSteps += 1
        turnRec.estimatedCost = roundCost(turnRec.estimatedCost + costInfo.cost)
      }

      const step: TurnAttributionStep = {
        id: entry.id,
        round: entry.round,
        role: entry.role,
        phase: entry.phase,
        provider: entry.provider,
        model: entry.model,
        ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cacheReadTokens: u.cacheReadTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        totalInputTokens: entryTotalInput,
        totalTokens: u.totalTokens,
        durationMs: entry.durationMs,
        status: entry.status,
        ...(entry.verdict ? { verdict: entry.verdict } : {}),
        ...(entry.score !== undefined ? { score: entry.score } : {}),
        timestamp: entry.timestamp,
        estimatedCost: costInfo.cost,
        costCurrency: displayCurrency,
        costMatched: costInfo.matched,
      }
      turnRec.steps.push(step)
      if (entry.verdict) {
        turnRec.verdict = entry.verdict
        if (entry.score !== undefined) turnRec.score = entry.score
      }
    }

    const recentTurns = [...turnMap.values()]
      .map(t => ({
        ...t,
        steps: [...t.steps].sort((a, b) => a.timestamp - b.timestamp || a.round - b.round),
      }))
      .sort((a, b) => b.startedAt - a.startedAt || b.turn - a.turn)

    let reviewedThreeLayerTurns = 0
    let firstPassApprovedTurns = 0
    for (const turnRec of recentTurns) {
      if (turnRec.mode !== 'three-layer') continue
      const reviewerSteps = turnRec.steps.filter(s => s.role === 'reviewer' && s.verdict)
      if (reviewerSteps.length === 0) continue
      reviewedThreeLayerTurns += 1
      const round1Approve = reviewerSteps.some(s => s.round === 1 && s.verdict === 'APPROVE')
      if (round1Approve) firstPassApprovedTurns += 1
    }

    const byModel: UsageModelStats[] = [...modelAccum.values()]
      .map(m => ({
        provider: m.provider,
        model: m.model,
        calls: m.calls,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        totalInputTokens: m.totalInputTokens,
        totalTokens: m.totalTokens,
        cacheHitRate:
          m.totalInputTokens > 0 ? Math.min(1, m.cacheReadTokens / m.totalInputTokens) : 0,
        avgDurationMs: m.calls > 0 ? Math.round(m.durationMs / m.calls) : 0,
        rolesUsed: [...m.roles],
        modesUsed: [...m.modes],
        sharePct: totalTokens > 0 ? Math.round((m.totalTokens / totalTokens) * 1000) / 10 : 0,
        estimatedCost: roundCost(m.estimatedCost),
        costCurrency: displayCurrency,
        costMatched: m.costMatched,
        ...(m.matchedRuleLabel ? { matchedRuleLabel: m.matchedRuleLabel } : {}),
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls)

    const byRole: Record<StageRole, UsageRoleStats> = {
      planner: emptyRoleStats(),
      executor: emptyRoleStats(),
      reviewer: emptyRoleStats(),
    }
    for (const role of ['planner', 'executor', 'reviewer'] as const) {
      const r = roleAccum[role]
      byRole[role] = {
        calls: r.calls,
        inputTokens: r.input,
        outputTokens: r.output,
        cacheReadTokens: r.cacheRead,
        cacheWriteTokens: r.cacheWrite,
        totalInputTokens: r.totalInput,
        totalTokens: r.total,
        avgDurationMs: r.calls > 0 ? Math.round(r.duration / r.calls) : 0,
        sharePct: totalTokens > 0 ? Math.round((r.total / totalTokens) * 1000) / 10 : 0,
        estimatedCost: roundCost(r.estimatedCost),
      }
    }

    const totalInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens
    const cacheHitRate = totalInputTokens > 0 ? Math.min(1, cacheReadTokens / totalInputTokens) : 0

    return {
      range,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      totals: {
        calls: list.length,
        sessions: sessionSet.size,
        turns: turnMap.size,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalInputTokens,
        totalTokens,
        avgDurationMs: list.length > 0 ? Math.round(totalDurationMs / list.length) : 0,
        cacheHitRate,
        firstPassApprovalRate:
          reviewedThreeLayerTurns > 0
            ? firstPassApprovedTurns / reviewedThreeLayerTurns
            : null,
        estimatedCost: roundCost(estimatedCost),
        costCurrency: displayCurrency,
        pricedCalls,
        unpricedCalls,
      },
      byModel,
      byRole,
      byMode: {
        'two-layer': {
          calls: modeStats['two-layer'].calls,
          turns: modeTurnSets['two-layer'].size,
          totalTokens: modeStats['two-layer'].totalTokens,
          estimatedCost: roundCost(modeStats['two-layer'].estimatedCost),
        },
        'three-layer': {
          calls: modeStats['three-layer'].calls,
          turns: modeTurnSets['three-layer'].size,
          totalTokens: modeStats['three-layer'].totalTokens,
          estimatedCost: roundCost(modeStats['three-layer'].estimatedCost),
        },
      },
      timeline: [...bucketMap.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
      recentTurns: recentTurns.slice(0, maxTurns),
    }
  }
}
