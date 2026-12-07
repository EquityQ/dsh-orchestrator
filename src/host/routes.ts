import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  GateResolutionAction,
  OrchestrationMode,
  OrchestratorSseEvent,
  UsageRecordSource,
  UsageTimeRangePreset,
} from '../shared/types.js'
import type { ModelCatalogService } from './catalog.js'
import type { DshContext, DshWebServerService } from './dsh-types.js'
import type { OrchestratorEngine } from './engine.js'

export const ROUTE_PREFIX = '/api/dsh-orchestrator'
const MAX_BODY_BYTES = 1024 * 1024
const SSE_HEARTBEAT_MS = 15_000

const VALID_GATE_ACTIONS = new Set<GateResolutionAction>([
  'approve',
  'revise',
  'replan',
  'accept',
  'abort',
])

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1'
}

function getTrustedHosts(ctx: DshContext): string[] {
  try {
    const conn = ctx.get('connection')
    if (conn && Array.isArray(conn.trustedHosts)) {
      return conn.trustedHosts.filter((h): h is string => typeof h === 'string')
    }
  } catch {
    // Optional service.
  }
  return []
}

function isTrustedAuthority(hostOrName: string, trustedHosts: string[]): boolean {
  const lower = hostOrName.toLowerCase()
  if (isLoopbackHost(lower.split(':')[0] ?? lower)) return true
  return trustedHosts.some(t => {
    const lt = t.toLowerCase()
    return lt === lower || lt === (lower.split(':')[0] ?? lower)
  })
}

export function isRequestOriginAllowed(request: IncomingMessage, ctx: DshContext): boolean {
  const hostHeader = typeof request.headers.host === 'string' ? request.headers.host.trim() : ''
  const originHeader =
    typeof request.headers.origin === 'string' ? request.headers.origin.trim() : ''
  const trusted = getTrustedHosts(ctx)

  if (originHeader) {
    try {
      const parsed = new URL(originHeader)
      if (hostHeader && parsed.host.toLowerCase() === hostHeader.toLowerCase()) {
        return true
      }
      if (isLoopbackHost(parsed.hostname) && (!hostHeader || isLoopbackHost(hostHeader.split(':')[0] ?? ''))) {
        return true
      }
      if (isTrustedAuthority(parsed.host, trusted) || isTrustedAuthority(parsed.hostname, trusted)) {
        return true
      }
      return false
    } catch {
      return false
    }
  }

  if (!hostHeader) return true
  return isTrustedAuthority(hostHeader, trusted)
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    request.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > MAX_BODY_BYTES) {
        done = true
        reject(new Error('Request body too large'))
        return
      }
      chunks.push(buf)
    })

    request.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('JSON body must be an object'))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new Error('Malformed JSON request body'))
      }
    })

    request.on('error', err => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function writeSseEvent(response: ServerResponse, event: OrchestratorSseEvent): void {
  if (response.writableEnded || response.destroyed) return
  try {
    response.write(`data: ${JSON.stringify(event)}\n\n`)
  } catch {
    // Socket closed mid-write.
  }
}

/**
 * Mount HTTP JSON and SSE routes onto DSH's `webServer` under `/api/dsh-orchestrator`.
 */
export function mountOrchestratorRoutes(
  ctx: DshContext,
  webServer: DshWebServerService,
  engine: OrchestratorEngine,
  catalog: ModelCatalogService,
): () => void {
  const activeSseResponses = new Set<ServerResponse>()

  const unsubscribeRoute = webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (request, response) => {
      const method = (request.method ?? 'GET').toUpperCase()
      const parsedUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      const pathname = parsedUrl.pathname
      const subPath = pathname.startsWith(ROUTE_PREFIX)
        ? pathname.slice(ROUTE_PREFIX.length) || '/'
        : pathname

      if (method !== 'GET' && method !== 'HEAD' && !isRequestOriginAllowed(request, ctx)) {
        sendJson(response, 403, { error: 'Forbidden: cross-origin mutation rejected' })
        return
      }

      try {
        // GET /bootstrap
        if (method === 'GET' && subPath === '/bootstrap') {
          const refresh = parsedUrl.searchParams.get('refresh') === '1'
          const data = await engine.getBootstrap(refresh)
          sendJson(response, 200, data)
          return
        }

        // GET /catalog
        if (method === 'GET' && subPath === '/catalog') {
          const refresh = parsedUrl.searchParams.get('refresh') === '1'
          const data = await catalog.getCatalog(refresh)
          sendJson(response, 200, data)
          return
        }

        // GET /settings
        if (method === 'GET' && subPath === '/settings') {
          sendJson(response, 200, engine.getSettings())
          return
        }

        // POST /settings
        if (method === 'POST' && subPath === '/settings') {
          const body = await readJsonBody(request)
          const saved = engine.updateSettings(body)
          sendJson(response, 200, saved)
          return
        }

        // GET /usage
        if (method === 'GET' && subPath === '/usage') {
          const rangeParam = parsedUrl.searchParams.get('range') ?? '7d'
          const validRanges = new Set<UsageTimeRangePreset>([
            'today',
            '24h',
            '7d',
            '30d',
            'all',
            'custom',
          ])
          const range: UsageTimeRangePreset = validRanges.has(rangeParam as UsageTimeRangePreset)
            ? (rangeParam as UsageTimeRangePreset)
            : '7d'
          const fromStr = parsedUrl.searchParams.get('from')
          const toStr = parsedUrl.searchParams.get('to')
          const from = fromStr && Number.isFinite(Number(fromStr)) ? Number(fromStr) : undefined
          const to = toStr && Number.isFinite(Number(toStr)) ? Number(toStr) : undefined
          const modeParam = parsedUrl.searchParams.get('mode')
          const mode: OrchestrationMode | 'all' =
            modeParam === 'two-layer' || modeParam === 'three-layer' ? modeParam : 'all'
          const sourceParam = parsedUrl.searchParams.get('source')
          const source: UsageRecordSource | 'all' =
            sourceParam === 'chat' ||
            sourceParam === 'workbench' ||
            sourceParam === 'command' ||
            sourceParam === 'tool'
              ? sourceParam
              : 'all'
          const sessionId = parsedUrl.searchParams.get('sessionId') || undefined
          const search = parsedUrl.searchParams.get('search') || undefined

          sendJson(
            response,
            200,
            engine.queryUsage({ range, from, to, mode, source, sessionId, search }),
          )
          return
        }

        // POST /usage/clear
        if (method === 'POST' && subPath === '/usage/clear') {
          engine.clearUsage()
          sendJson(response, 200, { cleared: true })
          return
        }

        // GET /sessions/:sessionId/usage
        const sessionUsageMatch = subPath.match(/^\/sessions\/([^/]+)\/usage$/)
        if (method === 'GET' && sessionUsageMatch) {
          const sessionId = decodeURIComponent(sessionUsageMatch[1])
          sendJson(response, 200, engine.getSessionUsage(sessionId))
          return
        }

        // GET / POST /sessions/:sessionId/override
        const sessionOverrideMatch = subPath.match(/^\/sessions\/([^/]+)\/override$/)
        if (sessionOverrideMatch) {
          const sessionId = decodeURIComponent(sessionOverrideMatch[1])
          if (method === 'GET') {
            sendJson(response, 200, {
              sessionId,
              override: engine.getSessionOverride(sessionId),
            })
            return
          }
          if (method === 'POST') {
            const body = await readJsonBody(request)
            const override = engine.setSessionOverride(sessionId, {
              ...('promptTemplateId' in body
                ? { promptTemplateId: body.promptTemplateId as string | null }
                : {}),
              ...('extraInstruction' in body
                ? { extraInstruction: body.extraInstruction as string | null }
                : {}),
            })
            sendJson(response, 200, { sessionId, override })
            return
          }
        }

        // GET /runs
        if (method === 'GET' && subPath === '/runs') {
          sendJson(response, 200, engine.listRuns())
          return
        }

        // POST /runs
        if (method === 'POST' && subPath === '/runs') {
          const body = await readJsonBody(request)
          const run = engine.startRun({
            prompt: typeof body.prompt === 'string' ? body.prompt : '',
            title: typeof body.title === 'string' ? body.title : undefined,
            mode:
              body.mode === 'two-layer' || body.mode === 'three-layer' ? body.mode : undefined,
            workspacePath:
              typeof body.workspacePath === 'string' ? body.workspacePath : undefined,
            models:
              body.models && typeof body.models === 'object'
                ? (body.models as Record<string, never>)
                : undefined,
            options:
              body.options && typeof body.options === 'object'
                ? (body.options as Record<string, never>)
                : undefined,
            promptTemplateId:
              typeof body.promptTemplateId === 'string' ? body.promptTemplateId : undefined,
            source: 'ui',
          })
          sendJson(response, 201, { run })
          return
        }

        // GET /events (SSE)
        if (method === 'GET' && subPath === '/events') {
          response.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          })
          activeSseResponses.add(response)

          const { runs, activeRunIds } = engine.listRuns()
          writeSseEvent(response, { type: 'snapshot', runs, activeRunIds })

          const unsubscribeEvents = engine.subscribe(event => {
            writeSseEvent(response, event)
          })

          const heartbeat = setInterval(() => {
            if (response.writableEnded || response.destroyed) return
            try {
              response.write(': ping\n\n')
            } catch {
              // Closed.
            }
          }, SSE_HEARTBEAT_MS)
          heartbeat.unref?.()

          let cleaned = false
          const cleanup = (): void => {
            if (cleaned) return
            cleaned = true
            clearInterval(heartbeat)
            unsubscribeEvents()
            activeSseResponses.delete(response)
          }

          request.on('close', cleanup)
          response.on('close', cleanup)
          response.on('error', cleanup)
          return
        }

        // Dynamic /runs/:id routes
        const runMatch = subPath.match(/^\/runs\/([^/]+?)(?:\/(abort|approve|rerun))?$/)
        if (runMatch) {
          const runId = decodeURIComponent(runMatch[1])
          const action = runMatch[2]

          if (!action && method === 'GET') {
            const run = engine.getRun(runId)
            if (!run) {
              sendJson(response, 404, { error: `Run "${runId}" not found` })
              return
            }
            sendJson(response, 200, { run })
            return
          }

          if (!action && method === 'DELETE') {
            const deleted = engine.deleteRun(runId)
            if (!deleted) {
              sendJson(response, 404, { error: `Run "${runId}" not found` })
              return
            }
            sendJson(response, 200, { deleted: true, runId })
            return
          }

          if (action === 'abort' && method === 'POST') {
            const run = engine.abortRun(runId)
            if (!run) {
              sendJson(response, 404, { error: `Run "${runId}" not found` })
              return
            }
            sendJson(response, 200, { run })
            return
          }

          if (action === 'approve' && method === 'POST') {
            const body = await readJsonBody(request)
            const gateAction = body.action
            if (typeof gateAction !== 'string' || !VALID_GATE_ACTIONS.has(gateAction as GateResolutionAction)) {
              sendJson(response, 400, { error: 'Invalid gate action' })
              return
            }
            const run = engine.resolveGate(runId, {
              action: gateAction as GateResolutionAction,
              feedback: typeof body.feedback === 'string' ? body.feedback : undefined,
            })
            sendJson(response, 200, { run })
            return
          }

          if (action === 'rerun' && method === 'POST') {
            const body = await readJsonBody(request)
            const run = engine.rerun(runId, {
              mode:
                body.mode === 'two-layer' || body.mode === 'three-layer' ? body.mode : undefined,
              workspacePath:
                typeof body.workspacePath === 'string' ? body.workspacePath : undefined,
            })
            sendJson(response, 201, { run })
            return
          }
        }

        sendJson(response, 404, { error: `Unknown route: ${method} ${subPath}` })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const status =
          message.includes('not found')
            ? 404
            : message.includes('too large') ||
                message.includes('Malformed') ||
                message.includes('must not be empty') ||
                message.includes('Unknown prompt template') ||
                message.includes('Invalid ') ||
                message.includes('Cannot delete') ||
                message.includes('not currently awaiting')
              ? 400
              : 500
        if (!response.headersSent) {
          sendJson(response, status, { error: message })
        }
      }
    },
  })

  return () => {
    unsubscribeRoute()
    for (const res of activeSseResponses) {
      try {
        res.end()
      } catch {
        // Ignore.
      }
    }
    activeSseResponses.clear()
  }
}
