import { randomUUID } from 'node:crypto'
import {
  getModelsForMode,
  isFollowPlannerRef,
  ORCHESTRATOR_MODEL_THREE_LAYER,
  ORCHESTRATOR_MODEL_TWO_LAYER,
  ORCHESTRATOR_PROVIDER_ID,
  resolveEffectiveRoleSelection,
} from '../shared/defaults.js'
import {
  resolveEffectiveRolePrompt,
  resolveSessionOverrideUpdate,
  type SessionOverridePatch,
} from '../shared/prompt-templates.js'
import type {
  ChatBridgeModelSummary,
  ChatBridgeStatus,
  OrchestrationMode,
  OrchestratorSettings,
  OrchestratorSseEvent,
  ReviewVerdict,
  SessionOverrideState,
  SessionUsageReport,
  StageRole,
  ThreeLayerReviewPolicy,
  TwoLayerFinalReviewMode,
} from '../shared/types.js'
import type { ModelCatalogService, ResolvedModelRoute } from './catalog.js'
import type {
  DshAdapterRegistrationHandle,
  DshAgentLike,
  DshContext,
  DshLlmAdapter,
  DshLlmCallConfig,
  DshLlmContentBlock,
  DshLlmMessage,
  DshLlmStreamChunk,
  DshLlmStreamOptions,
  DshModelCatalogItem,
  DshModelInfo,
  DshToolPreExecuteExec,
} from './dsh-types.js'
import { captureGitDiffSnapshot, compactMessagesForReview } from './review-context.js'
import type { OrchestratorStore } from './store.js'
import { UsageLedgerStore } from './usage-ledger.js'

export type ChatPhase = 'planning' | 'executing' | 'final_review' | 'reviewing' | 'done'

export interface ChatSessionState {
  sessionId: string
  mode: OrchestrationMode
  phase: ChatPhase
  turn: number
  round: number
  maxReviewRounds: number
  planText?: string
  turnPromptPreview?: string
  lastHumanMessageId?: string
  activeRole?: StageRole
  activeProvider?: string
  activeModel?: string
  handoffCount: number
  modifiedFiles: Set<string>
  replanCount: number
  finalReviewCount: number
  finalReviewReason?: string
  reviewSkipped: boolean
  reviewSkipReason?: string
  reviewNudgeCount: number
  lastReviewDiffSnapshot?: string
  reasoningEffort?: string
  lastVerdict?: ReviewVerdict
  updatedAt: number
}

interface WrappedReplayState {
  __orchOwner: string
  inner?: unknown
}

const MAX_HANDOFFS_PER_TURN = 10
const HANDOFF_SOURCE_KIND = 'orchestrator-handoff'

const PLANNING_READONLY_DENIED_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'terminal_send',
  'schedule_create',
  'schedule_edit',
])

const REVIEWING_ALWAYS_DENIED_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'terminal_send',
  'schedule_create',
  'schedule_edit',
])

const REVIEWING_COMMAND_TOOLS = new Set(['bash', 'pwsh', 'terminal_open'])

const MUTATING_FILE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'write_file',
  'edit_file',
  'delete_file',
  'delete',
])

function extractModifiedPathFromArgs(
  toolName: string,
  rawArgs: unknown,
  seq: number,
): string {
  let obj: Record<string, unknown> | undefined
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = rawArgs as Record<string, unknown>
  } else if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      // Ignore malformed arguments.
    }
  }
  const candidate =
    (typeof obj?.path === 'string' && obj.path.trim()) ||
    (typeof obj?.file_path === 'string' && obj.file_path.trim()) ||
    (typeof obj?.target_file === 'string' && obj.target_file.trim()) ||
    (typeof obj?.filename === 'string' && obj.filename.trim())
  if (candidate) {
    return candidate.replace(/\\/g, '/')
  }
  return `tool:${toolName}:${seq}`
}

function resolveEffectiveTwoLayerReview(
  settings: OrchestratorSettings,
  effort?: string,
): TwoLayerFinalReviewMode {
  const configured = settings.options.twoLayerFinalReview
  if (configured !== 'auto') return configured
  if (effort === 'fast') return 'off'
  if (effort === 'thorough') return 'always'
  return 'auto'
}

function resolveEffectiveThreeLayerPolicy(
  settings: OrchestratorSettings,
  effort?: string,
): ThreeLayerReviewPolicy {
  if (effort === 'thorough') return 'always'
  return settings.options.threeLayerReviewPolicy
}

function resolveAgentWorkspaceCwd(ctx: DshContext, agent?: DshAgentLike): string | undefined {
  if (agent?.session) {
    try {
      const wd = ctx.get('workingDirectory')
      const resolved = wd?.get?.(agent.session)
      if (typeof resolved === 'string' && resolved.trim()) return resolved.trim()
    } catch {
      // Optional service.
    }
    if (typeof agent.session.header?.cwd === 'string' && agent.session.header.cwd.trim()) {
      return agent.session.header.cwd.trim()
    }
  }
  return undefined
}

function boundSummary(text: string): string {
  return text.length <= 120 ? text : `${text.slice(0, 119)}…`
}

function isHumanUserMessage(
  msg: DshLlmMessage,
): msg is Extract<DshLlmMessage, { role: 'user' }> {
  if (msg.role !== 'user') return false
  if (msg.source.kind === HANDOFF_SOURCE_KIND) return false
  return msg.source.kind === 'user'
}

function extractPromptPreview(messages: readonly DshLlmMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!isHumanUserMessage(msg)) continue
    const text = msg.content
      .map(b => b.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text) return boundSummary(text)
  }
  return undefined
}

function isWrappedReplayState(val: unknown): val is WrappedReplayState {
  return (
    val !== null &&
    typeof val === 'object' &&
    typeof (val as WrappedReplayState).__orchOwner === 'string'
  )
}

/**
 * Sanitize and adapt conversation history when routing across different underlying
 * DSH models: unwrap `replayState` belonging to `(targetProvider, targetModel)` and
 * strip foreign `replayState` and `reasoning` blocks from other models.
 */
export function prepareForwardedMessages(
  messages: readonly DshLlmMessage[],
  targetProvider: string,
  targetModel: string,
  phaseProtocolPrompt: string,
  hasExplicitSystemString = false,
): DshLlmMessage[] {
  const expectedOwner = `${targetProvider}\0${targetModel}`
  let lastSystemIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'system') {
      lastSystemIndex = i
      break
    }
  }

  const out: DshLlmMessage[] = messages.map((msg, idx) => {
    if (msg.role === 'system') {
      if (idx !== lastSystemIndex || hasExplicitSystemString || !phaseProtocolPrompt) {
        return msg
      }
      const existing = msg.content.map(b => b.text).join('\n\n').trim()
      const combined = existing ? `${existing}\n\n${phaseProtocolPrompt}` : phaseProtocolPrompt
      return {
        ...msg,
        content: [{ type: 'text', text: combined }],
      }
    }

    if (msg.role !== 'assistant') {
      return msg
    }

    const rawReplay = msg.source.replayState
    if (isWrappedReplayState(rawReplay) && rawReplay.__orchOwner === expectedOwner) {
      return {
        ...msg,
        source: {
          kind: 'model',
          provider: targetProvider,
          model: targetModel,
          ...(rawReplay.inner !== undefined ? { replayState: rawReplay.inner } : {}),
        },
      }
    }

    const nonReasoningBlocks: DshLlmContentBlock[] = msg.content.filter(
      block => block.type !== 'reasoning',
    )
    return {
      ...msg,
      content:
        nonReasoningBlocks.length > 0
          ? nonReasoningBlocks
          : [{ type: 'text', text: '(prior phase step)' }],
      source: {
        kind: 'model',
        provider: targetProvider,
        model: targetModel,
      },
    }
  })

  if (lastSystemIndex === -1 && !hasExplicitSystemString && phaseProtocolPrompt) {
    out.unshift({
      id: randomUUID(),
      role: 'system',
      content: [{ type: 'text', text: phaseProtocolPrompt }],
      source: { kind: 'system-prompt' },
    })
  }

  return out
}

/**
 * Stateless fallback phase inference from conversation history (used when in-memory
 * session state is unavailable, e.g. after HMR or direct `ctx.llm.stream` calls).
 */
export function inferPhaseFromMessages(
  messages: readonly DshLlmMessage[],
  mode: OrchestrationMode,
): {
  phase: ChatPhase
  round: number
  planText?: string
  reviewSkipped?: boolean
  finalReviewed?: boolean
} {
  let startIdx = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isHumanUserMessage(messages[i])) {
      startIdx = i + 1
      break
    }
  }

  let phase: ChatPhase = 'planning'
  let round = 1
  let planText: string | undefined
  let reviewSkipped = false
  let finalReviewed = false
  const toolNamesByCallId = new Map<string, string>()

  for (let i = startIdx; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          toolNamesByCallId.set(block.id, block.name)
          if (block.name === 'orchestrator_exit_plan_mode') {
            try {
              const parsed = JSON.parse(block.arguments) as { plan?: string }
              if (typeof parsed.plan === 'string' && parsed.plan.trim()) {
                planText = parsed.plan
              }
            } catch {
              // Ignore malformed arguments.
            }
          }
        }
      }
      continue
    }

    if (msg.role === 'tool') {
      if (msg.isError) continue
      const toolName = toolNamesByCallId.get(msg.toolCallId)
      if (toolName === 'orchestrator_exit_plan_mode') {
        phase = 'executing'
      } else if (toolName === 'orchestrator_request_replan') {
        phase = 'planning'
      } else if (toolName === 'orchestrator_request_final_review') {
        phase = 'final_review'
        finalReviewed = true
      } else if (toolName === 'orchestrator_complete_without_review') {
        const text = msg.content.map(c => c.text).join('\n')
        if (text.includes('reviewing') || text.includes('Guardrail')) {
          phase = 'reviewing'
        } else {
          phase = 'done'
          reviewSkipped = true
        }
      } else if (toolName === 'orchestrator_submit_review') {
        const text = msg.content.map(c => c.text).join('\n')
        if (text.includes('REQUEST_CHANGES')) {
          round += 1
          phase = 'executing'
        } else if (text.includes('NEEDS_REPLAN')) {
          round += 1
          phase = 'planning'
        } else {
          phase = 'done'
          if (mode === 'two-layer') finalReviewed = true
        }
      }
      continue
    }

    if (msg.role === 'user' && msg.source.kind === HANDOFF_SOURCE_KIND) {
      const text = msg.content.map(c => c.text).join('\n')
      if (text.includes('[Orchestrator Reminder]')) continue
      if (text.includes('Final Spot-Check')) {
        phase = 'final_review'
        finalReviewed = true
      } else if (mode === 'three-layer' && text.includes('orchestrator_submit_review')) {
        phase = 'reviewing'
      }
    }
  }

  return {
    phase,
    round,
    ...(planText ? { planText } : {}),
    ...(reviewSkipped ? { reviewSkipped: true } : {}),
    ...(finalReviewed ? { finalReviewed: true } : {}),
  }
}

export function resolveTargetRole(
  phase: ChatPhase,
  mode: OrchestrationMode,
  opts?: { reviewSkipped?: boolean; finalReviewed?: boolean },
): StageRole {
  if (phase === 'planning' || phase === 'final_review') return 'planner'
  if (phase === 'executing') return 'executor'
  if (phase === 'reviewing') return 'reviewer'
  if (opts?.reviewSkipped) return 'executor'
  if (mode === 'three-layer') return 'reviewer'
  if (opts?.finalReviewed) return 'planner'
  return 'executor'
}

function buildPhaseProtocolPrompt(params: {
  settings: OrchestratorSettings
  mode: OrchestrationMode
  phase: ChatPhase
  round: number
  maxRounds: number
  role: StageRole
  executorLabel: string
  plannerLabel: string
  reviewerLabel: string
  reasoningEffort?: string
  planText?: string
  finalReviewReason?: string
  overrideTemplateId?: string
  sessionExtraInstruction?: string
}): string {
  const { settings, mode, phase, round, maxRounds, role } = params
  const basePrompt = resolveEffectiveRolePrompt(settings, role, params.overrideTemplateId)
  const extraNote = params.sessionExtraInstruction?.trim()
  const templatePrompt = extraNote
    ? `${basePrompt}\n\n## Session Temporary Override Instruction\n${extraNote}`
    : basePrompt

  if (phase === 'planning') {
    const modeNote =
      mode === 'two-layer'
        ? `Mode: 2-Layer (Planner -> Executor [${params.executorLabel}]).`
        : `Mode: 3-Layer (Planner -> Executor [${params.executorLabel}] -> Reviewer [${params.reviewerLabel}]).`
    return [
      '<orchestrator_phase role="planner">',
      templatePrompt,
      '',
      modeNote,
      'You are currently in the READ-ONLY PLANNING PHASE. File mutations and write commands are blocked.',
      '- If the user asked a pure question, explanation, or casual chat that needs no code/file edits or execution, answer directly and concisely right now without calling `orchestrator_exit_plan_mode`.',
      '- If the task requires implementing code, editing files, running mutating commands, or executing a multi-step plan: investigate with read-only tools first if needed, then call `orchestrator_exit_plan_mode({ plan, summary })` to hand execution off to Layer 2.',
      '</orchestrator_phase>',
    ].join('\n')
  }

  if (phase === 'executing') {
    const replanRule = settings.options.allowReplan
      ? '- Only if a core assumption fails or an unmade architectural decision blocks progress, call `orchestrator_request_replan({ reason })` to return to Layer 1.'
      : ''
    const effectiveTwoLayer = resolveEffectiveTwoLayerReview(settings, params.reasoningEffort)
    const effectiveThreeLayer = resolveEffectiveThreeLayerPolicy(settings, params.reasoningEffort)

    let reviewNote = 'Deliver a clear final summary of changes and verified outputs once done.'
    if (mode === 'two-layer') {
      if (effectiveTwoLayer === 'auto') {
        reviewNote = [
          '- Self-check your deliverables against the approved plan before concluding.',
          '  - If the changes are localized and verified clean, deliver the final summary directly.',
          `  - If the task involved multi-file/critical logic, workarounds, or incomplete verification, call \`orchestrator_request_final_review({ reason })\` so Layer 1 Planner (${params.plannerLabel}) performs a read-only final spot-check.`,
        ].join('\n')
      } else if (effectiveTwoLayer === 'always') {
        reviewNote = `When you finish implementing and verifying, Layer 1 Planner (${params.plannerLabel}) will automatically perform a read-only final spot-check.`
      }
    } else {
      const adaptiveHint =
        effectiveThreeLayer === 'adaptive' && round === 1
          ? `\n- Only if this change is genuinely trivial, localized (<3 files), and fully verified (e.g. typo/copy/1-line fix) where independent audit adds no value, call \`orchestrator_complete_without_review({ reason, verification_summary })\` to fast-track delivery.`
          : ''
      reviewNote = `When you finish implementing and verifying, Layer 3 Reviewer (${params.reviewerLabel}) will automatically audit your work (Round ${round}/${maxRounds}).${adaptiveHint}`
    }

    return [
      '<orchestrator_phase role="executor">',
      templatePrompt,
      '',
      `You are currently in the EXECUTION PHASE (Round ${round}/${maxRounds}).`,
      params.planText ? `Approved plan reference:\n${params.planText}` : '',
      '- All workspace tools are unlocked. Follow the approved plan cleanly and run real verification checks.',
      replanRule,
      reviewNote,
      '</orchestrator_phase>',
    ]
      .filter(Boolean)
      .join('\n')
  }

  if (phase === 'final_review') {
    const cmdPolicy = settings.options.reviewerCanRunCommands
      ? 'Read-only inspection tools and verification commands (tests/typecheck/lint) are allowed. File edits are blocked.'
      : 'Only read-only file/git inspection tools are allowed in Final Spot-Check. Do NOT modify files.'
    return [
      '<orchestrator_phase role="planner_final_review">',
      templatePrompt,
      '',
      `You are currently in the READ-ONLY FINAL SPOT-CHECK PHASE (Round ${round}).`,
      cmdPolicy,
      params.finalReviewReason ? `Spot-Check Trigger: ${params.finalReviewReason}` : '',
      params.planText ? `Your approved plan:\n${params.planText}` : '',
      '- Spot-check modified files and verification outputs against your plan.',
      '- Finish this spot-check by calling `orchestrator_submit_review({ verdict, score, summary, findings, revision_instructions })`.',
      '  - `APPROVE`: deliverables satisfy the plan with no critical/major gaps.',
      '  - `REQUEST_CHANGES`: concrete issues for Executor to fix.',
      '  - `NEEDS_REPLAN`: strategy needs revision.',
      '</orchestrator_phase>',
    ]
      .filter(Boolean)
      .join('\n')
  }

  if (phase === 'reviewing') {
    const cmdPolicy = settings.options.reviewerCanRunCommands
      ? 'Read-only inspection tools and verification commands (tests/typecheck/lint) are allowed. File edits are blocked.'
      : 'Only read-only file/git inspection tools are allowed in review. Do NOT modify files.'
    return [
      '<orchestrator_phase role="reviewer">',
      templatePrompt,
      '',
      `You are currently in the INDEPENDENT REVIEW PHASE (Round ${round}/${maxRounds}).`,
      cmdPolicy,
      '- Independently audit completeness, correctness, edge cases, and verification evidence.',
      '- You MUST finish this review by calling `orchestrator_submit_review({ verdict, score, summary, findings, revision_instructions })`.',
      '  - `APPROVE`: work is complete with no critical/major issues.',
      '  - `REQUEST_CHANGES`: concrete defects that Executor should fix.',
      '  - `NEEDS_REPLAN`: fundamental plan/design flaw requiring Planner.',
      '</orchestrator_phase>',
    ].join('\n')
  }

  return [
    '<orchestrator_phase role="finalizer">',
    'Orchestration phases are complete. Present a concise, well-structured final response to the user summarizing verified outcomes, changed files, and any remaining caveats.',
    '</orchestrator_phase>',
  ].join('\n')
}

function firstHeading(plan: string): string | undefined {
  for (const line of plan.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (m) return m[1]
  }
  return undefined
}

function resolveMode(modelId: string): OrchestrationMode {
  return modelId === ORCHESTRATOR_MODEL_TWO_LAYER ? 'two-layer' : 'three-layer'
}

function computeMaxReviewRounds(
  settings: OrchestratorSettings,
  effort: string | undefined,
): number {
  if (effort === 'fast') return 1
  if (effort === 'thorough') return Math.max(settings.options.maxReviewRounds, 3)
  return settings.options.maxReviewRounds
}

/**
 * Registers `Orchestrator` as a native DSH LLM provider (`orchestrator/two-layer`
 * and `orchestrator/three-layer`) and drives Antigravity-style multi-phase
 * execution inside ordinary DSH chat sessions, using independent per-mode models
 * and recording full usage & attribution telemetry.
 */
export class ChatOrchestratorBridge {
  private readonly ctx: DshContext
  private readonly catalog: ModelCatalogService
  private readonly store: OrchestratorStore
  private readonly usageLedger: UsageLedgerStore
  private onEvent?: (event: OrchestratorSseEvent) => void
  private readonly sessionStates = new Map<string, ChatSessionState>()
  private readonly sessionOverrides = new Map<string, SessionOverrideState>()
  private adapterHandle?: DshAdapterRegistrationHandle
  private enabled = false
  private selfRefreshDepth = 0
  private lastPublishedSignature?: string

  constructor(
    ctx: DshContext,
    catalog: ModelCatalogService,
    store: OrchestratorStore,
    usageLedger?: UsageLedgerStore,
    onEvent?: (event: OrchestratorSseEvent) => void,
  ) {
    this.ctx = ctx
    this.catalog = catalog
    this.store = store
    this.usageLedger = usageLedger ?? new UsageLedgerStore(store.dataDir)
    this.onEvent = onEvent
  }

  setEventSink(onEvent: (event: OrchestratorSseEvent) => void): void {
    this.onEvent = onEvent
  }

  isSelfRefreshing(): boolean {
    return this.selfRefreshDepth > 0
  }

  private emitPhase(state: ChatSessionState): void {
    this.onEvent?.({
      type: 'chat.phase.changed',
      sessionId: state.sessionId,
      mode: state.mode,
      phase: state.phase,
      round: state.round,
      maxReviewRounds: state.maxReviewRounds,
      ...(state.activeRole ? { role: state.activeRole } : {}),
      ...(state.activeProvider ? { provider: state.activeProvider } : {}),
      ...(state.activeModel ? { model: state.activeModel } : {}),
    })
  }

  getActiveSessionSnapshot(sessionId: string): SessionUsageReport['activeState'] | undefined {
    const state = this.sessionStates.get(sessionId)
    if (!state) return undefined
    return {
      mode: state.mode,
      phase: state.phase,
      round: state.round,
      maxReviewRounds: state.maxReviewRounds,
      ...(state.activeRole ? { activeRole: state.activeRole } : {}),
      ...(state.activeProvider ? { activeProvider: state.activeProvider } : {}),
      ...(state.activeModel ? { activeModel: state.activeModel } : {}),
    }
  }

  getSessionOverride(sessionId: string): SessionOverrideState | null {
    const clean = sessionId.trim()
    if (!clean) return null
    const existing = this.sessionOverrides.get(clean)
    return existing ? { ...existing } : null
  }

  setSessionOverride(sessionId: string, patch: SessionOverridePatch): SessionOverrideState | null {
    const clean = sessionId.trim()
    const existing = clean ? this.sessionOverrides.get(clean) : undefined
    const next = resolveSessionOverrideUpdate(sessionId, patch, existing)
    if (next === null) {
      this.sessionOverrides.delete(clean)
      this.onEvent?.({ type: 'session.override.updated', sessionId: clean, override: null })
      return null
    }
    this.sessionOverrides.set(clean, next)
    this.onEvent?.({
      type: 'session.override.updated',
      sessionId: clean,
      override: { ...next },
    })
    return { ...next }
  }

  mount(): void {
    const adapter: DshLlmAdapter = {
      providerInfo: provider => ({
        id: provider,
        name: 'Orchestrator',
      }),
      providerRetryPolicy: () => undefined,
      imageRequestPricing: () => undefined,
      imageRequestTarget: (_provider, _model, image) => ({
        width: image.width,
        height: image.height,
        maxBytes: image.bytes,
      }),
      listModels: async () => this.buildCatalogItems(),
      resolveModel: async (provider, model) => this.buildModelInfo(provider, model),
      prepareCall: async (provider, model) => {
        const info = await this.buildModelInfo(provider, model)
        return {
          model: info,
          stream: options => this.streamOrchestrated(options),
        }
      },
      stream: options => this.streamOrchestrated(options),
    }

    if (typeof this.ctx.llm.registerAdapter === 'function') {
      this.ctx.effect(() => {
        let handle: DshAdapterRegistrationHandle
        this.selfRefreshDepth += 1
        try {
          handle = this.ctx.llm.registerAdapter!([ORCHESTRATOR_PROVIDER_ID], adapter)
        } finally {
          this.selfRefreshDepth -= 1
        }
        this.adapterHandle = handle
        this.enabled = true
        this.lastPublishedSignature = JSON.stringify(this.buildCatalogItems())
        return () => {
          this.enabled = false
          this.adapterHandle = undefined
          this.lastPublishedSignature = undefined
          this.selfRefreshDepth += 1
          try {
            handle()
          } finally {
            this.selfRefreshDepth -= 1
          }
        }
      }, 'dsh-orchestrator: chat llm adapter')
    }

    this.ctx.effect(() => {
      const offPreStep = this.ctx.on(
        'agent/pre-step',
        async (rawPayload: unknown, next: unknown) => {
          const payload = rawPayload as {
            agent?: DshAgentLike
            messages?: DshLlmMessage[]
            step?: number
            turn?: number
            modelSelection?: DshLlmCallConfig
          }
          const runNext = next as () => Promise<{
            kind: string
            messages?: DshLlmMessage[]
          }>

          if (
            payload.modelSelection?.provider === ORCHESTRATOR_PROVIDER_ID &&
            payload.agent?.session?.id
          ) {
            const mode = resolveMode(payload.modelSelection.model)
            const settings = this.store.getSettings()
            const msgs = payload.messages ?? []
            let latestHuman: DshLlmMessage | undefined
            for (let i = msgs.length - 1; i >= 0; i -= 1) {
              if (isHumanUserMessage(msgs[i])) {
                latestHuman = msgs[i]
                break
              }
            }
            const existing = this.sessionStates.get(payload.agent.session.id)
            const turn = payload.turn ?? existing?.turn ?? 1
            const preview = extractPromptPreview(msgs)
            const isNewHumanTurn =
              latestHuman?.id !== undefined && latestHuman.id !== existing?.lastHumanMessageId

            if (
              !existing ||
              existing.mode !== mode ||
              existing.turn !== turn ||
              isNewHumanTurn ||
              (payload.step === 1 && (existing.phase === 'done' || !existing.lastHumanMessageId))
            ) {
              const created: ChatSessionState = {
                sessionId: payload.agent.session.id,
                mode,
                phase: 'planning',
                turn,
                round: 1,
                maxReviewRounds:
                  mode === 'two-layer'
                    ? 1
                    : computeMaxReviewRounds(settings, payload.modelSelection.reasoningEffort),
                ...(latestHuman?.id ? { lastHumanMessageId: latestHuman.id } : {}),
                ...(payload.modelSelection.reasoningEffort
                  ? { reasoningEffort: payload.modelSelection.reasoningEffort }
                  : {}),
                ...(preview
                  ? { turnPromptPreview: preview }
                  : existing?.turn === turn && existing?.turnPromptPreview
                    ? { turnPromptPreview: existing.turnPromptPreview }
                    : {}),
                handoffCount: 0,
                modifiedFiles: new Set<string>(),
                replanCount: 0,
                finalReviewCount: 0,
                reviewSkipped: false,
                reviewNudgeCount: 0,
                updatedAt: Date.now(),
              }
              this.sessionStates.set(payload.agent.session.id, created)
              this.emitPhase(created)
            } else {
              if (preview && !existing.turnPromptPreview) {
                existing.turnPromptPreview = preview
              }
              if (payload.modelSelection.reasoningEffort) {
                existing.reasoningEffort = payload.modelSelection.reasoningEffort
              }
            }
          }
          return runNext()
        },
        { prepend: true },
      )

      const offPreExecute = this.ctx.on(
        'tools/pre-execute',
        async (rawExec: unknown, next: unknown) => {
          const exec = rawExec as DshToolPreExecuteExec
          const runNext = next as () => Promise<unknown>
          const sel = exec.agent?.model?.current()
          if (!sel || sel.provider !== ORCHESTRATOR_PROVIDER_ID) {
            return runNext()
          }
          const sessionId = exec.agent?.session?.id
          const state = sessionId ? this.sessionStates.get(sessionId) : undefined
          if (!state) return runNext()

          if (state.phase === 'planning' && PLANNING_READONLY_DENIED_TOOLS.has(exec.name)) {
            return {
              kind: 'deny',
              reason: `Tool "${exec.name}" is blocked during Orchestrator Planning phase (read-only). Finish analyzing and call "orchestrator_exit_plan_mode" to hand off execution.`,
            }
          }

          if (state.phase === 'executing' && MUTATING_FILE_TOOLS.has(exec.name)) {
            const touched = extractModifiedPathFromArgs(
              exec.name,
              exec.arguments,
              state.modifiedFiles.size + 1,
            )
            state.modifiedFiles.add(touched)
          }

          if (state.phase === 'reviewing' || state.phase === 'final_review') {
            const settings = this.store.getSettings()
            if (
              REVIEWING_ALWAYS_DENIED_TOOLS.has(exec.name) ||
              (!settings.options.reviewerCanRunCommands && REVIEWING_COMMAND_TOOLS.has(exec.name))
            ) {
              return {
                kind: 'deny',
                reason: `Tool "${exec.name}" is not permitted during Orchestrator ${state.phase === 'final_review' ? 'Final Spot-Check' : 'Independent Review'} phase. Inspect files read-only and call "orchestrator_submit_review".`,
              }
            }
          }

          return runNext()
        },
        { prepend: true },
      )

      const offTurnStopping = this.ctx.on('agent/turn-stopping', async (rawPayload: unknown) => {
        const payload = rawPayload as {
          agent?: DshAgentLike
          turn?: number
          signal?: AbortSignal
        }
        const agent = payload.agent
        if (!agent || payload.signal?.aborted) return
        const sel = agent.model?.current()
        if (!sel || sel.provider !== ORCHESTRATOR_PROVIDER_ID) return
        const mode = resolveMode(sel.model)
        const state = this.sessionStates.get(agent.session.id)
        if (!state) return

        const settleDone = () => {
          if (state.phase !== 'done') {
            state.phase = 'done'
            state.updatedAt = Date.now()
            this.emitPhase(state)
          }
        }

        if (state.phase === 'planning') {
          // Pure Q&A answered directly without calling exit_plan_mode: settle to done cleanly.
          settleDone()
          return
        }

        if (state.phase === 'done') {
          return
        }

        const settings = this.store.getSettings()
        const modeModels = getModelsForMode(settings, mode)

        if (state.phase === 'executing') {
          if (mode === 'two-layer') {
            const effectiveTwoLayer = resolveEffectiveTwoLayerReview(
              settings,
              state.reasoningEffort ?? sel.reasoningEffort,
            )
            if (
              effectiveTwoLayer === 'always' &&
              state.finalReviewCount < 1 &&
              state.handoffCount < MAX_HANDOFFS_PER_TURN
            ) {
              const diffSnapshot =
                settings.options.reviewContextMode === 'diff-first'
                  ? await captureGitDiffSnapshot(resolveAgentWorkspaceCwd(this.ctx, agent), {
                      signal: payload.signal,
                      modifiedFiles: [...state.modifiedFiles],
                    })
                  : undefined
              if (payload.signal?.aborted) return

              state.phase = 'final_review'
              state.finalReviewCount += 1
              state.finalReviewReason = 'always-enabled'
              state.handoffCount += 1
              state.reviewNudgeCount = 0
              state.lastReviewDiffSnapshot = diffSnapshot
              state.updatedAt = Date.now()
              this.emitPhase(state)

              const plannerLabel = this.catalog.formatSelectionLabel(modeModels.planner)
              const summary = boundSummary(
                `执行完成 → 规划终审 (第 ${state.round} 轮 · ${plannerLabel})`,
              )

              agent.inject?.({
                id: randomUUID(),
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: [
                      `[Orchestrator Handoff] 2-Layer Executor has finished Round ${state.round}.`,
                      `Now Layer 1 Planner (${plannerLabel}) takes over in Final Spot-Check mode.`,
                      diffSnapshot ? `\nLive Git Diff Snapshot:\n${diffSnapshot}\n` : '',
                      'Spot-check the modified files and verification evidence against the approved plan, then call `orchestrator_submit_review` with your verdict (`APPROVE`, `REQUEST_CHANGES`, or `NEEDS_REPLAN`).',
                    ]
                      .filter(Boolean)
                      .join('\n'),
                  },
                ],
                source: {
                  kind: HANDOFF_SOURCE_KIND,
                  form: 'notice',
                  summary,
                },
              })
              return
            }

            settleDone()
            return
          }

          // Three-layer executing -> automatic handoff to Layer 3 Reviewer
          if (state.round > state.maxReviewRounds || state.handoffCount >= MAX_HANDOFFS_PER_TURN) {
            settleDone()
            return
          }

          const diffSnapshot =
            settings.options.reviewContextMode === 'diff-first'
              ? await captureGitDiffSnapshot(resolveAgentWorkspaceCwd(this.ctx, agent), {
                  signal: payload.signal,
                  modifiedFiles: [...state.modifiedFiles],
                })
              : undefined
          if (payload.signal?.aborted) return

          state.phase = 'reviewing'
          state.handoffCount += 1
          state.reviewNudgeCount = 0
          state.lastReviewDiffSnapshot = diffSnapshot
          state.updatedAt = Date.now()
          this.emitPhase(state)

          const reviewerLabel = this.catalog.formatSelectionLabel(
            modeModels.reviewer,
            modeModels.planner,
          )
          const summary = boundSummary(
            `执行完成 → 独立审查 (第 ${state.round}/${state.maxReviewRounds} 轮 · ${reviewerLabel})`,
          )

          agent.inject?.({
            id: randomUUID(),
            role: 'user',
            content: [
              {
                type: 'text',
                text: [
                  `[Orchestrator Handoff] Layer 2 Executor has finished Round ${state.round}/${state.maxReviewRounds}.`,
                  `Now Layer 3 Reviewer (${reviewerLabel}) takes over in independent audit mode.`,
                  diffSnapshot ? `\nLive Git Diff Snapshot:\n${diffSnapshot}\n` : '',
                  'Inspect the actual modified files and verification evidence, then call `orchestrator_submit_review` with your verdict (`APPROVE`, `REQUEST_CHANGES`, or `NEEDS_REPLAN`).',
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            ],
            source: {
              kind: HANDOFF_SOURCE_KIND,
              form: 'notice',
              summary,
            },
          })
          return
        }

        // state.phase === 'reviewing' || state.phase === 'final_review'
        if (state.reviewNudgeCount < 1 && state.handoffCount < MAX_HANDOFFS_PER_TURN) {
          state.reviewNudgeCount += 1
          state.handoffCount += 1
          state.updatedAt = Date.now()
          agent.inject?.({
            id: randomUUID(),
            role: 'user',
            content: [
              {
                type: 'text',
                text: '[Orchestrator Reminder] Please finalize this review by calling `orchestrator_submit_review` with your structured verdict (`APPROVE`, `REQUEST_CHANGES`, or `NEEDS_REPLAN`).',
              },
            ],
            source: {
              kind: HANDOFF_SOURCE_KIND,
              form: 'notice',
              summary: boundSummary('请调用 orchestrator_submit_review 提交最终审查结论'),
            },
          })
          return
        }

        settleDone()
      })

      const offSessionDisposed = this.ctx.on('session/disposed', (rawSession: unknown) => {
        const session = rawSession as { id?: string } | undefined
        if (session?.id) {
          this.sessionStates.delete(session.id)
          if (this.sessionOverrides.delete(session.id)) {
            this.onEvent?.({
              type: 'session.override.updated',
              sessionId: session.id,
              override: null,
            })
          }
        }
      })

      return () => {
        offPreStep()
        offPreExecute()
        offTurnStopping()
        offSessionDisposed()
        this.sessionStates.clear()
        this.sessionOverrides.clear()
      }
    }, 'dsh-orchestrator: chat phase hooks')

    this.ctx.inject(['tools'], childCtx => {
      const tools = childCtx.tools ?? childCtx.get('tools')
      if (!tools) return

      const isOrchestratorInPhase = (
        context: { agent?: DshAgentLike; modelSelection?: DshLlmCallConfig },
        targetPhase: ChatPhase,
        requireThreeLayer = false,
      ): boolean => {
        const sel = context.modelSelection ?? context.agent?.model?.current()
        if (!sel || sel.provider !== ORCHESTRATOR_PROVIDER_ID) return false
        const mode = resolveMode(sel.model)
        if (requireThreeLayer && mode !== 'three-layer') return false
        const sessionId = context.agent?.session?.id
        const phase = sessionId ? this.sessionStates.get(sessionId)?.phase ?? 'planning' : 'planning'
        return phase === targetPhase
      }

      childCtx.effect(
        () =>
          tools.register(
            {
              name: 'orchestrator_exit_plan_mode',
              description:
                'Complete Orchestrator Planning phase (Layer 1) and hand off execution to Layer 2 Executor model.',
              parameters: {
                type: 'object',
                properties: {
                  plan: {
                    type: 'string',
                    description: 'Concise Markdown plan with ordered steps and verification criteria.',
                  },
                  summary: {
                    type: 'string',
                    description: 'One-sentence summary of the plan.',
                  },
                },
                required: ['plan'],
                additionalProperties: false,
              },
              output: {
                schema: {
                  type: 'object',
                  properties: {
                    phase: { type: 'string' },
                    executorModel: { type: 'string' },
                    approved: { type: 'boolean' },
                  },
                  required: ['phase', 'executorModel', 'approved'],
                },
                render(_args, value) {
                  const res = value as { executorModel: string }
                  return [
                    {
                      type: 'text',
                      text: `Plan approved — handed off to Layer 2 Executor (${res.executorModel}). Carry out the plan now.`,
                    },
                  ]
                },
              },
              presentCall(args) {
                const a = args as { plan?: string; summary?: string }
                return {
                  card: 'generic',
                  title:
                    (a.plan ? firstHeading(a.plan) : undefined) ?? a.summary ?? 'Orchestrator Plan',
                  kind: 'other',
                  content: [{ type: 'text', text: a.plan ?? '' }],
                }
              },
              presentResult(_args, result) {
                const r = result as { content?: Array<{ type: 'text'; text: string }> }
                return {
                  card: 'generic',
                  title: 'Plan -> Execute',
                  content: r.content ?? [],
                }
              },
              execute: async (rawArgs, exec) => {
                const args = (rawArgs ?? {}) as { plan?: string; summary?: string }
                const plan = typeof args.plan === 'string' ? args.plan.trim() : ''
                if (!plan) {
                  throw new Error('orchestrator_exit_plan_mode requires a non-empty "plan"')
                }

                const settings = this.store.getSettings()
                const agent = exec?.agent
                if (settings.options.requirePlanApproval && agent) {
                  const uq = this.ctx.get('userQuestions')
                  if (uq) {
                    const answer = await uq.ask({
                      questions: [
                        {
                          id: 'orchestrator-plan-review',
                          header: 'Orchestrator Plan',
                          question: 'Approve this plan and hand off to Executor?',
                          detail: plan,
                          options: [
                            {
                              label: 'Approve & Execute',
                              description: 'Switch to Layer 2 Executor and carry out the plan.',
                            },
                            {
                              label: 'Keep Planning',
                              description: 'Stay in Layer 1 Planner with your feedback.',
                            },
                          ],
                          intent: {
                            kind: 'plan-review',
                            approve: 'Approve & Execute',
                            ...(exec?.callId ? { callId: exec.callId } : {}),
                          },
                        },
                      ],
                      agent,
                      signal: exec?.signal,
                    })
                    const item = answer.answers.find(a => a.id === 'orchestrator-plan-review')
                    if (
                      item?.selected.length !== 1 ||
                      item.selected[0] !== 'Approve & Execute' ||
                      item.custom !== undefined
                    ) {
                      const feedback = item?.custom?.trim()
                      throw new Error(
                        feedback
                          ? `User chose to keep planning with feedback: ${feedback}`
                          : 'User chose to keep planning; revise the plan and submit again.',
                      )
                    }
                  }
                }

                const sel = agent?.model?.current()
                const mode = sel ? resolveMode(sel.model) : settings.defaultMode
                const modeModels = getModelsForMode(settings, mode)

                const sessionId = agent?.session?.id
                if (sessionId) {
                  const state = this.sessionStates.get(sessionId)
                  if (state) {
                    state.phase = 'executing'
                    state.planText = plan
                    state.handoffCount += 1
                    state.updatedAt = Date.now()
                    this.emitPhase(state)
                  }
                }

                return {
                  phase: 'executing',
                  executorModel: this.catalog.formatSelectionLabel(modeModels.executor),
                  approved: true,
                }
              },
            },
            { when: ctx => isOrchestratorInPhase(ctx, 'planning') },
          ),
        'dsh-orchestrator: tool orchestrator_exit_plan_mode',
      )

      childCtx.effect(
        () =>
          tools.register(
            {
              name: 'orchestrator_request_replan',
              description:
                'Return from Execution phase (Layer 2) back to Planning phase (Layer 1) when blocked by a broken assumption or missing architectural decision.',
              parameters: {
                type: 'object',
                properties: {
                  reason: {
                    type: 'string',
                    description: 'Concise reason why re-planning is required.',
                  },
                },
                required: ['reason'],
                additionalProperties: false,
              },
              output: {
                schema: {
                  type: 'object',
                  properties: {
                    phase: { type: 'string' },
                    plannerModel: { type: 'string' },
                    reason: { type: 'string' },
                  },
                  required: ['phase', 'plannerModel', 'reason'],
                },
                render(_args, value) {
                  const res = value as { plannerModel: string; reason: string }
                  return [
                    {
                      type: 'text',
                      text: `Returning to Layer 1 Planner (${res.plannerModel}): ${res.reason}`,
                    },
                  ]
                },
              },
              execute: async (rawArgs, exec) => {
                const args = (rawArgs ?? {}) as { reason?: string }
                const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
                if (!reason) throw new Error('orchestrator_request_replan requires "reason"')

                const settings = this.store.getSettings()
                const sel = exec?.agent?.model?.current()
                const mode = sel ? resolveMode(sel.model) : settings.defaultMode
                const modeModels = getModelsForMode(settings, mode)

                const sessionId = exec?.agent?.session?.id
                if (sessionId) {
                  const state = this.sessionStates.get(sessionId)
                  if (state) {
                    state.phase = 'planning'
                    state.replanCount += 1
                    state.handoffCount += 1
                    state.updatedAt = Date.now()
                    this.emitPhase(state)
                  }
                }
                return {
                  phase: 'planning',
                  plannerModel: this.catalog.formatSelectionLabel(modeModels.planner),
                  reason,
                }
              },
            },
            {
              when: ctx =>
                this.store.getSettings().options.allowReplan &&
                isOrchestratorInPhase(ctx, 'executing'),
            },
          ),
        'dsh-orchestrator: tool orchestrator_request_replan',
      )

      childCtx.effect(
        () =>
          tools.register(
            {
              name: 'orchestrator_request_final_review',
              description:
                'In 2-layer mode, hand off completed deliverables to Layer 1 Planner for a read-only final spot-check before concluding.',
              parameters: {
                type: 'object',
                properties: {
                  reason: {
                    type: 'string',
                    description: 'Concise reason why final spot-check is requested.',
                  },
                  verification_summary: {
                    type: 'string',
                    description: 'Brief summary of verification checks already run.',
                  },
                },
                required: ['reason'],
                additionalProperties: false,
              },
              output: {
                schema: {
                  type: 'object',
                  properties: {
                    phase: { type: 'string' },
                    plannerModel: { type: 'string' },
                    reason: { type: 'string' },
                    diffSnapshot: { type: 'string' },
                  },
                  required: ['phase', 'plannerModel', 'reason'],
                },
                render(_args, value) {
                  const res = value as {
                    plannerModel: string
                    reason: string
                    diffSnapshot?: string
                  }
                  return [
                    {
                      type: 'text',
                      text: [
                        `Handed off to Layer 1 Planner (${res.plannerModel}) for Final Spot-Check: ${res.reason}`,
                        res.diffSnapshot ? `\n${res.diffSnapshot}` : '',
                        '\nSpot-check deliverables against your plan and finish with `orchestrator_submit_review`.',
                      ]
                        .filter(Boolean)
                        .join('\n'),
                    },
                  ]
                },
              },
              presentCall(args) {
                const a = args as { reason?: string }
                return {
                  card: 'generic',
                  title: 'Request Planner Final Spot-Check',
                  kind: 'other',
                  content: [{ type: 'text', text: a.reason ?? '' }],
                }
              },
              execute: async (rawArgs, exec) => {
                const args = (rawArgs ?? {}) as { reason?: string }
                const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
                if (!reason) {
                  throw new Error('orchestrator_request_final_review requires a non-empty "reason"')
                }

                const settings = this.store.getSettings()
                const agent = exec?.agent
                const sel = agent?.model?.current()
                const mode = sel ? resolveMode(sel.model) : settings.defaultMode
                const modeModels = getModelsForMode(settings, mode)
                const sessionId = agent?.session?.id
                const state = sessionId ? this.sessionStates.get(sessionId) : undefined

                const diffSnapshot =
                  settings.options.reviewContextMode === 'diff-first'
                    ? await captureGitDiffSnapshot(resolveAgentWorkspaceCwd(this.ctx, agent), {
                        signal: exec?.signal,
                        modifiedFiles: state ? [...state.modifiedFiles] : undefined,
                      })
                    : undefined

                if (state) {
                  state.phase = 'final_review'
                  state.finalReviewCount += 1
                  state.finalReviewReason = reason
                  state.handoffCount += 1
                  state.reviewNudgeCount = 0
                  state.lastReviewDiffSnapshot = diffSnapshot
                  state.updatedAt = Date.now()
                  this.emitPhase(state)
                }

                return {
                  phase: 'final_review',
                  plannerModel: this.catalog.formatSelectionLabel(modeModels.planner),
                  reason,
                  ...(diffSnapshot ? { diffSnapshot } : {}),
                }
              },
            },
            {
              when: ctx => {
                if (!isOrchestratorInPhase(ctx, 'executing')) return false
                const sel = ctx.modelSelection ?? ctx.agent?.model?.current()
                if (!sel || resolveMode(sel.model) !== 'two-layer') return false
                const settings = this.store.getSettings()
                const sid = ctx.agent?.session?.id
                const st = sid ? this.sessionStates.get(sid) : undefined
                const effective = resolveEffectiveTwoLayerReview(
                  settings,
                  st?.reasoningEffort ?? sel.reasoningEffort,
                )
                if (effective === 'off') return false
                if (st && (st.finalReviewCount >= 1 || st.handoffCount >= MAX_HANDOFFS_PER_TURN)) {
                  return false
                }
                return true
              },
            },
          ),
        'dsh-orchestrator: tool orchestrator_request_final_review',
      )

      childCtx.effect(
        () =>
          tools.register(
            {
              name: 'orchestrator_complete_without_review',
              description:
                'In 3-layer adaptive mode, fast-track completion without invoking Layer 3 Reviewer for genuinely trivial, localized (<3 files), fully verified edits.',
              parameters: {
                type: 'object',
                properties: {
                  reason: {
                    type: 'string',
                    description: 'Concise rationale why independent review is unnecessary.',
                  },
                  verification_summary: {
                    type: 'string',
                    description: 'Concrete check output confirming the edit.',
                  },
                },
                required: ['reason'],
                additionalProperties: false,
              },
              output: {
                schema: {
                  type: 'object',
                  properties: {
                    phase: { type: 'string' },
                    fastTracked: { type: 'boolean' },
                    reviewerModel: { type: 'string' },
                    reason: { type: 'string' },
                    diffSnapshot: { type: 'string' },
                  },
                  required: ['phase', 'fastTracked', 'reason'],
                },
                render(_args, value) {
                  const res = value as {
                    fastTracked: boolean
                    reviewerModel?: string
                    reason: string
                    diffSnapshot?: string
                  }
                  if (res.fastTracked) {
                    return [
                      {
                        type: 'text',
                        text: `Fast-track approved (${res.reason}). Deliver the concise final summary to the user now without switching to Reviewer.`,
                      },
                    ]
                  }
                  return [
                    {
                      type: 'text',
                      text: [
                        `Guardrail activated (${res.reason}) — handing off to Layer 3 Reviewer (${res.reviewerModel ?? 'Reviewer'}) for mandatory independent audit.`,
                        res.diffSnapshot ? `\n${res.diffSnapshot}` : '',
                        '\nInspect the changes and call `orchestrator_submit_review`.',
                      ]
                        .filter(Boolean)
                        .join('\n'),
                    },
                  ]
                },
              },
              presentCall(args) {
                const a = args as { reason?: string }
                return {
                  card: 'generic',
                  title: 'Fast-Track Completion Request',
                  kind: 'other',
                  content: [{ type: 'text', text: a.reason ?? '' }],
                }
              },
              execute: async (rawArgs, exec) => {
                const args = (rawArgs ?? {}) as { reason?: string }
                const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
                if (!reason) {
                  throw new Error(
                    'orchestrator_complete_without_review requires a non-empty "reason"',
                  )
                }

                const settings = this.store.getSettings()
                const agent = exec?.agent
                const sel = agent?.model?.current()
                const mode = sel ? resolveMode(sel.model) : 'three-layer'
                const modeModels = getModelsForMode(settings, mode)
                const sessionId = agent?.session?.id
                const state = sessionId ? this.sessionStates.get(sessionId) : undefined

                const guardrailBlocked = Boolean(
                  state &&
                    (state.modifiedFiles.size >= 3 || state.replanCount > 0 || state.round > 1),
                )

                if (guardrailBlocked) {
                  const diffSnapshot =
                    settings.options.reviewContextMode === 'diff-first'
                      ? await captureGitDiffSnapshot(resolveAgentWorkspaceCwd(this.ctx, agent), {
                          signal: exec?.signal,
                          modifiedFiles: state ? [...state.modifiedFiles] : undefined,
                        })
                      : undefined

                  if (state) {
                    state.phase = 'reviewing'
                    state.handoffCount += 1
                    state.reviewNudgeCount = 0
                    state.lastReviewDiffSnapshot = diffSnapshot
                    state.updatedAt = Date.now()
                    this.emitPhase(state)
                  }

                  const reviewerLabel = this.catalog.formatSelectionLabel(
                    modeModels.reviewer,
                    modeModels.planner,
                  )
                  return {
                    phase: 'reviewing',
                    fastTracked: false,
                    reviewerModel: reviewerLabel,
                    reason:
                      state && state.modifiedFiles.size >= 3
                        ? `Guardrail: ${state.modifiedFiles.size} files modified (>=3)`
                        : 'Guardrail: prior replan or iteration requires Layer 3 audit',
                    ...(diffSnapshot ? { diffSnapshot } : {}),
                  }
                }

                if (state) {
                  state.phase = 'done'
                  state.reviewSkipped = true
                  state.reviewSkipReason = reason
                  state.handoffCount += 1
                  state.updatedAt = Date.now()
                  this.emitPhase(state)
                }

                return {
                  phase: 'done',
                  fastTracked: true,
                  reason,
                }
              },
            },
            {
              when: ctx => {
                if (!isOrchestratorInPhase(ctx, 'executing', true)) return false
                const sid = ctx.agent?.session?.id
                const st = sid ? this.sessionStates.get(sid) : undefined
                if (st && (st.round > 1 || st.handoffCount >= MAX_HANDOFFS_PER_TURN)) {
                  return false
                }
                const sel = ctx.modelSelection ?? ctx.agent?.model?.current()
                const settings = this.store.getSettings()
                return (
                  resolveEffectiveThreeLayerPolicy(
                    settings,
                    st?.reasoningEffort ?? sel?.reasoningEffort,
                  ) === 'adaptive'
                )
              },
            },
          ),
        'dsh-orchestrator: tool orchestrator_complete_without_review',
      )

      childCtx.effect(
        () =>
          tools.register(
            {
              name: 'orchestrator_submit_review',
              description:
                'Submit Layer 3 Reviewer audit verdict (`APPROVE`, `REQUEST_CHANGES`, or `NEEDS_REPLAN`) with score and findings.',
              parameters: {
                type: 'object',
                properties: {
                  verdict: {
                    type: 'string',
                    enum: ['APPROVE', 'REQUEST_CHANGES', 'NEEDS_REPLAN'],
                    description: 'Final verdict for this review round.',
                  },
                  score: {
                    type: 'integer',
                    minimum: 0,
                    maximum: 100,
                    description: 'Quality score out of 100.',
                  },
                  summary: {
                    type: 'string',
                    description: 'Concise review summary.',
                  },
                  findings: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        severity: {
                          type: 'string',
                          enum: ['critical', 'major', 'minor', 'suggestion'],
                        },
                        title: { type: 'string' },
                        detail: { type: 'string' },
                        file: { type: 'string' },
                      },
                      required: ['severity', 'title', 'detail'],
                    },
                  },
                  revision_instructions: {
                    type: 'string',
                    description: 'Concrete instructions when requesting changes or replan.',
                  },
                },
                required: ['verdict', 'summary'],
                additionalProperties: false,
              },
              output: {
                schema: {
                  type: 'object',
                  properties: {
                    verdict: { type: 'string' },
                    nextPhase: { type: 'string' },
                    round: { type: 'integer' },
                    maxReviewRounds: { type: 'integer' },
                    summary: { type: 'string' },
                  },
                  required: ['verdict', 'nextPhase', 'round', 'maxReviewRounds', 'summary'],
                },
                render(_args, value) {
                  const res = value as {
                    verdict: string
                    nextPhase: string
                    round: number
                    maxReviewRounds: number
                    summary: string
                  }
                  if (res.nextPhase === 'executing') {
                    return [
                      {
                        type: 'text',
                        text: `Review verdict: ${res.verdict} (Round ${res.round}/${res.maxReviewRounds}). Handed back to Executor to address findings: ${res.summary}`,
                      },
                    ]
                  }
                  if (res.nextPhase === 'planning') {
                    return [
                      {
                        type: 'text',
                        text: `Review verdict: ${res.verdict} (Round ${res.round}/${res.maxReviewRounds}). Handed back to Planner to revise strategy: ${res.summary}`,
                      },
                    ]
                  }
                  return [
                    {
                      type: 'text',
                      text: `Review settled with verdict ${res.verdict}: ${res.summary}. Provide the concise final summary to the user now.`,
                    },
                  ]
                },
              },
              presentCall(args) {
                const a = args as { verdict?: string; score?: number; summary?: string }
                return {
                  card: 'generic',
                  title: `Review: ${a.verdict ?? 'Verdict'}${a.score !== undefined ? ` (${a.score}/100)` : ''}`,
                  kind: 'other',
                  content: [{ type: 'text', text: a.summary ?? '' }],
                }
              },
              execute: async (rawArgs, exec) => {
                const args = (rawArgs ?? {}) as {
                  verdict?: ReviewVerdict
                  score?: number
                  summary?: string
                }
                const verdict: ReviewVerdict =
                  args.verdict === 'APPROVE' ||
                  args.verdict === 'REQUEST_CHANGES' ||
                  args.verdict === 'NEEDS_REPLAN'
                    ? args.verdict
                    : 'REQUEST_CHANGES'
                const score =
                  typeof args.score === 'number' && Number.isFinite(args.score)
                    ? Math.max(0, Math.min(100, Math.round(args.score)))
                    : undefined
                const summary =
                  typeof args.summary === 'string' && args.summary.trim()
                    ? args.summary.trim()
                    : verdict

                const settings = this.store.getSettings()
                const sessionId = exec?.agent?.session?.id
                const state = sessionId ? this.sessionStates.get(sessionId) : undefined

                const reviewedRound = state?.round ?? 1
                const isFinalSpotCheck = state?.phase === 'final_review'
                let nextPhase: ChatPhase = 'done'
                let round = reviewedRound
                const maxReviewRounds = state?.maxReviewRounds ?? settings.options.maxReviewRounds
                const roundLimit = isFinalSpotCheck ? 2 : maxReviewRounds

                if (
                  verdict !== 'APPROVE' &&
                  round < roundLimit &&
                  (state?.handoffCount ?? 0) < MAX_HANDOFFS_PER_TURN
                ) {
                  if (verdict === 'NEEDS_REPLAN' && settings.options.allowReplan) {
                    nextPhase = 'planning'
                    round += 1
                  } else {
                    nextPhase = 'executing'
                    round += 1
                  }
                }

                if (state) {
                  state.phase = nextPhase
                  state.round = round
                  state.lastVerdict = verdict
                  state.handoffCount += 1
                  state.reviewNudgeCount = 0
                  state.updatedAt = Date.now()
                  this.emitPhase(state)
                }

                if (sessionId) {
                  const updatedEntry = this.usageLedger.attachReviewOutcome(
                    sessionId,
                    state?.turn ?? 1,
                    reviewedRound,
                    verdict,
                    score,
                  )
                  if (updatedEntry) {
                    this.onEvent?.({ type: 'usage.recorded', entry: updatedEntry })
                  }
                }

                return {
                  verdict,
                  nextPhase,
                  round,
                  maxReviewRounds,
                  summary,
                }
              },
            },
            {
              when: ctx =>
                isOrchestratorInPhase(ctx, 'reviewing', true) ||
                isOrchestratorInPhase(ctx, 'final_review', false),
            },
          ),
        'dsh-orchestrator: tool orchestrator_submit_review',
      )
    })
  }

  refresh(force = false): void {
    if (!this.adapterHandle?.replace) return
    const nextSignature = JSON.stringify(this.buildCatalogItems())
    if (!force && nextSignature === this.lastPublishedSignature) {
      return
    }
    this.lastPublishedSignature = nextSignature
    this.selfRefreshDepth += 1
    try {
      this.adapterHandle.replace([ORCHESTRATOR_PROVIDER_ID])
    } catch {
      // Adapter not active or disposed.
    } finally {
      this.selfRefreshDepth -= 1
    }
  }

  getStatus(): ChatBridgeStatus {
    return {
      enabled: this.enabled,
      providerId: ORCHESTRATOR_PROVIDER_ID,
      models: this.buildModelSummaries(),
      activeSessions: [...this.sessionStates.values()].map(s => ({
        sessionId: s.sessionId,
        mode: s.mode,
        phase: s.phase,
        round: s.round,
        maxReviewRounds: s.maxReviewRounds,
      })),
    }
  }

  private buildModelSummaries(): ChatBridgeModelSummary[] {
    const settings = this.store.getSettings()
    const twoModels = getModelsForMode(settings, 'two-layer')
    const threeModels = getModelsForMode(settings, 'three-layer')

    return [
      {
        id: ORCHESTRATOR_MODEL_TWO_LAYER,
        name: 'Orchestrator · 思考 + 执行',
        plannerLabel: this.catalog.formatSelectionLabel(twoModels.planner),
        executorLabel: this.catalog.formatSelectionLabel(twoModels.executor),
      },
      {
        id: ORCHESTRATOR_MODEL_THREE_LAYER,
        name: 'Orchestrator · 思考 + 执行 + 审查',
        plannerLabel: this.catalog.formatSelectionLabel(threeModels.planner),
        executorLabel: this.catalog.formatSelectionLabel(threeModels.executor),
        reviewerLabel: this.catalog.formatSelectionLabel(
          threeModels.reviewer,
          threeModels.planner,
        ),
      },
    ]
  }

  private buildCatalogItems(): DshModelCatalogItem[] {
    const summaries = this.buildModelSummaries()
    return summaries.map(item => ({
      provider: ORCHESTRATOR_PROVIDER_ID,
      id: item.id,
      name: item.name,
      description:
        item.id === ORCHESTRATOR_MODEL_TWO_LAYER
          ? `思考: ${item.plannerLabel} → 执行: ${item.executorLabel}`
          : `思考: ${item.plannerLabel} → 执行: ${item.executorLabel} → 审查: ${item.reviewerLabel}`,
      inputModalities: ['text', 'image'],
      badge:
        item.id === ORCHESTRATOR_MODEL_TWO_LAYER
          ? { text: { zh: '2层', en: '2L' }, tone: 'info' }
          : { text: { zh: '3层', en: '3L' }, tone: 'success' },
    }))
  }

  private async buildModelInfo(provider: string, model: string): Promise<DshModelInfo> {
    const summaries = this.buildModelSummaries()
    const matched = summaries.find(s => s.id === model)
    const settings = this.store.getSettings()
    const mode = resolveMode(model)
    const modeModels = getModelsForMode(settings, mode)
    const roles: StageRole[] =
      mode === 'two-layer' ? ['planner', 'executor'] : ['planner', 'executor', 'reviewer']

    const routes = await Promise.allSettled(
      roles.map(r =>
        this.catalog.resolveRoleRoute(
          resolveEffectiveRoleSelection(modeModels, r),
          undefined,
          modeModels.planner,
        ),
      ),
    )
    const windows = routes
      .filter((r): r is PromiseFulfilledResult<ResolvedModelRoute> => r.status === 'fulfilled')
      .map(r => r.value.modelInfo?.context?.contextWindow)
      .filter((w): w is number => typeof w === 'number' && w > 0)

    const contextWindow = windows.length > 0 ? Math.min(...windows) : 128_000

    return {
      provider,
      id: model,
      name: matched?.name ?? `Orchestrator (${model})`,
      description:
        matched?.id === ORCHESTRATOR_MODEL_TWO_LAYER
          ? `思考: ${matched.plannerLabel} → 执行: ${matched.executorLabel}`
          : matched
            ? `思考: ${matched.plannerLabel} → 执行: ${matched.executorLabel} → 审查: ${matched.reviewerLabel}`
            : 'Orchestrator multi-layer agent router',
      context: { contextWindow },
      inputModalities: ['text', 'image'],
      reasoning: {
        efforts: [
          {
            id: 'standard',
            name: '标准编排',
            description: '使用当前 Orchestrator 配置的轮次与模型策略',
          },
          {
            id: 'fast',
            name: '轻量快速',
            description: '最多 1 轮审查，更快交付',
          },
          {
            id: 'thorough',
            name: '深度严谨',
            description: '提升至高思考深度与至少 3 轮审查闭环',
          },
        ],
        defaultEffort: 'standard',
      },
    }
  }

  private async *streamOrchestrated(
    options: DshLlmStreamOptions,
  ): AsyncIterable<DshLlmStreamChunk> {
    const startedAt = Date.now()
    const settings = this.store.getSettings()
    const mode = resolveMode(options.model)
    const modeModels = getModelsForMode(settings, mode)

    const sessionState = options.sessionId
      ? this.sessionStates.get(options.sessionId)
      : undefined
    const fallback = sessionState ? undefined : inferPhaseFromMessages(options.messages, mode)

    const phase = sessionState?.phase ?? fallback?.phase ?? 'planning'
    const round = sessionState?.round ?? fallback?.round ?? 1
    const maxRounds =
      sessionState?.maxReviewRounds ??
      (mode === 'two-layer' ? 1 : computeMaxReviewRounds(settings, options.reasoningEffort))
    const planText = sessionState?.planText ?? fallback?.planText
    const reviewSkipped = sessionState?.reviewSkipped ?? fallback?.reviewSkipped ?? false
    const finalReviewed = sessionState
      ? sessionState.finalReviewCount > 0
      : fallback?.finalReviewed ?? false
    const role = resolveTargetRole(phase, mode, { reviewSkipped, finalReviewed })

    const effectiveSelection = resolveEffectiveRoleSelection(modeModels, role)
    const route = await this.catalog.resolveRoleRoute(
      effectiveSelection,
      options.signal,
      modeModels.planner,
    )
    if (route.provider === ORCHESTRATOR_PROVIDER_ID) {
      throw new Error('Orchestrator cannot recursively invoke itself.')
    }

    let targetEffort = route.reasoningEffort
    if (
      options.reasoningEffort === 'thorough' &&
      (isFollowPlannerRef(effectiveSelection) ||
        effectiveSelection.followDefault ||
        !effectiveSelection.reasoningEffort) &&
      route.modelInfo?.reasoning?.efforts?.length
    ) {
      const efforts = route.modelInfo.reasoning.efforts
      targetEffort = efforts[efforts.length - 1].id
    }

    if (sessionState) {
      sessionState.activeRole = role
      sessionState.activeProvider = route.provider
      sessionState.activeModel = route.model
      sessionState.updatedAt = Date.now()
      this.emitPhase(sessionState)
    }

    const sessionOverride = options.sessionId
      ? this.sessionOverrides.get(options.sessionId)
      : undefined
    const phaseProtocolPrompt = buildPhaseProtocolPrompt({
      settings,
      mode,
      phase,
      round,
      maxRounds,
      role,
      plannerLabel: this.catalog.formatSelectionLabel(modeModels.planner),
      executorLabel: this.catalog.formatSelectionLabel(modeModels.executor),
      reviewerLabel: this.catalog.formatSelectionLabel(modeModels.reviewer, modeModels.planner),
      reasoningEffort: options.reasoningEffort,
      planText,
      finalReviewReason: sessionState?.finalReviewReason,
      ...(sessionOverride?.promptTemplateId
        ? { overrideTemplateId: sessionOverride.promptTemplateId }
        : {}),
      ...(sessionOverride?.extraInstruction
        ? { sessionExtraInstruction: sessionOverride.extraInstruction }
        : {}),
    })

    const hasExplicitSystem = typeof options.system === 'string' && options.system.trim().length > 0
    const forwardedSystem = hasExplicitSystem
      ? `${options.system}\n\n${phaseProtocolPrompt}`
      : options.system

    const sourceMessages =
      (phase === 'reviewing' || phase === 'final_review') &&
      settings.options.reviewContextMode === 'diff-first'
        ? compactMessagesForReview(options.messages, {
            planText,
            modifiedFiles: sessionState ? [...sessionState.modifiedFiles] : undefined,
            reviewReason: sessionState?.finalReviewReason,
            diffSnapshot: sessionState?.lastReviewDiffSnapshot,
            handoffSourceKind: HANDOFF_SOURCE_KIND,
          })
        : options.messages

    const forwardedMessages = prepareForwardedMessages(
      sourceMessages,
      route.provider,
      route.model,
      phaseProtocolPrompt,
      hasExplicitSystem,
    )

    const targetConfig: DshLlmCallConfig = {
      provider: route.provider,
      model: route.model,
      ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    }

    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let totalTokens = 0
    let streamStatus: 'completed' | 'failed' | 'aborted' = 'completed'

    try {
      let underlyingStream: AsyncIterable<DshLlmStreamChunk>
      if (typeof this.ctx.llm.prepareCall === 'function') {
        const prepared = await this.ctx.llm.prepareCall(targetConfig, options.signal)
        options.signal?.throwIfAborted()
        underlyingStream = prepared.stream({
          ...prepared.config,
          messages: forwardedMessages,
          ...(options.tools !== undefined ? { tools: options.tools } : {}),
          ...(forwardedSystem !== undefined ? { system: forwardedSystem } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
          ...(options.toolHistory !== undefined ? { toolHistory: options.toolHistory } : {}),
        })
      } else {
        underlyingStream = this.ctx.llm.stream({
          ...targetConfig,
          messages: forwardedMessages,
          ...(options.tools !== undefined ? { tools: options.tools } : {}),
          ...(forwardedSystem !== undefined ? { system: forwardedSystem } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
          ...(options.toolHistory !== undefined ? { toolHistory: options.toolHistory } : {}),
        })
      }

      const ownerKey = `${route.provider}\0${route.model}`
      for await (const chunk of underlyingStream) {
        if (chunk.type === 'usage') {
          inputTokens += chunk.usage.inputTokens ?? 0
          outputTokens += chunk.usage.outputTokens ?? 0
          cacheReadTokens += chunk.usage.cacheReadTokens ?? 0
          cacheWriteTokens += chunk.usage.cacheWriteTokens ?? 0
          const deltaTotal =
            chunk.usage.totalTokens ??
            (chunk.usage.inputTokens ?? 0) + (chunk.usage.outputTokens ?? 0)
          totalTokens += deltaTotal
        } else if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'aborted') streamStatus = 'aborted'
          else if (chunk.reason.kind === 'error') streamStatus = 'failed'
        }

        if (chunk.type === 'finish' && chunk.replayState !== undefined) {
          yield {
            ...chunk,
            replayState: {
              __orchOwner: ownerKey,
              inner: chunk.replayState,
            } satisfies WrappedReplayState,
          }
        } else {
          yield chunk
        }
      }
    } catch (err) {
      if (options.signal?.aborted) streamStatus = 'aborted'
      else streamStatus = 'failed'
      throw err
    } finally {
      if (options.signal?.aborted && streamStatus === 'completed') {
        streamStatus = 'aborted'
      }
      const preview =
        sessionState?.turnPromptPreview ?? extractPromptPreview(options.messages)
      const recorded = this.usageLedger.record({
        timestamp: Date.now(),
        source: 'chat',
        mode,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        turn: sessionState?.turn ?? 1,
        ...(preview ? { turnPromptPreview: preview } : {}),
        round,
        role,
        phase,
        provider: route.provider,
        model: route.model,
        ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens: totalTokens || inputTokens + outputTokens,
        durationMs: Math.max(0, Date.now() - startedAt),
        status: streamStatus,
      })
      this.onEvent?.({ type: 'usage.recorded', entry: recorded })
    }
  }
}

export function installChatOrchestratorBridge(
  ctx: DshContext,
  catalog: ModelCatalogService,
  store: OrchestratorStore,
  usageLedger?: UsageLedgerStore,
  onEvent?: (event: OrchestratorSseEvent) => void,
): ChatOrchestratorBridge {
  const bridge = new ChatOrchestratorBridge(ctx, catalog, store, usageLedger, onEvent)
  bridge.mount()
  return bridge
}
