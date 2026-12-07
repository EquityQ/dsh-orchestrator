import type { DshContext, DshToolsService } from './dsh-types.js'
import type { OrchestratorEngine } from './engine.js'

interface OrchestrateToolArgs {
  task: string
  mode?: 'two-layer' | 'three-layer'
  workspace_path?: string
  max_review_rounds?: number
}

interface OrchestrateToolResult {
  runId: string
  status: string
  mode: string
  verdict?: string
  modifiedFiles: string[]
  totalTokens: number
  summary: string
}

/**
 * Register the model-callable `orchestrate_task` tool so any DSH agent can
 * delegate tasks to the multi-layer orchestrator.
 */
export function registerOrchestrateTool(
  ctx: DshContext,
  tools: DshToolsService,
  engine: OrchestratorEngine,
): () => void {
  return tools.register({
    name: 'orchestrate_task',
    description:
      'Delegate a task to the DSH Orchestrator pipeline in either two-layer (Think -> Execute) or three-layer (Think -> Execute -> Review) mode using configured DSH models.',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Clear description of the task to plan, execute, and optionally review.',
        },
        mode: {
          type: 'string',
          enum: ['two-layer', 'three-layer'],
          description: 'Orchestration pipeline mode (defaults to plugin settings).',
        },
        workspace_path: {
          type: 'string',
          description: 'Optional workspace directory path for file/command tools.',
        },
        max_review_rounds: {
          type: 'integer',
          minimum: 1,
          maximum: 5,
          description: 'Maximum Execute -> Review iterations in three-layer mode.',
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          status: { type: 'string' },
          mode: { type: 'string' },
          verdict: { type: 'string' },
          modifiedFiles: { type: 'array', items: { type: 'string' } },
          totalTokens: { type: 'integer' },
          summary: { type: 'string' },
        },
        required: ['runId', 'status', 'mode', 'modifiedFiles', 'totalTokens', 'summary'],
      },
      render(_args, value) {
        const res = value as OrchestrateToolResult
        const lines = [
          `Orchestrator Run ${res.runId} (${res.mode}) — ${res.status}${res.verdict ? ` [${res.verdict}]` : ''}`,
          res.modifiedFiles.length > 0 ? `Modified files: ${res.modifiedFiles.join(', ')}` : '',
          `Tokens: ${res.totalTokens}`,
          '',
          res.summary,
        ].filter(Boolean)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(rawArgs, exec) {
      const args = (rawArgs ?? {}) as OrchestrateToolArgs
      const task = typeof args.task === 'string' ? args.task.trim() : ''
      if (!task) {
        throw new Error('orchestrate_task requires a non-empty "task"')
      }

      let workspacePath =
        typeof args.workspace_path === 'string' && args.workspace_path.trim()
          ? args.workspace_path.trim()
          : undefined

      if (!workspacePath && exec?.agent?.session) {
        try {
          workspacePath = ctx.get('workingDirectory')?.get?.(exec.agent.session)
        } catch {
          // Ignore.
        }
        if (!workspacePath) {
          workspacePath = exec.agent.session.header?.cwd
        }
      }
      if (!workspacePath) {
        workspacePath = engine.listWorkspaces().defaultWorkspacePath
      }

      const run = engine.startRun({
        prompt: task,
        mode: args.mode,
        workspacePath,
        options: {
          requirePlanApproval: false,
          autoIterateOnReject: true,
          ...(typeof args.max_review_rounds === 'number'
            ? { maxReviewRounds: args.max_review_rounds }
            : {}),
        },
        source: 'tool',
      })

      const signal = exec?.signal
      const onAbort = (): void => {
        engine.abortRun(run.id)
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const settled = (await engine.waitForRun(run.id)) ?? run
        const summary =
          settled.finalSummary ||
          settled.error ||
          settled.stages.at(-1)?.outputText ||
          `Run settled with status ${settled.status}`
        return {
          runId: settled.id,
          status: settled.status,
          mode: settled.mode,
          ...(settled.finalVerdict ? { verdict: settled.finalVerdict } : {}),
          modifiedFiles: settled.modifiedFiles,
          totalTokens: settled.totalUsage.totalTokens,
          summary,
        } satisfies OrchestrateToolResult
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
  })
}
