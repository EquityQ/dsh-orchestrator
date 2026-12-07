import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelCatalogService } from '../src/host/catalog.js'
import type { DshContext } from '../src/host/dsh-types.js'
import { OrchestratorEngine } from '../src/host/engine.js'
import { mountOrchestratorRoutes, ROUTE_PREFIX } from '../src/host/routes.js'
import { OrchestratorStore } from '../src/host/store.js'
import { UsageLedgerStore } from '../src/host/usage-ledger.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-routes-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore.
    }
  }
})

function makeTestSetup() {
  const dataDir = makeTempDir()
  const ctx: DshContext = {
    llm: {
      listProviders: () => [
        { id: 'good', name: 'Good Provider' },
        { id: 'broken', name: 'Broken Provider' },
      ],
      listModels: async provider => {
        if (provider === 'broken') throw new Error('Adapter offline')
        return [
          { provider: 'good', id: 'm-reasoning', name: 'Reasoning Model' },
          { provider: 'good', id: 'm-plain', name: 'Plain Model' },
        ]
      },
      resolveModelInfo: async (provider, model) => {
        if (model === 'm-reasoning') {
          return {
            provider,
            id: model,
            name: 'Reasoning Model',
            context: { contextWindow: 128000 },
            reasoning: {
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
              ],
              defaultEffort: 'high',
            },
          }
        }
        return {
          provider,
          id: model,
          name: 'Plain Model',
          context: { contextWindow: 64000 },
        }
      },
      async *stream(opts) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        const sys = opts.messages.find(m => m.role === 'system')?.content?.[0]?.text ?? ''
        const text = sys.includes('Layer 1')
          ? '```orchestrator-plan\n{"summary":"OK","steps":[],"acceptanceCriteria":[],"risks":[]}\n```'
          : 'Done.'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    effect(cb) {
      cb()
      return () => {}
    },
    on() {
      return () => {}
    },
    inject() {
      return () => {}
    },
    get(name: string) {
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => ({
            provider: 'good',
            model: 'm-reasoning',
            reasoningEffort: 'high',
          }),
        }
      }
      if (name === 'workspaceRegistry') {
        return { list: () => [{ id: 'w1', title: 'Repo', path: dataDir }] }
      }
      return undefined
    },
  }

  const store = new OrchestratorStore(dataDir)
  const usageLedger = new UsageLedgerStore(dataDir)
  const catalog = new ModelCatalogService(ctx)
  const engine = new OrchestratorEngine(ctx, catalog, store, undefined, usageLedger)
  return { ctx, store, usageLedger, catalog, engine }
}

describe('ModelCatalogService & Orchestrator HTTP/SSE Routes', () => {
  it('isolates broken providers and drops unsupported reasoningEffort', async () => {
    const { catalog } = makeTestSetup()
    const snap = await catalog.getCatalog(true)

    expect(snap.providers).toHaveLength(2)
    expect(snap.providers[0].models).toHaveLength(2)
    expect(snap.providers[1].error).toContain('Adapter offline')
    expect(snap.totalModels).toBe(2)

    const resolvedPlain = await catalog.resolveRoleRoute({
      followDefault: false,
      provider: 'good',
      model: 'm-plain',
      reasoningEffort: 'xhigh',
    })
    expect(resolvedPlain.reasoningEffort).toBeUndefined()

    const resolvedSupported = await catalog.resolveRoleRoute({
      followDefault: false,
      provider: 'good',
      model: 'm-reasoning',
      reasoningEffort: 'high',
    })
    expect(resolvedSupported.reasoningEffort).toBe('high')
  })

  it('serves bootstrap, settings, run lifecycle, origin guard, and SSE events', async () => {
    const { ctx, catalog, engine } = makeTestSetup()
    let registeredHandler:
      | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
      | undefined

    const unmount = mountOrchestratorRoutes(
      ctx,
      {
        register(route) {
          registeredHandler = route.handler
          return () => {}
        },
      },
      engine,
      catalog,
    )

    const server = createServer((req, res) => {
      void registeredHandler?.(req, res)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}${ROUTE_PREFIX}`

    try {
      const bootRes = await fetch(`${base}/bootstrap`)
      expect(bootRes.status).toBe(200)
      const boot = (await bootRes.json()) as { catalog: { totalModels: number }; workspaces: unknown[] }
      expect(boot.catalog.totalModels).toBe(2)
      expect(boot.workspaces).toHaveLength(1)

      // Cross-origin POST must be rejected with 403
      const crossRes = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ prompt: 'hi' }),
      })
      expect(crossRes.status).toBe(403)

      // Save settings (including channel unit pricing)
      const setRes = await fetch(`${base}/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultMode: 'two-layer',
          pricing: {
            displayCurrency: 'CNY',
            usdToCnyRate: 7.2,
            rules: [
              {
                id: 'good-rule',
                provider: 'good',
                model: '*',
                currency: 'USD',
                inputPerMillion: 10,
                outputPerMillion: 20,
                cacheReadPerMillion: 0,
                label: 'Good USD',
              },
            ],
          },
        }),
      })
      expect(setRes.status).toBe(200)
      const savedSettings = (await setRes.json()) as {
        defaultMode: string
        pricing: { rules: Array<{ provider: string }> }
      }
      expect(savedSettings.defaultMode).toBe('two-layer')
      expect(savedSettings.pricing.rules[0].provider).toBe('good')

      // Open SSE stream
      const sseController = new AbortController()
      const sseRes = await fetch(`${base}/events`, { signal: sseController.signal })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const firstChunk = await reader.read()
      const firstText = new TextDecoder().decode(firstChunk.value)
      expect(firstText).toContain('"type":"snapshot"')

      // Start run
      const runRes = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Quick check',
          mode: 'two-layer',
          options: { workspaceToolsEnabled: false },
        }),
      })
      expect(runRes.status).toBe(201)
      const created = (await runRes.json()) as { run: { id: string } }
      await engine.waitForRun(created.run.id)

      // Check usage analytics endpoint (includes cost computation)
      const usageRes = await fetch(`${base}/usage?range=7d`)
      expect(usageRes.status).toBe(200)
      const usageRep = (await usageRes.json()) as {
        totals: {
          calls: number
          totalTokens: number
          pricedCalls: number
          estimatedCost: number
          costCurrency: string
        }
        byModel: Array<{ costMatched: boolean; estimatedCost: number }>
      }
      expect(usageRep.totals.calls).toBe(2)
      expect(usageRep.totals.totalTokens).toBe(200)
      expect(usageRep.totals.pricedCalls).toBe(2)
      expect(usageRep.totals.costCurrency).toBe('CNY')
      expect(usageRep.totals.estimatedCost).toBeGreaterThan(0)
      expect(usageRep.byModel[0].costMatched).toBe(true)

      // Session override routes: GET -> POST set -> GET usage -> invalid 400 -> cross-origin 403 -> POST clear
      const ovEmpty = (await (await fetch(`${base}/sessions/demo-chat-session/override`)).json()) as {
        override: unknown
      }
      expect(ovEmpty.override).toBeNull()

      const ovCross = await fetch(`${base}/sessions/demo-chat-session/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ promptTemplateId: 'strict-audit' }),
      })
      expect(ovCross.status).toBe(403)

      const ovInvalid = await fetch(`${base}/sessions/demo-chat-session/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ promptTemplateId: 'bad-id' }),
      })
      expect(ovInvalid.status).toBe(400)

      const ovSetRes = await fetch(`${base}/sessions/demo-chat-session/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          promptTemplateId: 'strict-audit',
          extraInstruction: 'Check edge cases',
        }),
      })
      expect(ovSetRes.status).toBe(200)
      const ovSetBody = (await ovSetRes.json()) as {
        override: { promptTemplateId: string; extraInstruction: string }
      }
      expect(ovSetBody.override.promptTemplateId).toBe('strict-audit')
      expect(ovSetBody.override.extraInstruction).toBe('Check edge cases')

      // Check session usage endpoint includes active override
      const sessRes = await fetch(`${base}/sessions/demo-chat-session/usage`)
      expect(sessRes.status).toBe(200)
      const sessRep = (await sessRes.json()) as {
        sessionId: string
        turns: unknown[]
        override?: { promptTemplateId?: string }
      }
      expect(sessRep.sessionId).toBe('demo-chat-session')
      expect(sessRep.turns).toHaveLength(0)
      expect(sessRep.override?.promptTemplateId).toBe('strict-audit')

      const ovClearRes = await fetch(`${base}/sessions/demo-chat-session/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ promptTemplateId: null, extraInstruction: null }),
      })
      expect(ovClearRes.status).toBe(200)
      expect(((await ovClearRes.json()) as { override: unknown }).override).toBeNull()

      // Clear usage ledger
      const clearRes = await fetch(`${base}/usage/clear`, { method: 'POST', body: '{}' })
      expect(clearRes.status).toBe(200)

      // Delete completed run
      const delRes = await fetch(`${base}/runs/${created.run.id}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)

      sseController.abort()
    } finally {
      unmount()
      await engine.dispose()
      server.close()
    }
  })
})
