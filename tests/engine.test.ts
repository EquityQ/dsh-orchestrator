import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelCatalogService } from '../src/host/catalog.js'
import type { DshContext, DshLlmStreamChunk, DshLlmStreamOptions } from '../src/host/dsh-types.js'
import { OrchestratorEngine } from '../src/host/engine.js'
import { OrchestratorStore } from '../src/host/store.js'
import {
  addUsage,
  createEmptyUsage,
  normalizeSettings,
  normalizeTokenUsage,
  summarizeRun,
} from '../src/shared/defaults.js'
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

  it('runs 2-layer Planner final spot-check when Executor requests it and handles REQUEST_CHANGES rework', async () => {
    let execCount = 0
    const seenToolNamesByCall: Array<{ role: string; tools: string[] }> = []
    const { engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      const toolNames = (opts.tools ?? []).map(t => t.name)
      if (sys.includes('Final Spot-Check')) {
        seenToolNamesByCall.push({ role: 'final_review', tools: toolNames })
        return textChunks(
          '```orchestrator-review\n{"verdict":"REQUEST_CHANGES","score":72,"summary":"Add null guard","findings":[],"revisionInstructions":"Handle null input"}\n```',
        )
      }
      if (sys.includes('Layer 1: Planner')) {
        seenToolNamesByCall.push({ role: 'planner', tools: toolNames })
        return textChunks(
          '```orchestrator-plan\n{"summary":"Build module","steps":[{"id":"S1","title":"Write","detail":"Write"}],"acceptanceCriteria":[],"risks":[]}\n```',
        )
      }
      execCount += 1
      seenToolNamesByCall.push({ role: 'executor', tools: toolNames })
      if (execCount === 1) {
        return textChunks(
          'Implemented core parser.\n[REQUEST_FINAL_REVIEW: touched shared parser and untested edge path]',
        )
      }
      return textChunks('Added null guard and verified.')
    })

    const run = engine.startRun({
      prompt: 'Update shared parser',
      mode: 'two-layer',
      options: {
        twoLayerFinalReview: 'auto',
        autoIterateOnReject: true,
        workspaceToolsEnabled: true,
      },
    })
    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(settled.status).toBe('completed')
    expect(settled.finalVerdict).toBe('REQUEST_CHANGES')
    expect(settled.finalSummary).toBe('Added null guard and verified.')
    expect(settled.stages.map(s => `${s.role}:${s.stageKind ?? s.role}`)).toEqual([
      'planner:planner',
      'executor:executor',
      'planner:final_review',
      'executor:executor',
    ])
    const finalStageCall = seenToolNamesByCall.find(c => c.role === 'final_review')
    expect(finalStageCall?.tools).not.toContain('write_file')
    expect(finalStageCall?.tools).not.toContain('edit_file')
  })

  it('supports 3-layer adaptive [SKIP_REVIEW:] fast-track on 1-file edits and blocks when >=3 files change', async () => {
    // Fast-track on 1 modified file
    const h1 = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks('```orchestrator-plan\n{"summary":"Typo fix","steps":[],"acceptanceCriteria":[],"risks":[]}\n```')
      }
      if (sys.includes('Layer 2: Executor')) {
        const hasToolResult = opts.messages.some(m => m.role === 'tool')
        if (!hasToolResult) {
          return (async function* () {
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: 'w1',
                name: 'write_file',
                arguments: JSON.stringify({ path: 'one.txt', content: 'fixed' }),
              },
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          })()
        }
        return textChunks('Fixed typo in one.txt.\n[SKIP_REVIEW: Trivial single-file typo fix]')
      }
      throw new Error('Reviewer must not run on fast-tracked 1-file edit')
    })

    const run1 = h1.engine.startRun({
      prompt: 'Fix typo in one.txt',
      mode: 'three-layer',
      workspacePath: h1.workspaceDir,
      options: { threeLayerReviewPolicy: 'adaptive' },
    })
    const settled1 = (await h1.engine.waitForRun(run1.id)) as RunRecord
    expect(settled1.status).toBe('completed')
    expect(settled1.reviewSkippedReason).toBe('Trivial single-file typo fix')
    expect(settled1.stages.map(s => s.role)).toEqual(['planner', 'executor'])
    expect(settled1.finalSummary).toBe('Fixed typo in one.txt.')

    // Guardrail activates when >=3 files were modified
    let step = 0
    const h2 = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks('```orchestrator-plan\n{"summary":"Multi-file","steps":[],"acceptanceCriteria":[],"risks":[]}\n```')
      }
      if (sys.includes('Layer 3: Reviewer')) {
        return textChunks('```orchestrator-review\n{"verdict":"APPROVE","score":91,"summary":"Checked all 3 files","findings":[]}\n```')
      }
      step += 1
      if (step <= 3) {
        const file = `f${step}.txt`
        return (async function* () {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `wf-${step}`,
              name: 'write_file',
              arguments: JSON.stringify({ path: file, content: `v${step}` }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        })()
      }
      return textChunks('Edited 3 files.\n[SKIP_REVIEW: Should be blocked by guardrail]')
    })

    const run2 = h2.engine.startRun({
      prompt: 'Edit 3 files',
      mode: 'three-layer',
      workspacePath: h2.workspaceDir,
      options: { threeLayerReviewPolicy: 'adaptive' },
    })
    const settled2 = (await h2.engine.waitForRun(run2.id)) as RunRecord
    expect(settled2.status).toBe('completed')
    expect(settled2.reviewSkippedReason).toBeUndefined()
    expect(settled2.finalVerdict).toBe('APPROVE')
    expect(settled2.stages.map(s => s.role)).toEqual(['planner', 'executor', 'reviewer'])
  })

  it('resolves Reviewer followPlanner by default, attaches live git diff + verification digest in diff-first mode, and preserves promptTemplateId on rerun', async () => {
    let reviewerUserMsg = ''
    let stepNum = 0
    const { workspaceDir, engine } = createHarness(opts => {
      const sys = getSystemText(opts)
      if (sys.includes('Layer 1: Planner')) {
        return textChunks('```orchestrator-plan\n{"summary":"Git repo test","steps":[],"acceptanceCriteria":[],"risks":[]}\n```')
      }
      if (sys.includes('Layer 3: Reviewer')) {
        reviewerUserMsg = getUserText(opts)
        return textChunks('```orchestrator-review\n{"verdict":"APPROVE","score":95,"summary":"Verified git diff","findings":[]}\n```')
      }
      stepNum += 1
      if (stepNum === 1) {
        return (async function* () {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: 'edit-tracked',
              name: 'write_file',
              arguments: JSON.stringify({ path: 'app.txt', content: 'v2\n' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        })()
      }
      if (stepNum === 2) {
        return (async function* () {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: 'cmd-check',
              name: 'run_command',
              arguments: JSON.stringify({ command: 'node -e "console.log(123)"' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        })()
      }
      return textChunks('Updated app.txt and ran node check.')
    })

    // Initialize a real git repo in workspaceDir so captureGitDiffSnapshot sees a live unified diff
    execFileSync('git', ['init'], { cwd: workspaceDir, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceDir, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspaceDir, windowsHide: true })
    writeFileSync(path.join(workspaceDir, 'app.txt'), 'v1\n', 'utf8')
    execFileSync('git', ['add', 'app.txt'], { cwd: workspaceDir, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir, windowsHide: true })

    // Backward compat: explicit followDefault: true stays true; omitted reviewer uses followPlanner
    const legacyNorm = normalizeSettings({ models: { reviewer: { followDefault: true } } })
    expect(legacyNorm.models.reviewer).toEqual({ followDefault: true })
    const freshNorm = normalizeSettings({})
    expect(freshNorm.models.reviewer).toEqual({ followDefault: false, followPlanner: true })

    const run = engine.startRun({
      prompt: 'Update app.txt cleanly',
      mode: 'three-layer',
      workspacePath: workspaceDir,
      promptTemplateId: 'strict-audit',
      models: {
        planner: { followDefault: false, provider: 'mock', model: 'exec-fast' },
        executor: { followDefault: false, provider: 'mock', model: 'exec-fast' },
        reviewer: { followDefault: false, followPlanner: true },
      },
      options: { reviewContextMode: 'diff-first' },
    })

    const settled = (await engine.waitForRun(run.id)) as RunRecord
    expect(settled.status).toBe('completed')
    // Reviewer followed planner model ('exec-fast')
    expect(settled.stages[2].model).toBe('exec-fast')
    expect(reviewerUserMsg).toContain('## Live Git Diff Snapshot')
    expect(reviewerUserMsg).toContain('### Unified Diff')
    expect(reviewerUserMsg).toContain('## Executor Verification Evidence')
    expect(reviewerUserMsg).toContain('123')

    // rerun preserves promptTemplateId
    stepNum = 0
    const reRun = engine.rerun(settled.id)
    expect(reRun.promptTemplateId).toBe('strict-audit')
    await engine.waitForRun(reRun.id)
  })

  it('normalizes token usage across addUsage and legacy RunRecords reloaded from OrchestratorStore', () => {
    // 1. Omitted totalTokens includes cacheRead + cacheWrite
    const acc1 = addUsage(createEmptyUsage(), {
      inputTokens: 120,
      outputTokens: 80,
      cacheReadTokens: 400,
      cacheWriteTokens: 100,
    })
    expect(acc1).toEqual({
      inputTokens: 120,
      outputTokens: 80,
      cacheReadTokens: 400,
      cacheWriteTokens: 100,
      totalTokens: 700,
    })

    // 2. Reported totalTokens excluding cache is upgraded without losing non-cached components
    const acc2 = addUsage(acc1, {
      inputTokens: 50,
      outputTokens: 30,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      totalTokens: 80,
    })
    expect(acc2.totalTokens).toBe(700 + 280)

    // 3. Authoritative totalTokens already including cache is NOT double-counted
    const alreadyIncl = normalizeTokenUsage({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      totalTokens: 500,
    })
    expect(alreadyIncl.totalTokens).toBe(500)

    // 4. Authoritative larger totalTokens (e.g., extra reasoning tokens) is preserved
    const largerTotal = normalizeTokenUsage({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      totalTokens: 420,
    })
    expect(largerTotal.totalTokens).toBe(420)

    // 5. Legacy RunRecord loaded from OrchestratorStore upgrades stage & run totalUsage
    const dataDir = makeTempDir('orch-legacy-run-')
    const store1 = new OrchestratorStore(dataDir)
    const legacyRun: RunRecord = {
      id: 'legacy-run-1',
      title: 'Legacy run without cached totals',
      prompt: 'Test legacy run',
      mode: 'two-layer',
      status: 'completed',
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
          id: 'st-legacy-1',
          round: 1,
          role: 'planner',
          status: 'completed',
          provider: 'mock',
          model: 'dfmodel',
          startedAt: Date.now() - 2000,
          finishedAt: Date.now() - 1000,
          durationMs: 1000,
          reasoningText: '',
          outputText: 'Plan',
          toolCalls: [],
          usage: {
            inputTokens: 200,
            outputTokens: 100,
            cacheReadTokens: 600,
            cacheWriteTokens: 150,
            totalTokens: 300,
          },
          stepsCount: 1,
        },
      ],
      modifiedFiles: [],
      totalUsage: {
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 600,
        cacheWriteTokens: 150,
        totalTokens: 300,
      },
      createdAt: Date.now() - 2000,
      updatedAt: Date.now() - 1000,
      finishedAt: Date.now() - 1000,
    }
    store1.saveRun(legacyRun)

    const store2 = new OrchestratorStore(dataDir)
    const loaded = store2.getRun('legacy-run-1')!
    expect(loaded.stages[0].usage.totalTokens).toBe(1050)
    expect(loaded.totalUsage.totalTokens).toBe(1050)
    expect(summarizeRun(loaded).totalTokens).toBe(1050)
  })
})
