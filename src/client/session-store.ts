import type {
  OrchestratorSseEvent,
  SessionOverrideState,
  SessionUsageReport,
} from '../shared/types.js'
import { fetchSessionUsage, subscribeEvents } from './api.js'

type Listener = () => void
type UsageListener = (entry: Extract<OrchestratorSseEvent, { type: 'usage.recorded' }>['entry']) => void

function makeEmptyReport(sessionId: string): SessionUsageReport {
  return {
    sessionId,
    totals: {
      calls: 0,
      sessions: 0,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalInputTokens: 0,
      totalTokens: 0,
      avgDurationMs: 0,
      cacheHitRate: 0,
      firstPassApprovalRate: null,
      estimatedCost: 0,
      costCurrency: 'CNY',
      pricedCalls: 0,
      unpricedCalls: 0,
    },
    byModel: [],
    turns: [],
  }
}

class SessionUsageStore {
  private readonly reports = new Map<string, SessionUsageReport>()
  private readonly inflight = new Map<string, Promise<void>>()
  private readonly sessionListeners = new Map<string, Set<Listener>>()
  private readonly usageListeners = new Set<UsageListener>()
  private readonly settingsListeners = new Set<Listener>()
  private readonly refreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private sseUnsub: (() => void) | null = null
  private totalSubscribers = 0

  private ensureSse(): void {
    if (this.sseUnsub) return
    this.sseUnsub = subscribeEvents(event => {
      if (event.type === 'chat.phase.changed') {
        const existing = this.reports.get(event.sessionId)
        const nextActive = {
          mode: event.mode,
          phase: event.phase,
          round: event.round,
          maxReviewRounds: event.maxReviewRounds,
          ...(event.role ? { activeRole: event.role } : {}),
          ...(event.provider ? { activeProvider: event.provider } : {}),
          ...(event.model ? { activeModel: event.model } : {}),
        }
        const base = existing ?? makeEmptyReport(event.sessionId)
        this.reports.set(event.sessionId, { ...base, activeState: nextActive })
        this.notifySession(event.sessionId)
        return
      }

      if (event.type === 'session.override.updated') {
        this.setLocalOverride(event.sessionId, event.override)
        return
      }

      if (event.type === 'settings.updated') {
        for (const fn of [...this.settingsListeners]) {
          try {
            fn()
          } catch {
            // Ignore subscriber error.
          }
        }
        for (const sid of this.sessionListeners.keys()) {
          this.scheduleRefresh(sid)
        }
        return
      }

      if (event.type === 'usage.recorded') {
        for (const fn of [...this.usageListeners]) {
          try {
            fn(event.entry)
          } catch {
            // Ignore subscriber error.
          }
        }
        const sid = event.entry.sessionId
        if (sid && this.sessionListeners.has(sid)) {
          this.scheduleRefresh(sid)
        }
      }
    })
  }

  private maybeReleaseSse(): void {
    if (this.totalSubscribers <= 0 && this.sseUnsub) {
      this.sseUnsub()
      this.sseUnsub = null
    }
  }

  private scheduleRefresh(sessionId: string): void {
    if (this.refreshTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.refreshTimers.delete(sessionId)
      void this.refreshSession(sessionId)
    }, 80)
    this.refreshTimers.set(sessionId, timer)
  }

  private notifySession(sessionId: string): void {
    const set = this.sessionListeners.get(sessionId)
    if (!set) return
    for (const listener of [...set]) {
      try {
        listener()
      } catch {
        // Ignore.
      }
    }
  }

  setLocalOverride(sessionId: string, override: SessionOverrideState | null): void {
    if (!sessionId) return
    const base = this.reports.get(sessionId) ?? makeEmptyReport(sessionId)
    const next: SessionUsageReport = { ...base }
    if (override) {
      next.override = override
    } else {
      delete next.override
    }
    this.reports.set(sessionId, next)
    this.notifySession(sessionId)
  }

  getSnapshot(sessionId: string): SessionUsageReport | undefined {
    return this.reports.get(sessionId)
  }

  async refreshSession(sessionId: string): Promise<void> {
    if (!sessionId) return
    const existing = this.inflight.get(sessionId)
    if (existing) return existing

    const job = fetchSessionUsage(sessionId)
      .then(report => {
        this.reports.set(sessionId, report)
        this.notifySession(sessionId)
      })
      .catch(() => {})
      .finally(() => {
        if (this.inflight.get(sessionId) === job) {
          this.inflight.delete(sessionId)
        }
      })
    this.inflight.set(sessionId, job)
    return job
  }

  subscribeSession(sessionId: string, listener: Listener): () => void {
    if (!sessionId) return () => {}
    let set = this.sessionListeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionListeners.set(sessionId, set)
    }
    set.add(listener)
    this.totalSubscribers += 1
    this.ensureSse()
    if (!this.reports.has(sessionId)) {
      void this.refreshSession(sessionId)
    }
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this.sessionListeners.delete(sessionId)
      }
      this.totalSubscribers = Math.max(0, this.totalSubscribers - 1)
      this.maybeReleaseSse()
    }
  }

  subscribeUsageEvents(listener: UsageListener): () => void {
    this.usageListeners.add(listener)
    this.totalSubscribers += 1
    this.ensureSse()
    return () => {
      this.usageListeners.delete(listener)
      this.totalSubscribers = Math.max(0, this.totalSubscribers - 1)
      this.maybeReleaseSse()
    }
  }

  subscribeSettingsEvents(listener: Listener): () => void {
    this.settingsListeners.add(listener)
    this.totalSubscribers += 1
    this.ensureSse()
    return () => {
      this.settingsListeners.delete(listener)
      this.totalSubscribers = Math.max(0, this.totalSubscribers - 1)
      this.maybeReleaseSse()
    }
  }
}

export const sessionUsageStore = new SessionUsageStore()
