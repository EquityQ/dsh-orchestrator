import { computeActualTotalTokens, isFollowPlannerRef } from '../shared/defaults.js'
import type { ModelSelectionRef, OrchestrationMode, RunRecord } from '../shared/types.js'
import type { DshCommandsService, DshContext } from './dsh-types.js'
import type { OrchestratorEngine } from './engine.js'

function formatCommandModelRef(ref: ModelSelectionRef, plannerRef?: ModelSelectionRef): string {
  if (isFollowPlannerRef(ref)) {
    if (plannerRef && !isFollowPlannerRef(plannerRef)) {
      return `Follow Planner (${formatCommandModelRef(plannerRef)})`
    }
    return 'Follow Planner'
  }
  return ref.followDefault ? 'DSH Default' : `${ref.provider}/${ref.model}`
}

function resolveSessionWorkspace(ctx: DshContext, session: unknown, engine: OrchestratorEngine): string | undefined {
  if (session && typeof session === 'object') {
    const s = session as { header?: { cwd?: string } }
    try {
      const wd = ctx.get('workingDirectory')
      const resolved = wd?.get?.(session)
      if (typeof resolved === 'string' && resolved.trim()) return resolved.trim()
    } catch {
      // Fallback to session header cwd.
    }
    if (typeof s.header?.cwd === 'string' && s.header.cwd.trim()) {
      return s.header.cwd.trim()
    }
  }
  return engine.listWorkspaces().defaultWorkspacePath
}

function formatRunOutcome(run: RunRecord): string {
  const actualTotal = computeActualTotalTokens(run.totalUsage)
  const cached = (run.totalUsage.cacheReadTokens || 0) + (run.totalUsage.cacheWriteTokens || 0)
  const lines: string[] = [
    `[Orchestrator] ${run.title}`,
    `Run ID: ${run.id}`,
    `Mode: ${run.mode} | Status: ${run.status}${run.finalVerdict ? ` | Verdict: ${run.finalVerdict}` : ''}`,
    `Stages: ${run.stages.length} | Tokens: ${actualTotal}${cached > 0 ? ` (cached: ${cached})` : ''}`,
  ]
  if (run.modifiedFiles.length > 0) {
    lines.push(`Modified files (${run.modifiedFiles.length}): ${run.modifiedFiles.join(', ')}`)
  }
  if (run.error) {
    lines.push(`Error: ${run.error}`)
  }
  if (run.finalSummary) {
    lines.push('', run.finalSummary)
  }
  return lines.join('\n')
}

function parseCommandArgs(rawInput: string): {
  kind: 'help' | 'status' | 'run'
  mode?: OrchestrationMode
  prompt: string
} {
  let rest = rawInput.trim()
  if (!rest || rest === 'help' || rest === '--help' || rest === '-h') {
    return { kind: 'help', prompt: '' }
  }
  if (rest.toLowerCase() === 'status') {
    return { kind: 'status', prompt: '' }
  }

  let mode: OrchestrationMode | undefined
  while (rest.startsWith('--')) {
    const spaceIdx = rest.search(/\s/)
    const flag = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)
    const remaining = spaceIdx === -1 ? '' : rest.slice(spaceIdx).trimStart()
    if (flag === '--2' || flag === '--two' || flag === '--two-layer') {
      mode = 'two-layer'
      rest = remaining
    } else if (flag === '--3' || flag === '--three' || flag === '--three-layer') {
      mode = 'three-layer'
      rest = remaining
    } else {
      break
    }
  }

  if (!rest.trim()) {
    return { kind: 'help', prompt: '' }
  }
  return { kind: 'run', mode, prompt: rest.trim() }
}

/**
 * Register the `/orchestrate` slash command in DSH.
 */
export function registerOrchestrateCommand(
  ctx: DshContext,
  commands: DshCommandsService,
  engine: OrchestratorEngine,
): () => void {
  return commands.register({
    name: 'orchestrate',
    description:
      'Run a 2-layer (Think -> Execute) or 3-layer (Think -> Execute -> Review) orchestrated task using DSH models',
    input: {
      hint: '[--2|--3] <task> | status',
    },
    async handler(invocation) {
      const parsed = parseCommandArgs(invocation.rawInput)

      if (parsed.kind === 'help') {
        const settings = engine.getSettings()
        return {
          kind: 'success',
          text: [
            'Usage: /orchestrate [--2|--3] <task>',
            '       /orchestrate status',
            '',
            `Current default mode: ${settings.defaultMode}`,
            `Planner model: ${formatCommandModelRef(settings.models.planner)}`,
            `Executor model: ${formatCommandModelRef(settings.models.executor)}`,
            `Reviewer model: ${formatCommandModelRef(settings.models.reviewer, settings.models.planner)}`,
          ].join('\n'),
        }
      }

      if (parsed.kind === 'status') {
        const { runs, activeRunIds } = engine.listRuns()
        const recent = runs.slice(0, 5)
        const lines = [
          `Active runs: ${activeRunIds.length} | Total recorded: ${runs.length}`,
          ...recent.map(
            r =>
              `- [${r.status}] (${r.mode}) ${r.title} (${r.id.slice(0, 8)}, ${r.totalTokens} tokens)`,
          ),
        ]
        return { kind: 'success', text: lines.join('\n') }
      }

      const workspacePath = resolveSessionWorkspace(ctx, invocation.agent?.session, engine)
      const run = engine.startRun({
        prompt: parsed.prompt,
        mode: parsed.mode,
        workspacePath,
        options: {
          // Slash commands run non-interactively to completion unless configured otherwise
          requirePlanApproval: false,
          autoIterateOnReject: true,
        },
        source: 'command',
      })

      const onAbort = (): void => {
        engine.abortRun(run.id)
      }
      invocation.signal.addEventListener('abort', onAbort, { once: true })

      try {
        const settled = (await engine.waitForRun(run.id)) ?? run
        if (settled.status === 'failed' || settled.status === 'aborted') {
          return {
            kind: 'error',
            text: formatRunOutcome(settled),
          }
        }
        return {
          kind: 'success',
          text: formatRunOutcome(settled),
        }
      } finally {
        invocation.signal.removeEventListener('abort', onAbort)
      }
    },
  })
}
