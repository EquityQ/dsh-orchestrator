import type {
  BootstrapSnapshot,
  GateResolutionPayload,
  ModelCatalogSnapshot,
  OrchestratorSettings,
  OrchestratorSseEvent,
  RunRecord,
  SessionOverrideState,
  SessionUsageReport,
  StartRunInput,
  UsageAnalyticsReport,
  UsageQueryFilter,
} from '../shared/types.js'

export function getApiBase(): string {
  try {
    if (typeof document !== 'undefined' && document.baseURI) {
      return new URL('api/dsh-orchestrator', document.baseURI).pathname.replace(/\/$/, '')
    }
  } catch {
    // Fallback to root path.
  }
  return '/api/dsh-orchestrator'
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${getApiBase()}${path}`
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })

  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      if (!response.ok) throw new Error(text)
    }
  }
  if (!response.ok) {
    const errMsg =
      typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status} ${response.statusText}`
    throw new Error(errMsg)
  }
  return parsed as unknown as T
}

export function fetchBootstrap(refresh = false): Promise<BootstrapSnapshot> {
  return requestJson<BootstrapSnapshot>(refresh ? '/bootstrap?refresh=1' : '/bootstrap')
}

export function fetchCatalog(refresh = false): Promise<ModelCatalogSnapshot> {
  return requestJson<ModelCatalogSnapshot>(refresh ? '/catalog?refresh=1' : '/catalog')
}

export function saveSettings(settings: OrchestratorSettings): Promise<OrchestratorSettings> {
  return requestJson<OrchestratorSettings>('/settings', {
    method: 'POST',
    body: JSON.stringify(settings),
  })
}

export function fetchRun(runId: string): Promise<RunRecord> {
  return requestJson<{ run: RunRecord }>(`/runs/${encodeURIComponent(runId)}`).then(r => r.run)
}

export function startRun(input: StartRunInput): Promise<RunRecord> {
  return requestJson<{ run: RunRecord }>('/runs', {
    method: 'POST',
    body: JSON.stringify(input),
  }).then(r => r.run)
}

export function abortRun(runId: string): Promise<RunRecord> {
  return requestJson<{ run: RunRecord }>(`/runs/${encodeURIComponent(runId)}/abort`, {
    method: 'POST',
    body: '{}',
  }).then(r => r.run)
}

export function resolveGate(runId: string, payload: GateResolutionPayload): Promise<RunRecord> {
  return requestJson<{ run: RunRecord }>(`/runs/${encodeURIComponent(runId)}/approve`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }).then(r => r.run)
}

export function rerun(runId: string): Promise<RunRecord> {
  return requestJson<{ run: RunRecord }>(`/runs/${encodeURIComponent(runId)}/rerun`, {
    method: 'POST',
    body: '{}',
  }).then(r => r.run)
}

export function deleteRun(runId: string): Promise<void> {
  return requestJson<unknown>(`/runs/${encodeURIComponent(runId)}`, {
    method: 'DELETE',
  }).then(() => undefined)
}

export function fetchUsageAnalytics(filter: UsageQueryFilter = {}): Promise<UsageAnalyticsReport> {
  const params = new URLSearchParams()
  if (filter.range) params.set('range', filter.range)
  if (filter.from !== undefined) params.set('from', String(filter.from))
  if (filter.to !== undefined) params.set('to', String(filter.to))
  if (filter.mode && filter.mode !== 'all') params.set('mode', filter.mode)
  if (filter.source && filter.source !== 'all') params.set('source', filter.source)
  if (filter.sessionId) params.set('sessionId', filter.sessionId)
  if (filter.search?.trim()) params.set('search', filter.search.trim())
  const qs = params.toString()
  return requestJson<UsageAnalyticsReport>(qs ? `/usage?${qs}` : '/usage')
}

export function fetchSessionUsage(sessionId: string): Promise<SessionUsageReport> {
  return requestJson<SessionUsageReport>(`/sessions/${encodeURIComponent(sessionId)}/usage`)
}

export function fetchSessionOverride(
  sessionId: string,
): Promise<{ sessionId: string; override: SessionOverrideState | null }> {
  return requestJson<{ sessionId: string; override: SessionOverrideState | null }>(
    `/sessions/${encodeURIComponent(sessionId)}/override`,
  )
}

export function setSessionOverride(
  sessionId: string,
  payload: { promptTemplateId?: string | null; extraInstruction?: string | null },
): Promise<{ sessionId: string; override: SessionOverrideState | null }> {
  return requestJson<{ sessionId: string; override: SessionOverrideState | null }>(
    `/sessions/${encodeURIComponent(sessionId)}/override`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  )
}

export function clearUsageLedger(): Promise<{ cleared: boolean }> {
  return requestJson<{ cleared: boolean }>('/usage/clear', {
    method: 'POST',
    body: '{}',
  })
}

export function subscribeEvents(onEvent: (event: OrchestratorSseEvent) => void): () => void {
  if (typeof EventSource !== 'function') return () => {}

  let disposed = false
  let source: EventSource | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelay = 1000

  const connect = (): void => {
    if (disposed) return
    source = new EventSource(`${getApiBase()}/events`)

    source.onopen = () => {
      retryDelay = 1000
    }

    source.onmessage = msg => {
      if (!msg.data) return
      try {
        const parsed = JSON.parse(msg.data) as OrchestratorSseEvent
        onEvent(parsed)
      } catch {
        // Ignore malformed frame.
      }
    }

    source.onerror = () => {
      source?.close()
      source = null
      if (disposed) return
      retryTimer = setTimeout(() => {
        retryDelay = Math.min(12_000, Math.round(retryDelay * 1.6))
        connect()
      }, retryDelay)
    }
  }

  connect()

  return () => {
    disposed = true
    if (retryTimer) clearTimeout(retryTimer)
    source?.close()
    source = null
  }
}
