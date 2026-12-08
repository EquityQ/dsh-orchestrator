import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelCatalogService } from '../src/host/catalog.js'
import {
  installChatOrchestratorBridge,
  prepareForwardedMessages,
} from '../src/host/chat-bridge.js'
import { apply, compactMessagesForReview } from '../src/host/index.js'
import { ROUTE_PREFIX } from '../src/host/routes.js'
import type {
  DshAgentLike,
  DshContext,
  DshLlmAdapter,
  DshLlmCallConfig,
  DshLlmMessage,
  DshLlmStreamChunk,
  DshLlmStreamOptions,
  DshToolRegistrationOptions,
  DshUserQuestionsService,
} from '../src/host/dsh-types.js'
import { OrchestratorStore } from '../src/host/store.js'
import { UsageLedgerStore } from '../src/host/usage-ledger.js'
import {
  ORCHESTRATOR_MODEL_THREE_LAYER,
  ORCHESTRATOR_MODEL_TWO_LAYER,
  ORCHESTRATOR_PROVIDER_ID,
} from '../src/shared/defaults.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-bridge-'))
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

function createMockDshRuntime(options?: {
  defaultSelection?: DshLlmCallConfig
  userQuestions?: DshUserQuestionsService
}) {
  const dataDir = makeTempDir()
  const adapters = new Map<string, DshLlmAdapter>()
  const eventHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const registeredTools = new Map<
    string,
    {
      def: { execute: (args: unknown, exec?: unknown) => Promise<unknown> }
      opts?: DshToolRegistrationOptions
    }
  >()
  const streamCalls: DshLlmStreamOptions[] = []
  let defaultSel: DshLlmCallConfig = options?.defaultSelection ?? {
    provider: 'google',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  }

  let nextStreamFn: (opts: DshLlmStreamOptions) => AsyncIterable<DshLlmStreamChunk> = async function* (
    opts,
  ) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: `Reply from ${opts.provider}/${opts.model}` }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: `Reply from ${opts.provider}/${opts.model}` },
    }
    yield {
      type: 'usage',
      usage: { inputTokens: 120, outputTokens: 80, cacheReadTokens: 40, totalTokens: 200 },
    }
    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      replayState: { sig: `replay-${opts.provider}-${opts.model}` },
    }
  }

  const ctx: DshContext = {
    llm: {
      registerAdapter(providers, adapter) {
        for (const p of providers) adapters.set(p, adapter)
        const handle = () => {
          for (const p of providers) adapters.delete(p)
        }
        handle.replace = next => {
          for (const p of providers) adapters.delete(p)
          for (const p of next) adapters.set(p, adapter)
        }
        return handle
      },
      listProviders() {
        const list = [
          { id: 'google', name: 'Google' },
          { id: 'deepseek', name: 'DeepSeek' },
        ]
        for (const [id, ad] of adapters) list.push(ad.providerInfo(id))
        return list
      },
      async listModels(provider) {
        const ad = adapters.get(provider)
        if (ad) return ad.listModels(provider)
        if (provider === 'google') {
          return [{ provider: 'google', id: 'gemini-4-neon', name: 'gemini-4-neon' }]
        }
        return [{ provider: 'deepseek', id: 'deepseek-v4.1', name: 'DeepSeek V4.1' }]
      },
      async resolveModelInfo(provider, model, signal) {
        const ad = adapters.get(provider)
        if (ad) return ad.resolveModel(provider, model, signal)
        return {
          provider,
          id: model,
          name: model,
          context: { contextWindow: 128000 },
          reasoning: {
            efforts: [
              { id: 'low', name: 'low' },
              { id: 'high', name: 'high' },
              { id: 'max', name: 'max' },
            ],
            defaultEffort: 'high',
          },
        }
      },
      async prepareCall(config) {
        return {
          config,
          stream: opts => {
            streamCalls.push(opts)
            return nextStreamFn(opts)
          },
        }
      },
      stream(opts) {
        streamCalls.push(opts)
        return nextStreamFn(opts)
      },
    },
    effect(cb) {
      cb()
      return () => {}
    },
    on(event, listener) {
      const list = eventHandlers.get(event) ?? []
      list.push(listener)
      eventHandlers.set(event, list)
      return () => {
        const cur = eventHandlers.get(event) ?? []
        const idx = cur.indexOf(listener)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    inject(deps, cb) {
      if (deps.includes('tools')) {
        cb({
          ...ctx,
          tools: {
            register(def, regOpts) {
              registeredTools.set(def.name, { def, opts: regOpts })
              return () => registeredTools.delete(def.name)
            },
          },
        })
      }
      return () => {}
    },
    get(key: string) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => defaultSel }
      }
      if (key === 'userQuestions') {
        return options?.userQuestions
      }
      return undefined
    },
  }

  const store = new OrchestratorStore(dataDir)
  const usageLedger = new UsageLedgerStore(dataDir)
  const catalog = new ModelCatalogService(ctx)
  const bridge = installChatOrchestratorBridge(ctx, catalog, store, usageLedger)

  const runWaterfall = async (event: string, payload: unknown, base: () => Promise<unknown>) => {
    const handlers = eventHandlers.get(event) ?? []
    let idx = 0
    const next = (): Promise<unknown> => {
      if (idx >= handlers.length) return base()
      const fn = handlers[idx++]
      return Promise.resolve(fn(payload, next))
    }
    return next()
  }

  const emitSerial = async (event: string, payload: unknown) => {
    for (const fn of eventHandlers.get(event) ?? []) {
      await fn(payload)
    }
  }

  return {
    ctx,
    store,
    usageLedger,
    catalog,
    bridge,
    adapters,
    registeredTools,
    streamCalls,
    setDefaultSelection(next: DshLlmCallConfig) {
      defaultSel = next
    },
    setStreamHandler(fn: typeof nextStreamFn) {
      nextStreamFn = fn
    },
    runPreStep(payload: unknown) {
      return runWaterfall('agent/pre-step', payload, async () => ({ kind: 'enter', messages: [] }))
    },
    runPreExecute(payload: unknown) {
      return runWaterfall('tools/pre-execute', payload, async () => ({ kind: 'allow' }))
    },
    emitTurnStopping(payload: unknown) {
      return emitSerial('agent/turn-stopping', payload)
    },
    emitSessionDisposed(payload: unknown) {
      return emitSerial('session/disposed', payload)
    },
  }
}

function makeAgent(
  sessionId: string,
  modelId: string,
  injected: DshLlmMessage[] = [],
  effort = 'standard',
): DshAgentLike {
  return {
    id: `agent-${sessionId}`,
    session: { id: sessionId },
    model: {
      current: () => ({
        provider: ORCHESTRATOR_PROVIDER_ID,
        model: modelId,
        reasoningEffort: effort,
      }),
    },
    inject(msg) {
      injected.push(msg)
    },
  }
}

describe('ChatOrchestratorBridge', () => {
  it('registers orchestrator provider with valid badges and prevents self-recursion', async () => {
    const env = createMockDshRuntime()
    const snap = await env.catalog.getCatalog(true)
    expect(snap.providers.map(p => p.id)).toEqual(['google', 'deepseek'])

    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!
    expect(adapter).toBeDefined()

    const models = await adapter.listModels(ORCHESTRATOR_PROVIDER_ID)
    expect(models.map(m => m.id)).toEqual([
      ORCHESTRATOR_MODEL_TWO_LAYER,
      ORCHESTRATOR_MODEL_THREE_LAYER,
    ])
    expect(models[0].badge?.tone).toBe('info')
    expect(models[1].badge?.tone).toBe('success')

    // Simulate user switching DSH default model to Orchestrator itself
    env.setDefaultSelection({ provider: ORCHESTRATOR_PROVIDER_ID, model: 'three-layer' })
    const route = await env.catalog.resolveRoleRoute({ followDefault: true })
    expect(route.provider).toBe('google')
    expect(route.model).toBe('gemini-4-neon')
  })

  it('drives 2-layer planning -> write-denial -> exit_plan_mode -> execution routing', async () => {
    const env = createMockDshRuntime()
    env.store.saveSettings({
      ...env.store.getSettings(),
      modelsByMode: {
        'two-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
        },
        'three-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
          reviewer: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
        },
      },
    })

    const agent = makeAgent('s-2l', ORCHESTRATOR_MODEL_TWO_LAYER)
    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!
    const userMsg: DshLlmMessage = {
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', text: 'Implement helper.ts' }],
      source: { kind: 'user' },
    }

    // Step 1: Planning
    await env.runPreStep({
      agent,
      messages: [userMsg],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })

    expect(
      await env.registeredTools.get('orchestrator_exit_plan_mode')!.opts!.when!({
        agent,
        modelSelection: agent.model!.current(),
      }),
    ).toBe(true)

    const deniedWrite = (await env.runPreExecute({
      name: 'write',
      agent,
    })) as { kind: string; reason?: string }
    expect(deniedWrite.kind).toBe('deny')

    // Call adapter stream during Planning -> must route to Planner (google/gemini-4-neon)
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-2l',
      messages: [userMsg],
    })) {
      // consume
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('google')

    // Exit plan mode -> Executor
    const exitTool = env.registeredTools.get('orchestrator_exit_plan_mode')!
    const exitRes = (await exitTool.def.execute({ plan: '# Plan\n1. Create helper.ts' }, { agent })) as {
      phase: string
    }
    expect(exitRes.phase).toBe('executing')

    const allowedWrite = (await env.runPreExecute({
      name: 'write',
      agent,
    })) as { kind: string }
    expect(allowedWrite.kind).toBe('allow')

    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-2l',
      messages: [userMsg],
    })) {
      // consume
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('deepseek')

    // In 2-layer mode, turn-stopping must NOT inject review
    const injected: DshLlmMessage[] = []
    const agentWithSpy = makeAgent('s-2l', ORCHESTRATOR_MODEL_TWO_LAYER, injected)
    await env.emitTurnStopping({ agent: agentWithSpy, turn: 1 })
    expect(injected).toHaveLength(0)
  })

  it('allows direct Q&A answer in planning without triggering review', async () => {
    const env = createMockDshRuntime()
    const injected: DshLlmMessage[] = []
    const agent = makeAgent('s-qa', ORCHESTRATOR_MODEL_THREE_LAYER, injected)

    await env.runPreStep({
      agent,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'What is Cordis?' }], source: { kind: 'user' } }],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })

    // Planner answers directly without calling orchestrator_exit_plan_mode
    await env.emitTurnStopping({ agent, turn: 1 })
    expect(injected).toHaveLength(0)
  })

  it('drives 3-layer auto-review loop via agent/turn-stopping and handles REQUEST_CHANGES -> APPROVE + replan', async () => {
    const env = createMockDshRuntime()
    env.store.saveSettings({
      ...env.store.getSettings(),
      modelsByMode: {
        'two-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
        },
        'three-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
          reviewer: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
        },
      },
    })

    const injected: DshLlmMessage[] = []
    const agent = makeAgent('s-3l', ORCHESTRATOR_MODEL_THREE_LAYER, injected)
    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!

    await env.runPreStep({
      agent,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Build feature' }], source: { kind: 'user' } }],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })

    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan\n1. Implement' },
      { agent },
    )

    // Executor wants replan -> Planner -> back to Executor
    await env.registeredTools.get('orchestrator_request_replan')!.def.execute(
      { reason: 'Need different module boundary' },
      { agent },
    )
    expect(env.bridge.getStatus().activeSessions[0].phase).toBe('planning')

    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Updated Plan\n1. Implement cleanly' },
      { agent },
    )

    // Turn stops after Executor finishes -> agent/turn-stopping injects handoff notice to Reviewer!
    await env.emitTurnStopping({ agent, turn: 1 })
    expect(injected).toHaveLength(1)
    expect(injected[0].source.form).toBe('notice')
    expect(env.bridge.getStatus().activeSessions[0].phase).toBe('reviewing')

    // Write blocked during review
    const writeBlocked = (await env.runPreExecute({ name: 'edit', agent })) as { kind: string }
    expect(writeBlocked.kind).toBe('deny')

    // Round 1 review requests changes -> returns to executing round 2
    const reviewTool = env.registeredTools.get('orchestrator_submit_review')!
    const r1 = (await reviewTool.def.execute(
      { verdict: 'REQUEST_CHANGES', score: 70, summary: 'Fix edge case' },
      { agent },
    )) as { nextPhase: string; round: number }
    expect(r1.nextPhase).toBe('executing')
    expect(r1.round).toBe(2)

    // Executor finishes round 2 -> turn stopping triggers Reviewer round 2
    await env.emitTurnStopping({ agent, turn: 1 })
    expect(injected).toHaveLength(2)

    // Reviewer routes to google/gemini-4-neon
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_THREE_LAYER,
      sessionId: 's-3l',
      messages: [],
    })) {
      // consume
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('google')

    // Round 2 review APPROVES -> done
    const r2 = (await reviewTool.def.execute(
      { verdict: 'APPROVE', score: 95, summary: 'Verified clean' },
      { agent },
    )) as { nextPhase: string }
    expect(r2.nextPhase).toBe('done')

    // Turn stopping in done phase does not inject again
    await env.emitTurnStopping({ agent, turn: 1 })
    expect(injected).toHaveLength(2)
  })

  it('sanitizes cross-model replayState and foreign reasoning blocks cleanly', () => {
    const messages: DshLlmMessage[] = [
      {
        id: 'sys',
        role: 'system',
        content: [{ type: 'text', text: 'Base system' }],
        source: { kind: 'system-prompt' },
      },
      {
        id: 'a1',
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Google internal thought' },
          { type: 'text', text: 'Plan done' },
        ],
        source: {
          kind: 'model',
          provider: 'orchestrator',
          model: 'three-layer',
          replayState: { __orchOwner: 'google\0gemini-4-neon', inner: { tok: 'sig-g' } },
        },
      },
      {
        id: 'a2',
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'DeepSeek thought' },
          { type: 'text', text: 'Exec done' },
        ],
        source: {
          kind: 'model',
          provider: 'orchestrator',
          model: 'three-layer',
          replayState: { __orchOwner: 'deepseek\0deepseek-v4.1', inner: { tok: 'sig-d' } },
        },
      },
    ]

    const forDeepSeek = prepareForwardedMessages(
      messages,
      'deepseek',
      'deepseek-v4.1',
      '<orchestrator_phase>EXEC</orchestrator_phase>',
    )

    expect(forDeepSeek[0].content[0].text).toContain('Base system')
    expect(forDeepSeek[0].content[0].text).toContain('<orchestrator_phase>EXEC</orchestrator_phase>')
    // Foreign assistant message (a1) loses reasoning + replayState
    expect(forDeepSeek[1].content).toEqual([{ type: 'text', text: 'Plan done' }])
    expect((forDeepSeek[1] as Extract<DshLlmMessage, { role: 'assistant' }>).source.replayState).toBeUndefined()
    // Same-model assistant message (a2) keeps reasoning and unwraps replayState
    expect(forDeepSeek[2].content).toHaveLength(2)
    expect((forDeepSeek[2] as Extract<DshLlmMessage, { role: 'assistant' }>).source.replayState).toEqual({
      tok: 'sig-d',
    })
  })

  it('supports interactive requirePlanApproval via userQuestions and custom prompt templates', async () => {
    let askResponse = 'Keep Planning'
    let askCustom: string | undefined = 'Add unit tests'

    const env = createMockDshRuntime({
      userQuestions: {
        async ask() {
          return {
            answers: [
              {
                id: 'orchestrator-plan-review',
                selected: [askResponse],
                ...(askCustom !== undefined ? { custom: askCustom } : {}),
              },
            ],
          }
        },
      },
    })

    env.store.saveSettings({
      ...env.store.getSettings(),
      promptTemplateId: 'strict-audit',
      rolePrompts: { planner: 'CUSTOM_STRICT_PLANNER_PROMPT' },
      options: {
        ...env.store.getSettings().options,
        requirePlanApproval: true,
      },
    })

    const agent = makeAgent('s-uq', ORCHESTRATOR_MODEL_TWO_LAYER)
    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!

    await env.runPreStep({
      agent,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Audit auth' }], source: { kind: 'user' } }],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })

    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-uq',
      messages: [],
    })) {
      // consume
    }
    const sysForwarded = env.streamCalls.at(-1)!.messages.find(m => m.role === 'system')!.content[0].text
    expect(sysForwarded).toContain('CUSTOM_STRICT_PLANNER_PROMPT')

    const exitTool = env.registeredTools.get('orchestrator_exit_plan_mode')!
    await expect(
      exitTool.def.execute({ plan: '# Plan v1' }, { agent }),
    ).rejects.toThrow(/Add unit tests/)

    askResponse = 'Approve & Execute'
    askCustom = undefined
    const approved = (await exitTool.def.execute({ plan: '# Plan v2' }, { agent })) as {
      approved: boolean
      phase: string
    }
    expect(approved.approved).toBe(true)
    expect(approved.phase).toBe('executing')
  })

  it('routes 2-layer and 3-layer to independent custom models and records per-turn usage attribution', async () => {
    const env = createMockDshRuntime()
    const current = env.store.getSettings()
    env.store.saveSettings({
      ...current,
      modelsByMode: {
        'two-layer': {
          planner: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
        },
        'three-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
          reviewer: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
        },
      },
    })

    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!

    // Verify listModels reflects separate models per mode
    const items = await adapter.listModels(ORCHESTRATOR_PROVIDER_ID)
    expect(items[0].description).toContain('deepseek-v4.1')
    expect(items[1].description).toContain('gemini-4-neon')

    // Turn 1 in 2-layer -> Planner uses deepseek
    const agent2 = makeAgent('s-sep', ORCHESTRATOR_MODEL_TWO_LAYER)
    const msg2: DshLlmMessage = {
      id: 'm2',
      role: 'user',
      content: [{ type: 'text', text: 'Two layer task' }],
      source: { kind: 'user' },
    }
    await env.runPreStep({
      agent: agent2,
      messages: [msg2],
      step: 1,
      turn: 1,
      modelSelection: agent2.model!.current(),
    })
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-sep',
      messages: [msg2],
    })) {
      // consume
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('deepseek')

    // Turn 1 in 3-layer -> Planner uses google, Executor uses deepseek, Reviewer uses google
    const injected: DshLlmMessage[] = []
    const agent3 = makeAgent('s-sep-3', ORCHESTRATOR_MODEL_THREE_LAYER, injected)
    const msg3: DshLlmMessage = {
      id: 'm3',
      role: 'user',
      content: [{ type: 'text', text: 'Three layer task' }],
      source: { kind: 'user' },
    }
    await env.runPreStep({
      agent: agent3,
      messages: [msg3],
      step: 1,
      turn: 1,
      modelSelection: agent3.model!.current(),
    })
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_THREE_LAYER,
      sessionId: 's-sep-3',
      messages: [msg3],
    })) {
      // consume planner
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('google')

    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan' },
      { agent: agent3 },
    )
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_THREE_LAYER,
      sessionId: 's-sep-3',
      messages: [msg3],
    })) {
      // consume executor
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('deepseek')

    await env.emitTurnStopping({ agent: agent3, turn: 1 })
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_THREE_LAYER,
      sessionId: 's-sep-3',
      messages: [msg3],
    })) {
      // consume reviewer
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('google')

    await env.registeredTools.get('orchestrator_submit_review')!.def.execute(
      { verdict: 'APPROVE', score: 94, summary: 'Clean' },
      { agent: agent3 },
    )

    const report3 = env.usageLedger.getSessionReport('s-sep-3')
    expect(report3.totals.calls).toBe(3)
    expect(report3.totals.totalTokens).toBe(720)
    expect(report3.turns).toHaveLength(1)
    expect(report3.turns[0].promptPreview).toBe('Three layer task')
    expect(report3.turns[0].verdict).toBe('APPROVE')
    expect(report3.turns[0].score).toBe(94)
    expect(report3.turns[0].steps.map(s => `${s.role}:${s.provider}`)).toEqual([
      'planner:google',
      'executor:deepseek',
      'reviewer:google',
    ])
  })

  it('applies ephemeral per-session prompt template and extra instruction overrides without mutating globals', async () => {
    const env = createMockDshRuntime()
    const agent = makeAgent('s-ovr', ORCHESTRATOR_MODEL_TWO_LAYER)
    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!

    expect(env.store.getSettings().promptTemplateId).toBe('antigravity-engineering')
    expect(() =>
      env.bridge.setSessionOverride('s-ovr', { promptTemplateId: 'non-existent-template' }),
    ).toThrow(/Unknown prompt template/)

    const setRes = env.bridge.setSessionOverride('s-ovr', {
      promptTemplateId: 'strict-audit',
      extraInstruction: 'Zero skipped assertions allowed',
    })
    expect(setRes?.promptTemplateId).toBe('strict-audit')
    expect(setRes?.extraInstruction).toBe('Zero skipped assertions allowed')
    expect(env.store.getSettings().promptTemplateId).toBe('antigravity-engineering')

    await env.runPreStep({
      agent,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Audit payments' }], source: { kind: 'user' } }],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })

    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-ovr',
      messages: [],
    })) {
      // consume
    }
    const sysWithOverride = env.streamCalls.at(-1)!.messages.find(m => m.role === 'system')!.content[0].text
    expect(sysWithOverride).toContain('high-reliability production systems')
    expect(sysWithOverride).toContain('Zero skipped assertions allowed')

    // Clearing template preserves extraInstruction until explicitly cleared
    const partialClear = env.bridge.setSessionOverride('s-ovr', { promptTemplateId: null })
    expect(partialClear?.promptTemplateId).toBeUndefined()
    expect(partialClear?.extraInstruction).toBe('Zero skipped assertions allowed')

    // Disposing the session cleans up its ephemeral override
    await env.emitSessionDisposed({ id: 's-ovr' })
    expect(env.bridge.getSessionOverride('s-ovr')).toBeNull()
  })

  it('prevents infinite llm/adapters-updated loops when registerAdapter, replace, and dispose emit synchronously', async () => {
    const dataDir = makeTempDir()
    const eventHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const disposers: Array<() => void> = []
    const adapters = new Map<string, DshLlmAdapter>()
    let hasGoogleProvider = false
    let listModelsCalls = 0
    let replaceCount = 0
    let disposeCount = 0
    let routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void> | void) | undefined

    const emitSync = (event: string) => {
      for (const fn of [...(eventHandlers.get(event) ?? [])]) {
        fn()
      }
    }

    const ctx: DshContext = {
      llm: {
        registerAdapter(providers, adapter) {
          for (const p of providers) adapters.set(p, adapter)
          emitSync('llm/adapters-updated')
          const handle = () => {
            disposeCount += 1
            for (const p of providers) adapters.delete(p)
            emitSync('llm/adapters-updated')
          }
          handle.replace = (next: string[]) => {
            replaceCount += 1
            for (const p of providers) adapters.delete(p)
            for (const p of next) adapters.set(p, adapter)
            emitSync('llm/adapters-updated')
          }
          return handle
        },
        listProviders() {
          const list = hasGoogleProvider ? [{ id: 'google', name: 'Google' }] : []
          for (const [id, ad] of adapters) list.push(ad.providerInfo(id))
          return list
        },
        async listModels(provider) {
          const ad = adapters.get(provider)
          if (ad) return ad.listModels(provider)
          listModelsCalls += 1
          return [{ provider: 'google', id: 'gemini-4-neon', name: 'gemini-4-neon' }]
        },
        async resolveModelInfo(provider, model) {
          return {
            provider,
            id: model,
            name: model,
            context: { contextWindow: 128000 },
          }
        },
        async *stream() {
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      effect(cb) {
        const cleanup = cb()
        if (typeof cleanup === 'function') disposers.push(cleanup)
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
      on(event, listener) {
        const list = eventHandlers.get(event) ?? []
        list.push(listener)
        eventHandlers.set(event, list)
        return () => {
          const cur = eventHandlers.get(event) ?? []
          const idx = cur.indexOf(listener)
          if (idx >= 0) cur.splice(idx, 1)
        }
      },
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          cb({
            ...ctx,
            webServer: {
              register(route) {
                routeHandler = route.handler
                return () => {}
              },
            },
          })
        }
        return () => {}
      },
      get() {
        return undefined
      },
    }

    apply(ctx, { dataDir })
    expect(replaceCount).toBe(0)
    expect(listModelsCalls).toBe(0)

    // Another provider registers -> catalog learns default model -> replace() runs once, no loop
    hasGoogleProvider = true
    emitSync('llm/adapters-updated')
    await new Promise(resolve => setTimeout(resolve, 300))

    expect(listModelsCalls).toBe(1)
    expect(replaceCount).toBe(1)

    // Subsequent adapter event with unchanged labels does not trigger handle.replace again
    emitSync('llm/adapters-updated')
    await new Promise(resolve => setTimeout(resolve, 300))

    expect(listModelsCalls).toBe(2)
    expect(replaceCount).toBe(1)

    // Forced refresh via settings update (engine.updateSettings -> chatBridge.refresh(true))
    // calls handle.replace once without re-triggering listModels via llm/adapters-updated
    const server = createServer((req, res) => {
      void routeHandler?.(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = server.address() as { port: number }
      const res = await fetch(`http://127.0.0.1:${addr.port}${ROUTE_PREFIX}/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultMode: 'two-layer' }),
      })
      expect(res.status).toBe(200)
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(replaceCount).toBe(2)
      expect(listModelsCalls).toBe(2)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }

    // Disposing plugin effects must not re-trigger catalog refresh
    while (disposers.length > 0) {
      disposers.pop()!()
    }
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(disposeCount).toBe(1)
    expect(listModelsCalls).toBe(2)

    // Direct ChatOrchestratorBridge.refresh(true) also guards self-refreshing emissions
    const directStore = new OrchestratorStore(makeTempDir())
    const directCatalog = new ModelCatalogService(ctx)
    const directBridge = installChatOrchestratorBridge(ctx, directCatalog, directStore)
    let seenNonSelfEvent = false
    const offCheck = ctx.on('llm/adapters-updated', () => {
      if (!directBridge.isSelfRefreshing()) {
        seenNonSelfEvent = true
        void directCatalog.getCatalog(true)
      }
    })
    directBridge.refresh(true)
    offCheck()
    while (disposers.length > 0) {
      disposers.pop()!()
    }
    expect(seenNonSelfEvent).toBe(false)
    expect(replaceCount).toBe(3)
    expect(listModelsCalls).toBe(2)
  })

  it('supports 2-layer self-check final spot-check (auto & always) and attaches verdict to usage ledger', async () => {
    const env = createMockDshRuntime()
    env.store.saveSettings({
      ...env.store.getSettings(),
      modelsByMode: {
        'two-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
        },
        'three-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
          reviewer: { followDefault: false, followPlanner: true },
        },
      },
      options: {
        ...env.store.getSettings().options,
        twoLayerFinalReview: 'auto',
      },
    })

    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!
    const injectedAuto: DshLlmMessage[] = []
    const agentAuto = makeAgent('s-2l-auto', ORCHESTRATOR_MODEL_TWO_LAYER, injectedAuto)
    const userAuto: DshLlmMessage = {
      id: 'u-auto',
      role: 'user',
      content: [{ type: 'text', text: 'Audit and fix auth flow' }],
      source: { kind: 'user' },
    }

    await env.runPreStep({
      agent: agentAuto,
      messages: [userAuto],
      step: 1,
      turn: 1,
      modelSelection: agentAuto.model!.current(),
    })
    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan\n1. Update auth' },
      { agent: agentAuto },
    )

    // In 2-layer auto, request_final_review is exposed during executing
    expect(
      await env.registeredTools.get('orchestrator_request_final_review')!.opts!.when!({
        agent: agentAuto,
        modelSelection: agentAuto.model!.current(),
      }),
    ).toBe(true)

    const reqFinal = (await env.registeredTools
      .get('orchestrator_request_final_review')!
      .def.execute({ reason: 'Modified multi-file auth middleware' }, { agent: agentAuto })) as {
      phase: string
    }
    expect(reqFinal.phase).toBe('final_review')
    expect(env.bridge.getActiveSessionSnapshot('s-2l-auto')?.phase).toBe('final_review')

    // Write tools must be denied during final_review
    const deniedEdit = (await env.runPreExecute({ name: 'edit', agent: agentAuto })) as {
      kind: string
    }
    expect(deniedEdit.kind).toBe('deny')

    // Stream routes back to Planner (google)
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-2l-auto',
      messages: [userAuto],
    })) {
      // consume
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('google')

    // Submit review APPROVE -> settles to done & annotates ledger entry with phase=final_review
    const subRes = (await env.registeredTools.get('orchestrator_submit_review')!.def.execute(
      { verdict: 'APPROVE', score: 97, summary: 'Verified clean' },
      { agent: agentAuto },
    )) as { nextPhase: string }
    expect(subRes.nextPhase).toBe('done')
    const repAuto = env.usageLedger.getSessionReport('s-2l-auto')
    expect(repAuto.turns[0].verdict).toBe('APPROVE')
    expect(repAuto.turns[0].score).toBe(97)
    expect(repAuto.turns[0].steps.some(s => s.phase === 'final_review')).toBe(true)

    // Now test 2-layer always mode + REQUEST_CHANGES bounded rework -> clean done on round 2 stop
    env.store.saveSettings({
      ...env.store.getSettings(),
      options: {
        ...env.store.getSettings().options,
        twoLayerFinalReview: 'always',
      },
    })
    const injectedAlways: DshLlmMessage[] = []
    const agentAlways = makeAgent('s-2l-always', ORCHESTRATOR_MODEL_TWO_LAYER, injectedAlways)
    const userAlways: DshLlmMessage = {
      id: 'u-always',
      role: 'user',
      content: [{ type: 'text', text: 'Add rate limiter' }],
      source: { kind: 'user' },
    }
    await env.runPreStep({
      agent: agentAlways,
      messages: [userAlways],
      step: 1,
      turn: 1,
      modelSelection: agentAlways.model!.current(),
    })
    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan\n1. Add limiter' },
      { agent: agentAlways },
    )

    // turn-stopping automatically hands off to final_review
    await env.emitTurnStopping({ agent: agentAlways, turn: 1 })
    expect(injectedAlways).toHaveLength(1)
    expect(injectedAlways[0].content[0].text).toContain('Final Spot-Check')
    expect(env.bridge.getActiveSessionSnapshot('s-2l-always')?.phase).toBe('final_review')

    // Planner spots a gap -> returns to Executor round 2
    const rejRes = (await env.registeredTools.get('orchestrator_submit_review')!.def.execute(
      { verdict: 'REQUEST_CHANGES', score: 68, summary: 'Handle Burst=0' },
      { agent: agentAlways },
    )) as { nextPhase: string; round: number }
    expect(rejRes.nextPhase).toBe('executing')
    expect(rejRes.round).toBe(2)

    // Round 2 Executor stops -> finalReviewCount already 1 -> settles cleanly without infinite loop
    await env.emitTurnStopping({ agent: agentAlways, turn: 1 })
    expect(injectedAlways).toHaveLength(1)
    expect(env.bridge.getActiveSessionSnapshot('s-2l-always')?.phase).toBe('done')
  })

  it('supports 3-layer adaptive fast-track completion with multi-file guardrail and followPlanner routing', async () => {
    const env = createMockDshRuntime()
    env.store.saveSettings({
      ...env.store.getSettings(),
      modelsByMode: {
        'two-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
        },
        'three-layer': {
          planner: { followDefault: false, provider: 'google', model: 'gemini-4-neon' },
          executor: { followDefault: false, provider: 'deepseek', model: 'deepseek-v4.1' },
          reviewer: { followDefault: false, followPlanner: true },
        },
      },
      options: {
        ...env.store.getSettings().options,
        threeLayerReviewPolicy: 'adaptive',
      },
    })

    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!
    const modelItems = await adapter.listModels(ORCHESTRATOR_PROVIDER_ID)
    expect(modelItems[1].description).toContain('同规划')

    // Case 1: Localized 1-file edit fast-tracks past Reviewer
    const injectedFast: DshLlmMessage[] = []
    const agentFast = makeAgent('s-fast', ORCHESTRATOR_MODEL_THREE_LAYER, injectedFast)
    const msgFast: DshLlmMessage = {
      id: 'u-fast',
      role: 'user',
      content: [{ type: 'text', text: 'Fix typo in README' }],
      source: { kind: 'user' },
    }
    await env.runPreStep({
      agent: agentFast,
      messages: [msgFast],
      step: 1,
      turn: 1,
      modelSelection: agentFast.model!.current(),
    })
    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan\n1. Fix typo' },
      { agent: agentFast },
    )
    await env.runPreExecute({
      name: 'edit_file',
      arguments: { path: 'README.md' },
      agent: agentFast,
    })

    const skipRes = (await env.registeredTools
      .get('orchestrator_complete_without_review')!
      .def.execute({ reason: 'Single-word typo fix verified cleanly' }, { agent: agentFast })) as {
      phase: string
      fastTracked: boolean
    }
    expect(skipRes.fastTracked).toBe(true)
    expect(skipRes.phase).toBe('done')

    // Finalizer stream when reviewSkipped=true must stay on executor (deepseek), NOT reviewer
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_THREE_LAYER,
      sessionId: 's-fast',
      messages: [msgFast],
    })) {
      // consume
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('deepseek')
    await env.emitTurnStopping({ agent: agentFast, turn: 1 })
    expect(injectedFast).toHaveLength(0)

    // Case 2: >=3 modified files triggers guardrail and forces followPlanner Reviewer (google)
    const agentGuard = makeAgent('s-guard', ORCHESTRATOR_MODEL_THREE_LAYER, [])
    await env.runPreStep({
      agent: agentGuard,
      messages: [{ id: 'u-guard', role: 'user', content: [{ type: 'text', text: 'Refactor 3 files' }], source: { kind: 'user' } }],
      step: 1,
      turn: 1,
      modelSelection: agentGuard.model!.current(),
    })
    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan\n1. Edit three files' },
      { agent: agentGuard },
    )
    for (const file of ['src/a.ts', 'src/b.ts', 'src/c.ts']) {
      await env.runPreExecute({ name: 'edit_file', arguments: { path: file }, agent: agentGuard })
    }

    const blockedRes = (await env.registeredTools
      .get('orchestrator_complete_without_review')!
      .def.execute({ reason: 'Looks simple' }, { agent: agentGuard })) as {
      phase: string
      fastTracked: boolean
    }
    expect(blockedRes.fastTracked).toBe(false)
    expect(blockedRes.phase).toBe('reviewing')

    // Next stream routes via followPlanner -> google/gemini-4-neon!
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_THREE_LAYER,
      sessionId: 's-guard',
      messages: [],
    })) {
      // consume
    }
    expect(env.streamCalls.at(-1)!.provider).toBe('google')
    expect(env.streamCalls.at(-1)!.model).toBe('gemini-4-neon')

    // Case 3: Prior replan activates guardrail even on 1-file edit
    const agentReplan = makeAgent('s-replan-guard', ORCHESTRATOR_MODEL_THREE_LAYER, [])
    await env.runPreStep({
      agent: agentReplan,
      messages: [{ id: 'u-rep', role: 'user', content: [{ type: 'text', text: 'Small edit after replan' }], source: { kind: 'user' } }],
      step: 1,
      turn: 1,
      modelSelection: agentReplan.model!.current(),
    })
    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan v1' },
      { agent: agentReplan },
    )
    await env.registeredTools.get('orchestrator_request_replan')!.def.execute(
      { reason: 'Adjust module boundary' },
      { agent: agentReplan },
    )
    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan v2' },
      { agent: agentReplan },
    )
    await env.runPreExecute({ name: 'edit_file', arguments: { path: 'src/only.ts' }, agent: agentReplan })
    const blockedAfterReplan = (await env.registeredTools
      .get('orchestrator_complete_without_review')!
      .def.execute({ reason: '1 file only' }, { agent: agentReplan })) as {
      phase: string
      fastTracked: boolean
    }
    expect(blockedAfterReplan.fastTracked).toBe(false)
    expect(blockedAfterReplan.phase).toBe('reviewing')
  })

  it('preserves phase across multi-step agent/pre-step calls and nudges once before settling', async () => {
    const env = createMockDshRuntime()
    const injected: DshLlmMessage[] = []
    const agent = makeAgent('s-prestep', ORCHESTRATOR_MODEL_THREE_LAYER, injected)
    const u1: DshLlmMessage = {
      id: 'human-1',
      role: 'user',
      content: [{ type: 'text', text: 'First task' }],
      source: { kind: 'user' },
    }
    const u2: DshLlmMessage = {
      id: 'human-2',
      role: 'user',
      content: [{ type: 'text', text: 'Second task' }],
      source: { kind: 'user' },
    }

    await env.runPreStep({
      agent,
      messages: [u1],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })
    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan\n1. Do step' },
      { agent },
    )
    expect(env.bridge.getActiveSessionSnapshot('s-prestep')?.phase).toBe('executing')

    // Cumulative history on step=2 with same human message must NOT reset executing back to planning!
    await env.runPreStep({
      agent,
      messages: [
        u1,
        {
          id: 'a-plan',
          role: 'assistant',
          content: [{ type: 'text', text: 'Handing off' }],
          source: { kind: 'model', provider: 'google', model: 'gemini-4-neon' },
        },
      ],
      step: 2,
      turn: 1,
      modelSelection: agent.model!.current(),
    })
    expect(env.bridge.getActiveSessionSnapshot('s-prestep')?.phase).toBe('executing')

    // Reviewer handoff -> Reviewer stops without calling submit_review -> nudged once -> next stop settles done
    await env.emitTurnStopping({ agent, turn: 1 })
    expect(env.bridge.getActiveSessionSnapshot('s-prestep')?.phase).toBe('reviewing')
    expect(injected).toHaveLength(1)

    await env.emitTurnStopping({ agent, turn: 1 })
    expect(injected).toHaveLength(2)
    expect(injected[1].content[0].text).toContain('[Orchestrator Reminder]')
    expect(env.bridge.getActiveSessionSnapshot('s-prestep')?.phase).toBe('reviewing')

    await env.emitTurnStopping({ agent, turn: 1 })
    expect(injected).toHaveLength(2)
    expect(env.bridge.getActiveSessionSnapshot('s-prestep')?.phase).toBe('done')

    // Sending a genuinely new human message resets immediately to planning
    await env.runPreStep({
      agent,
      messages: [u1, u2],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })
    expect(env.bridge.getActiveSessionSnapshot('s-prestep')?.phase).toBe('planning')
  })

  it('compacts noisy pre-review traces in diff-first mode with zero orphan tool pairs', () => {
    // Case A: Notice-triggered review handoff
    const noticeHistory: DshLlmMessage[] = [
      {
        id: 'sys',
        role: 'system',
        content: [{ type: 'text', text: 'System prompt' }],
        source: { kind: 'system-prompt' },
      },
      {
        id: 'u1',
        role: 'user',
        content: [{ type: 'text', text: 'Fix parser edge case' }],
        source: { kind: 'user' },
      },
      {
        id: 'a-read',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'tc-read', name: 'read_file', arguments: '{"path":"src/p.ts"}' }],
        source: { kind: 'model', provider: 'google', model: 'gemini-4-neon' },
      },
      {
        id: 't-read',
        role: 'tool',
        toolCallId: 'tc-read',
        content: [{ type: 'text', text: 'HUGE_NOISY_FILE_CONTENT_SHOULD_BE_COMPACTED' }],
        source: { kind: 'tool', callId: 'tc-read' },
      },
      {
        id: 'a-exec',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'tc-cmd', name: 'run_command', arguments: '{"command":"pnpm test"}' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1' },
      },
      {
        id: 't-cmd',
        role: 'tool',
        toolCallId: 'tc-cmd',
        content: [{ type: 'text', text: '7 tests passed' }],
        source: { kind: 'tool', callId: 'tc-cmd' },
      },
      {
        id: 'a-summary',
        role: 'assistant',
        content: [{ type: 'text', text: 'Fixed null handling and verified all tests pass.' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1' },
      },
      {
        id: 'handoff',
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[Orchestrator Handoff] Layer 2 Executor has finished Round 1/2.\nNow Layer 3 Reviewer takes over in independent audit mode.\nCall orchestrator_submit_review.',
          },
        ],
        source: { kind: 'orchestrator-handoff', form: 'notice' },
      },
      {
        id: 'a-rev-read',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'tc-rev', name: 'read_file', arguments: '{"path":"src/p.ts"}' }],
        source: { kind: 'model', provider: 'google', model: 'gemini-4-neon' },
      },
      {
        id: 't-rev-read',
        role: 'tool',
        toolCallId: 'tc-rev',
        content: [{ type: 'text', text: 'Post-handoff read output must remain intact' }],
        source: { kind: 'tool', callId: 'tc-rev' },
      },
    ]

    const compacted = compactMessagesForReview(noticeHistory, {
      planText: '# Plan\n1. Fix null check',
      modifiedFiles: ['src/p.ts'],
      diffSnapshot: 'diff --git a/src/p.ts b/src/p.ts',
    })

    const combinedText = compacted.map(m => m.content.map(b => ('text' in b ? b.text : '')).join('')).join('\n')
    expect(combinedText).not.toContain('HUGE_NOISY_FILE_CONTENT_SHOULD_BE_COMPACTED')
    expect(combinedText).toContain('pnpm test')
    expect(combinedText).toContain('diff --git a/src/p.ts b/src/p.ts')
    expect(combinedText).toContain('Post-handoff read output must remain intact')
    expect(compacted.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant', 'tool'])

    // Verify 100% tool-call <-> tool pairing
    const callIds = new Set<string>()
    for (const m of compacted) {
      if (m.role === 'assistant') {
        for (const b of m.content) {
          if (b.type === 'tool-call') callIds.add(b.id)
        }
      } else if (m.role === 'tool') {
        expect(callIds.has(m.toolCallId)).toBe(true)
      }
    }

    // Case B: Tool-triggered entry (`orchestrator_request_final_review`) keeps matching tool-call paired!
    const toolTriggered: DshLlmMessage[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Update config' }], source: { kind: 'user' } },
      {
        id: 'a-read-1',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'tc-old', name: 'read_file', arguments: '{"path":"a.ts"}' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1' },
      },
      {
        id: 't-read-1',
        role: 'tool',
        toolCallId: 'tc-old',
        content: [{ type: 'text', text: 'OLD_READ_NOISE' }],
        source: { kind: 'tool', callId: 'tc-old' },
      },
      {
        id: 'a-final',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Done updating config.' },
          {
            type: 'tool-call',
            id: 'tc-req-final',
            name: 'orchestrator_request_final_review',
            arguments: '{"reason":"Check schema"}',
          },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4.1' },
      },
      {
        id: 't-final',
        role: 'tool',
        toolCallId: 'tc-req-final',
        content: [{ type: 'text', text: 'Handed off to Layer 1 Planner for Final Spot-Check' }],
        source: { kind: 'tool', callId: 'tc-req-final' },
      },
    ]

    const compactedTool = compactMessagesForReview(toolTriggered, {
      planText: '# Plan\nUpdate config',
      modifiedFiles: ['a.ts'],
    })
    expect(compactedTool.map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
    const ownerAssistant = compactedTool[1] as Extract<DshLlmMessage, { role: 'assistant' }>
    expect(ownerAssistant.content.some(b => b.type === 'tool-call' && b.id === 'tc-req-final')).toBe(true)
    const serializedToolCase = compactedTool
      .map(m => m.content.map(b => ('text' in b ? b.text : '')).join(''))
      .join('\n')
    expect(serializedToolCase).not.toContain('OLD_READ_NOISE')
  })

  it('includes cacheReadTokens and cacheWriteTokens in usage ledger without double-counting when totalTokens is omitted or already includes cache', async () => {
    const env = createMockDshRuntime()
    const adapter = env.adapters.get(ORCHESTRATOR_PROVIDER_ID)!
    const agent = makeAgent('s-cache-usage', ORCHESTRATOR_MODEL_TWO_LAYER)
    const msg: DshLlmMessage = {
      id: 'u-cache-1',
      role: 'user',
      content: [{ type: 'text', text: 'Check cache accounting' }],
      source: { kind: 'user' },
    }

    await env.runPreStep({
      agent,
      messages: [msg],
      step: 1,
      turn: 1,
      modelSelection: agent.model!.current(),
    })

    // Stream 1: Anthropic-style usage omitting totalTokens, with cacheRead + cacheWrite
    env.setStreamHandler(async function* (opts) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `Reply from ${opts.provider}/${opts.model}` }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: `Reply from ${opts.provider}/${opts.model}` },
      }
      yield {
        type: 'usage',
        usage: { inputTokens: 150, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 200 },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })

    const emittedChunks: DshLlmStreamChunk[] = []
    for await (const c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-cache-usage',
      messages: [msg],
    })) {
      emittedChunks.push(c)
    }

    // Raw yielded usage chunk must not be mutated
    const yieldedUsage = emittedChunks.find(c => c.type === 'usage') as Extract<
      DshLlmStreamChunk,
      { type: 'usage' }
    >
    expect(yieldedUsage.usage.totalTokens).toBeUndefined()

    // Stream 2: Provider already reports totalTokens including cache -> no double-counting
    env.setStreamHandler(async function* (opts) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `Exec from ${opts.provider}/${opts.model}` }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: `Exec from ${opts.provider}/${opts.model}` },
      }
      yield {
        type: 'usage',
        usage: {
          inputTokens: 100,
          outputTokens: 60,
          cacheReadTokens: 340,
          cacheWriteTokens: 0,
          totalTokens: 500,
        },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })

    await env.registeredTools.get('orchestrator_exit_plan_mode')!.def.execute(
      { plan: '# Plan\n1. Verify' },
      { agent },
    )
    for await (const _c of adapter.stream({
      provider: ORCHESTRATOR_PROVIDER_ID,
      model: ORCHESTRATOR_MODEL_TWO_LAYER,
      sessionId: 's-cache-usage',
      messages: [msg],
    })) {
      // consume
    }

    const rep = env.usageLedger.getSessionReport('s-cache-usage')
    expect(rep.totals.calls).toBe(2)
    expect(rep.totals.inputTokens).toBe(250)
    expect(rep.totals.cacheReadTokens).toBe(940)
    expect(rep.totals.cacheWriteTokens).toBe(200)
    expect(rep.totals.totalInputTokens).toBe(1390)
    // Call 1: 150+50+600+200 = 1000; Call 2: 500 -> total 1500 (no double-count)
    expect(rep.totals.totalTokens).toBe(1500)
  })
})
