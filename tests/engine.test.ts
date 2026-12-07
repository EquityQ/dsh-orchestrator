import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelCatalogService } from '../src/host/catalog.js'
import type { DshContext, DshLlmStreamChunk, DshLlmStreamOptions } from '../src/host/dsh-types.js'
import { OrchestratorEngine } from '../src/host/engine.js'
import { OrchestratorStore } from '../src/host/store.js'
import type { OrchestratorSseEvent, RunRecord } from '../src/shared/types.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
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

type StreamScriptFn = (opts: DshLlmStreamOptions, callIdx: number) => AsyncIterable<DshLlmStreamChunk>

function createHarness(scriptFn: StreamScriptFn) {
  const dataDir = makeTempDir('orch-data-')
  const workspaceDir = makeTempDir('orch-ws-')
  let callCounter = 0

  const ctx: DshContext = {
    llm: {
      listProviders: () => [{ id: 'mock', name: 'Mock Provider' }],
      listModels: async () => [
        { provider: 'mock', id: 'think-pro', name: 'Think Pro' },
        { provider: 'mock', id: 'exec-fast', name: 'Exec Fast' },
      ],
      resolveModelInfo: async (_p, m) => ({
        provider: 'mock',
        id: m,
        name: m,
        context: { contextWindow: 128000 },
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      }),
      async prepareCall(config) {
        return {
          config,
          stream: opts => {
            callCounter += 1
            return scriptFn(opts, callCounter)
          },
        }
      },
      stream: opts => {
        callCounter += 1
        return scriptFn(opts, callCounter)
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
            provider: 'mock',
            model: 'think-pro',
            reasoningEffort: 'high',
          }),
        }
      }
      return undefined
    },
  }

  const store = new OrchestratorStore(dataDir)
  const catalog = new ModelCatalogService(ctx)
  const engine = new OrchestratorEngine(ctx, catalog, store)
  return { dataDir, workspaceDir, store, catalog, engine }
}

async function* textChunks(text: string, reasoning = ''): AsyncIterable<DshLlmStreamChunk> {
  if (reasoning) {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: reasoning }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } }
  }
  yield { type: 'block-start', index: 1, blockType: 'text' }
  yield { type: 'text-delta', index: 1, text }
  yield { type: 'block-end', index: 1, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function getSystemText(opts: DshLlmStreamOptions): string {
  return opts.messages.find(m => m.role === 'system')?.content?.[0]?.text ?? ''
}

function getUserText(opts: DshLlmStreamOptions): string {
  return opts.messages.find(m => m.role === 'user')?.content?.[0]?.text ?? ''
}

async function waitForEvent(
  events: OrchestratorSseEvent[],
  predicate: (e: OrchestratorSseEvent) => boolean,
  timeoutMs = 5000,
): Promise<OrchestratorSseEvent> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const hit = events.find(predicate)
    if (hit) return hit
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for event')
}

describe('OrchestratorEngine', () => {
  it('completes a two-layer run with workspace tool edits and tracks modified files', async () => {
    const { workspaceDir, engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks(
          'Plan ready.\n```orchestrator-plan\n{"summary":"Create hello.txt","steps":[{"id":"S1","title":"Write file","detail":"Create hello.txt"}],"acceptanceCriteria":["File exists"],"risks":[]}\n```',
          'Thinking through plan...',
        )
      }
      // Executor: step 1 calls write_file, step 2 finishes
      const hasToolResult = opts.messages.some(m => m.role === 'tool')
      if (!hasToolResult) {
        return (async function* () {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'tool-call-delta',
            index: 0,
            id: 'call-write-1',
            name: 'write_file',
            argumentsDelta: JSON.stringify({ path: 'hello.txt', content: 'hello dsh' }),
          }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: 'call-write-1',
              name: 'write_file',
              arguments: JSON.stringify({ path: 'hello.txt', content: 'hello dsh' }),
            },
          }
          yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        })()
      }
      return textChunks('Created `hello.txt` successfully.')
    })

    const run = engine.startRun({
      prompt: 'Create hello.txt',
      mode: 'two-layer',
      workspacePath: workspaceDir,
    })

    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(settled.status).toBe('completed')
    expect(settled.stages.map(s => s.role)).toEqual(['planner', 'executor'])
    expect(settled.stages[0].parsedPlan?.summary).toBe('Create hello.txt')
    expect(settled.modifiedFiles).toEqual(['hello.txt'])
    expect(readFileSync(path.join(workspaceDir, 'hello.txt'), 'utf8')).toBe('hello dsh')
    expect(settled.totalUsage.totalTokens).toBe(400)
  })

  it('supports human plan approval gate with revise feedback then approve', async () => {
    let planCount = 0
    const { workspaceDir, engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      const user = getUserText(opts)
      if (sys.includes('Layer 1: Planner')) {
        planCount += 1
        const note = user.includes('Include tests') ? 'Revised with tests' : 'Initial plan'
        return textChunks(
          `\`\`\`orchestrator-plan\n{"summary":"${note}","steps":[{"id":"S1","title":"${note}","detail":""}],"acceptanceCriteria":[],"risks":[]}\n\`\`\``,
        )
      }
      return textChunks('Executed revised plan.')
    })

    const events: OrchestratorSseEvent[] = []
    engine.subscribe(e => events.push(e))

    const run = engine.startRun({
      prompt: 'Build feature',
      mode: 'two-layer',
      workspacePath: workspaceDir,
      options: { requirePlanApproval: true, workspaceToolsEnabled: false },
    })

    await waitForEvent(events, e => e.type === 'gate.waiting' && e.gate.kind === 'plan_approval')
    engine.resolveGate(run.id, { action: 'revise', feedback: 'Include tests' })

    // Wait for second gate waiting
    await waitForEvent(
      events,
      e => e.type === 'run.updated' && e.run.stages.filter(s => s.role === 'planner').length === 2 && e.run.status === 'awaiting_plan_approval',
    )
    engine.resolveGate(run.id, { action: 'approve' })

    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(planCount).toBe(2)
    expect(settled.status).toBe('completed')
    expect(settled.stages.map(s => s.role)).toEqual(['planner', 'planner', 'executor'])
    expect(settled.stages[1].parsedPlan?.summary).toBe('Revised with tests')
  })

  it('completes three-layer mode immediately on round 1 APPROVE', async () => {
    const { engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks('```orchestrator-plan\n{"summary":"Plan","steps":[],"acceptanceCriteria":[],"risks":[]}\n```')
      }
      if (sys.includes('Layer 2: Executor')) {
        return textChunks('Implemented everything.')
      }
      return textChunks('```orchestrator-review\n{"verdict":"APPROVE","score":96,"summary":"Looks solid","findings":[]}\n```')
    })

    const run = engine.startRun({
      prompt: 'Build and review',
      mode: 'three-layer',
      options: { workspaceToolsEnabled: false },
    })
    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(settled.status).toBe('completed')
    expect(settled.finalVerdict).toBe('APPROVE')
    expect(settled.stages.map(s => s.role)).toEqual(['planner', 'executor', 'reviewer'])
  })

  it('auto-iterates in three-layer mode on REQUEST_CHANGES and passes on round 2', async () => {
    let reviewCount = 0
    const { engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks('```orchestrator-plan\n{"summary":"Plan","steps":[],"acceptanceCriteria":[],"risks":[]}\n```')
      }
      if (sys.includes('Layer 2: Executor')) {
        const user = getUserText(opts)
        return textChunks(user.includes('Fix edge case') ? 'Fixed edge case.' : 'Initial draft.')
      }
      reviewCount += 1
      if (reviewCount === 1) {
        return textChunks(
          '```orchestrator-review\n{"verdict":"REQUEST_CHANGES","score":65,"summary":"Missing check","findings":[{"severity":"major","title":"Edge case","detail":"Handle empty input"}],"revisionInstructions":"Fix edge case"}\n```',
        )
      }
      return textChunks('```orchestrator-review\n{"verdict":"APPROVE","score":93,"summary":"All good","findings":[]}\n```')
    })

    const run = engine.startRun({
      prompt: 'Implement parser',
      mode: 'three-layer',
      options: { maxReviewRounds: 3, autoIterateOnReject: true, workspaceToolsEnabled: false },
    })
    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(settled.status).toBe('completed')
    expect(settled.currentRound).toBe(2)
    expect(settled.finalVerdict).toBe('APPROVE')
    expect(settled.stages.map(s => `${s.round}:${s.role}`)).toEqual([
      '1:planner',
      '1:executor',
      '1:reviewer',
      '2:executor',
      '2:reviewer',
    ])
  })

  it('returns to planner on NEEDS_REPLAN in three-layer mode', async () => {
    let reviewCount = 0
    const { engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks('```orchestrator-plan\n{"summary":"Updated Plan","steps":[],"acceptanceCriteria":[],"risks":[]}\n```')
      }
      if (sys.includes('Layer 2: Executor')) {
        return textChunks('Executed updated plan.')
      }
      reviewCount += 1
      if (reviewCount === 1) {
        return textChunks(
          '```orchestrator-review\n{"verdict":"NEEDS_REPLAN","score":40,"summary":"Wrong architecture","findings":[],"revisionInstructions":"Redesign module layout"}\n```',
        )
      }
      return textChunks('```orchestrator-review\n{"verdict":"APPROVE","score":91,"summary":"Approved after replan","findings":[]}\n```')
    })

    const run = engine.startRun({
      prompt: 'Refactor module',
      mode: 'three-layer',
      options: { maxReviewRounds: 3, autoIterateOnReject: true, allowReplan: true, workspaceToolsEnabled: false },
    })
    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(settled.status).toBe('completed')
    expect(settled.finalVerdict).toBe('APPROVE')
    expect(settled.stages.map(s => `${s.round}:${s.role}`)).toEqual([
      '1:planner',
      '1:executor',
      '1:reviewer',
      '2:planner',
      '2:executor',
      '2:reviewer',
    ])
  })

  it('pauses at human review decision gate when autoIterateOnReject is false', async () => {
    let reviewCount = 0
    const { engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks('```orchestrator-plan\n{"summary":"Plan","steps":[],"acceptanceCriteria":[],"risks":[]}\n```')
      }
      if (sys.includes('Layer 2: Executor')) {
        return textChunks('Executed.')
      }
      reviewCount += 1
      return textChunks(
        '```orchestrator-review\n{"verdict":"REQUEST_CHANGES","score":72,"summary":"Needs minor polish","findings":[]}\n```',
      )
    })

    const events: OrchestratorSseEvent[] = []
    engine.subscribe(e => events.push(e))

    const run = engine.startRun({
      prompt: 'Task with manual review gate',
      mode: 'three-layer',
      options: { autoIterateOnReject: false, workspaceToolsEnabled: false },
    })

    await waitForEvent(events, e => e.type === 'gate.waiting' && e.gate.kind === 'review_decision')
    engine.resolveGate(run.id, { action: 'accept' })

    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(reviewCount).toBe(1)
    expect(settled.status).toBe('completed')
    expect(settled.finalVerdict).toBe('REQUEST_CHANGES')
  })

  it('aborts an active run cleanly mid-stream', async () => {
    const { engine } = createHarness(opts => {
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Working...' }
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 4000)
          opts.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            resolve()
          }, { once: true })
        })
        if (opts.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted' } }
          return
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    })

    const run = engine.startRun({
      prompt: 'Long running task',
      mode: 'two-layer',
      options: { workspaceToolsEnabled: false },
    })

    await new Promise(r => setTimeout(r, 40))
    engine.abortRun(run.id)

    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(settled.status).toBe('aborted')
    expect(settled.stages[0].status).toBe('aborted')
  })

  it('recovers leftover active runs from disk as interrupted on store reload', () => {
    const dataDir = makeTempDir('orch-recover-')
    const store1 = new OrchestratorStore(dataDir)
    const staleRun: RunRecord = {
      id: 'stale-run-1',
      title: 'Crashed run',
      prompt: 'Something interrupted',
      mode: 'two-layer',
      status: 'running',
      currentRound: 1,
      maxReviewRounds: 1,
      models: {
        planner: { followDefault: true },
        executor: { followDefault: true },
        reviewer: { followDefault: true },
      },
      options: store1.getSettings().options,
      stages: [
        {
          id: 'st-1',
          round: 1,
          role: 'planner',
          status: 'running',
          provider: 'mock',
          model: 'dfmodel',
          startedAt: Date.now() - 1000,
          reasoningText: '',
          outputText: '',
          toolCalls: [],
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
          stepsCount: 1,
        },
      ],
      modifiedFiles: [],
      totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
    }
    store1.saveRun(staleRun)

    // Reload from a fresh OrchestratorStore instance
    const store2 = new OrchestratorStore(dataDir)
    const recovered = store2.getRun('stale-run-1')
    expect(recovered?.status).toBe('interrupted')
    expect(recovered?.stages[0].status).toBe('aborted')
  })
})
