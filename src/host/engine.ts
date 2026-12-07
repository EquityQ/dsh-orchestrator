import { randomUUID } from 'node:crypto'
import {
  addUsage,
  createEmptyUsage,
  getModelsForMode,
  isActiveRunStatus,
  normalizeModelRef,
  normalizeOptions,
  resolveEffectiveRoleSelection,
  summarizeRun,
} from '../shared/defaults.js'
import {
  resolveSessionOverrideUpdate,
  type SessionOverridePatch,
} from '../shared/prompt-templates.js'
import type {
  BootstrapSnapshot,
  GateResolutionPayload,
  ModelSelectionRef,
  OrchestratorSseEvent,
  OrchestratorSettings,
  ParsedReview,
  RunRecord,
  RunSummary,
  SessionOverrideState,
  SessionUsageReport,
  StageRecord,
  StageRole,
  StartRunInput,
  UsageAnalyticsReport,
  UsageQueryFilter,
  WorkspaceOption,
} from '../shared/types.js'
import type { ModelCatalogService } from './catalog.js'
import type { ChatOrchestratorBridge } from './chat-bridge.js'
import type { DshContext } from './dsh-types.js'
import { isAbortError, runAgenticStage } from './llm-runner.js'
import {
  buildStagePrompts,
  extractFinalReviewSignal,
  extractReplanSignal,
  extractSkipReviewSignal,
  parsePlanOutput,
  parseReviewOutput,
} from './prompts.js'
import {
  buildExecutorVerificationDigest,
  captureGitDiffSnapshot,
} from './review-context.js'
import type { OrchestratorStore } from './store.js'
import { UsageLedgerStore } from './usage-ledger.js'
import { type ToolAccessTier, WorkspaceToolKit } from './workspace-tools.js'

interface GateWaiter {
  resolve: (decision: GateResolutionPayload) => void
  reject: (err: Error) => void
}

interface ActiveRunController {
  runId: string
  abortController: AbortController
  gateWaiter?: GateWaiter
  completionPromise: Promise<RunRecord>
}

function deriveRunTitle(prompt: string, explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim().slice(0, 80)
  }
  const singleLine = prompt.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= 56) return singleLine || 'Untitled Run'
  return `${singleLine.slice(0, 53)}...`
}

function makeAbortError(message = 'Run aborted by user'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function cleanFinalSummary(text: string): string {
  return text
    .replace(/^\s*\[(?:REQUEST_FINAL_REVIEW|SKIP_REVIEW):[^\]]*\]\s*$/gim, '')
    .trim()
}

/**
 * Coordinates Two-Layer (Think -> Execute) and Three-Layer (Think -> Execute -> Review)
 * orchestration pipelines over DSH's native `ctx.llm` runtime.
 */
export class OrchestratorEngine {
  private readonly ctx: DshContext
  private readonly catalog: ModelCatalogService
  private readonly store: OrchestratorStore
  private readonly usageLedger: UsageLedgerStore
  private readonly activeRuns = new Map<string, ActiveRunController>()
  private readonly listeners = new Set<(event: OrchestratorSseEvent) => void>()
  private readonly fallbackSessionOverrides = new Map<string, SessionOverrideState>()
  private chatBridge?: ChatOrchestratorBridge
  private disposed = false

  constructor(
    ctx: DshContext,
    catalog: ModelCatalogService,
    store: OrchestratorStore,
    chatBridge?: ChatOrchestratorBridge,
    usageLedger?: UsageLedgerStore,
  ) {
    this.ctx = ctx
    this.catalog = catalog
    this.store = store
    this.chatBridge = chatBridge
    this.usageLedger = usageLedger ?? new UsageLedgerStore(store.dataDir)
  }

  setChatBridge(bridge: ChatOrchestratorBridge): void {
    this.chatBridge = bridge
  }

  queryUsage(filter: UsageQueryFilter = {}): UsageAnalyticsReport {
    return this.usageLedger.queryAnalytics(filter, Date.now(), this.store.getSettings().pricing)
  }

  getSessionOverride(sessionId: string): SessionOverrideState | null {
    if (this.chatBridge) {
      return this.chatBridge.getSessionOverride(sessionId)
    }
    const clean = sessionId.trim()
    if (!clean) return null
    const existing = this.fallbackSessionOverrides.get(clean)
    return existing ? { ...existing } : null
  }

  setSessionOverride(sessionId: string, patch: SessionOverridePatch): SessionOverrideState | null {
    if (this.chatBridge) {
      return this.chatBridge.setSessionOverride(sessionId, patch)
    }
    const clean = sessionId.trim()
    const existing = clean ? this.fallbackSessionOverrides.get(clean) : undefined
    const next = resolveSessionOverrideUpdate(sessionId, patch, existing)
    if (next === null) {
      this.fallbackSessionOverrides.delete(clean)
      this.emit({ type: 'session.override.updated', sessionId: clean, override: null })
      return null
    }
    this.fallbackSessionOverrides.set(clean, next)
    this.emit({
      type: 'session.override.updated',
      sessionId: clean,
      override: { ...next },
    })
    return { ...next }
  }

  getSessionUsage(sessionId: string): SessionUsageReport {
    const settings = this.store.getSettings()
    return this.usageLedger.getSessionReport(
      sessionId,
      this.chatBridge?.getActiveSessionSnapshot(sessionId),
      settings.pricing,
      this.getSessionOverride(sessionId) ?? undefined,
    )
  }

  clearUsage(): void {
    this.usageLedger.clear()
  }

  subscribe(listener: (event: OrchestratorSseEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  emit(event: OrchestratorSseEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (err) {
        this.ctx.logger?.warn('dsh-orchestrator: SSE listener threw', err)
      }
    }
  }

  listWorkspaces(): { workspaces: WorkspaceOption[]; defaultWorkspacePath?: string } {
    const out: WorkspaceOption[] = []
    const seen = new Set<string>()
    try {
      const registry = this.ctx.get('workspaceRegistry')
      if (registry && typeof registry.list === 'function') {
        for (const ws of registry.list()) {
          if (ws && typeof ws.path === 'string' && ws.path.trim() && !seen.has(ws.path)) {
            seen.add(ws.path)
            out.push({
              id: ws.id,
              title: ws.title || ws.path,
              path: ws.path,
            })
          }
        }
      }
    } catch {
      // Optional service.
    }

    let defaultWorkspacePath: string | undefined
    try {
      const wd = this.ctx.get('workingDirectory')
      if (wd && typeof wd.defaultDirectory === 'string' && wd.defaultDirectory.trim()) {
        defaultWorkspacePath = wd.defaultDirectory.trim()
        if (!seen.has(defaultWorkspacePath)) {
          seen.add(defaultWorkspacePath)
          out.unshift({
            title: defaultWorkspacePath.split(/[\\/]/).filter(Boolean).pop() || defaultWorkspacePath,
            path: defaultWorkspacePath,
          })
        }
      }
    } catch {
      // Optional service.
    }

    if (!defaultWorkspacePath && out.length > 0) {
      defaultWorkspacePath = out[0].path
    }

    return {
      workspaces: out,
      ...(defaultWorkspacePath ? { defaultWorkspacePath } : {}),
    }
  }

  async getBootstrap(forceRefreshCatalog = false): Promise<BootstrapSnapshot> {
    const [catalogSnap] = await Promise.all([this.catalog.getCatalog(forceRefreshCatalog)])
    const ws = this.listWorkspaces()
    return {
      settings: this.store.getSettings(),
      catalog: catalogSnap,
      runs: this.store.listRunSummaries(),
      activeRunIds: [...this.activeRuns.keys()],
      workspaces: ws.workspaces,
      ...(ws.defaultWorkspacePath ? { defaultWorkspacePath: ws.defaultWorkspacePath } : {}),
      ...(this.chatBridge ? { chatBridge: this.chatBridge.getStatus() } : {}),
    }
  }

  getSettings(): OrchestratorSettings {
    return this.store.getSettings()
  }

  updateSettings(next: unknown): OrchestratorSettings {
    const saved = this.store.saveSettings(next)
    this.chatBridge?.refresh(true)
    this.emit({ type: 'settings.updated', settings: saved })
    return saved
  }

  listRuns(): { runs: RunSummary[]; activeRunIds: string[] } {
    return {
      runs: this.store.listRunSummaries(),
      activeRunIds: [...this.activeRuns.keys()],
    }
  }

  getRun(id: string): RunRecord | undefined {
    return this.store.getRun(id)
  }

  deleteRun(id: string): boolean {
    if (this.activeRuns.has(id)) {
      throw new Error('Cannot delete an active run; abort it first.')
    }
    const deleted = this.store.deleteRun(id)
    if (deleted) {
      this.emit({ type: 'run.deleted', runId: id })
    }
    return deleted
  }

  /**
   * Launch a new orchestration run asynchronously and return the initial RunRecord immediately.
   */
  startRun(input: StartRunInput): RunRecord {
    if (this.disposed) {
      throw new Error('Orchestrator engine is disposed')
    }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (!prompt) {
      throw new Error('Task prompt must not be empty')
    }

    const settings = this.store.getSettings()
    const mode = input.mode ?? settings.defaultMode
    const modeModels = getModelsForMode(settings, mode)
    const options = normalizeOptions({
      ...settings.options,
      ...(input.options ?? {}),
    })
    const models: Record<StageRole, ModelSelectionRef> = {
      planner: input.models?.planner ? normalizeModelRef(input.models.planner) : modeModels.planner,
      executor: input.models?.executor
        ? normalizeModelRef(input.models.executor)
        : modeModels.executor,
      reviewer: input.models?.reviewer
        ? normalizeModelRef(input.models.reviewer, { allowFollowPlanner: true })
        : modeModels.reviewer,
    }
    const workspacePath =
      typeof input.workspacePath === 'string' && input.workspacePath.trim()
        ? input.workspacePath.trim()
        : undefined

    const now = Date.now()
    const run: RunRecord = {
      id: randomUUID(),
      title: deriveRunTitle(prompt, input.title),
      prompt,
      mode,
      ...(workspacePath ? { workspacePath } : {}),
      status: 'running',
      currentRound: 1,
      maxReviewRounds: mode === 'three-layer' ? options.maxReviewRounds : 1,
      models,
      options,
      promptTemplateId: input.promptTemplateId ?? settings.promptTemplateId,
      stages: [],
      modifiedFiles: [],
      totalUsage: createEmptyUsage(),
      createdAt: now,
      updatedAt: now,
      source: input.source ?? 'ui',
    }

    this.store.saveRun(run)
    this.emit({ type: 'run.created', run: structuredClone(run) })

    const abortController = new AbortController()
    const controller: ActiveRunController = {
      runId: run.id,
      abortController,
      completionPromise: Promise.resolve(run),
    }

    controller.completionPromise = this.executeRun(run, controller, settings)
    this.activeRuns.set(run.id, controller)
    return structuredClone(run)
  }

  async waitForRun(runId: string): Promise<RunRecord | undefined> {
    const active = this.activeRuns.get(runId)
    if (active) {
      return active.completionPromise
    }
    return this.store.getRun(runId)
  }

  rerun(runId: string, overrides?: Partial<StartRunInput>): RunRecord {
    const existing = this.store.getRun(runId)
    if (!existing) {
      throw new Error(`Run "${runId}" not found`)
    }
    return this.startRun({
      prompt: overrides?.prompt ?? existing.prompt,
      title: overrides?.title ?? existing.title,
      mode: overrides?.mode ?? existing.mode,
      workspacePath: overrides?.workspacePath ?? existing.workspacePath,
      models: overrides?.models ?? existing.models,
      options: overrides?.options ?? existing.options,
      promptTemplateId: overrides?.promptTemplateId ?? existing.promptTemplateId,
      source: overrides?.source ?? 'ui',
    })
  }

  abortRun(runId: string): RunRecord | undefined {
    const active = this.activeRuns.get(runId)
    if (active) {
      active.abortController.abort(makeAbortError('Run aborted by user'))
      if (active.gateWaiter) {
        const waiter = active.gateWaiter
        active.gateWaiter = undefined
        waiter.resolve({ action: 'abort' })
      }
      return this.store.getRun(runId)
    }

    const existing = this.store.getRun(runId)
    if (!existing || !isActiveRunStatus(existing.status)) return existing
    existing.status = 'aborted'
    existing.pendingGate = undefined
    existing.updatedAt = Date.now()
    existing.finishedAt = existing.updatedAt
    this.store.saveRun(existing)
    this.emit({ type: 'run.updated', run: structuredClone(existing) })
    return existing
  }

  resolveGate(runId: string, payload: GateResolutionPayload): RunRecord {
    const active = this.activeRuns.get(runId)
    if (!active || !active.gateWaiter) {
      throw new Error(`Run "${runId}" is not currently awaiting a human decision`)
    }
    const waiter = active.gateWaiter
    active.gateWaiter = undefined
    waiter.resolve(payload)
    return this.store.getRun(runId)!
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const activeList = [...this.activeRuns.values()]
    for (const active of activeList) {
      active.abortController.abort(makeAbortError('Orchestrator shutting down'))
      if (active.gateWaiter) {
        const waiter = active.gateWaiter
        active.gateWaiter = undefined
        waiter.reject(makeAbortError('Orchestrator shutting down'))
      }
    }
    await Promise.allSettled(activeList.map(a => a.completionPromise))
    this.listeners.clear()
  }

  private waitForGate(
    run: RunRecord,
    controller: ActiveRunController,
    kind: 'plan_approval' | 'review_decision',
    stageId: string,
    message: string,
  ): Promise<GateResolutionPayload> {
    const gate = { kind, stageId, round: run.currentRound, message }
    run.status = kind === 'plan_approval' ? 'awaiting_plan_approval' : 'awaiting_review_decision'
    run.pendingGate = gate
    run.updatedAt = Date.now()
    this.store.saveRun(run)
    this.emit({ type: 'gate.waiting', runId: run.id, gate })
    this.emit({ type: 'run.updated', run: structuredClone(run) })

    return new Promise<GateResolutionPayload>((resolve, reject) => {
      if (controller.abortController.signal.aborted) {
        resolve({ action: 'abort' })
        return
      }
      controller.gateWaiter = { resolve, reject }
    })
  }

  private async executeRun(
    run: RunRecord,
    controller: ActiveRunController,
    settingsSnapshot: OrchestratorSettings,
  ): Promise<RunRecord> {
    const { abortController } = controller
    const signal = abortController.signal
    const toolKit = new WorkspaceToolKit(run.workspacePath, run.options.commandTimeoutMs)
    const hasTools = Boolean(run.options.workspaceToolsEnabled && run.workspacePath)

    const persistRun = (): void => {
      run.modifiedFiles = toolKit.getModifiedFiles()
      run.updatedAt = Date.now()
      this.store.saveRun(run)
    }

    const runStage = async (params: {
      role: StageRole
      stageKind?: 'plan' | 'execute' | 'review' | 'final_review'
      round: number
      planText?: string
      executorText?: string
      diffSnapshot?: string
      verificationDigest?: string
      finalReviewReason?: string
      previousReview?: ParsedReview
      previousReviewText?: string
      userFeedback?: string
      replanReason?: string
    }): Promise<StageRecord> => {
      signal.throwIfAborted()
      const effectiveSelection = resolveEffectiveRoleSelection(run.models, params.role)
      const route = await this.catalog.resolveRoleRoute(
        effectiveSelection,
        signal,
        run.models.planner,
      )
      signal.throwIfAborted()

      const stage: StageRecord = {
        id: randomUUID(),
        round: params.round,
        role: params.role,
        ...(params.stageKind ? { stageKind: params.stageKind } : {}),
        status: 'running',
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
        startedAt: Date.now(),
        reasoningText: '',
        outputText: '',
        toolCalls: [],
        usage: createEmptyUsage(),
        stepsCount: 0,
      }
      run.stages.push(stage)
      persistRun()
      this.emit({ type: 'stage.started', runId: run.id, stage: structuredClone(stage) })

      let toolTier: ToolAccessTier = 'none'
      if (hasTools) {
        if (params.stageKind === 'final_review') {
          toolTier = run.options.reviewerCanRunCommands ? 'verify' : 'readonly'
        } else if (params.role === 'planner') {
          toolTier = 'readonly'
        } else if (params.role === 'executor') {
          toolTier = 'full'
        } else {
          toolTier = run.options.reviewerCanRunCommands ? 'verify' : 'readonly'
        }
      }

      const { systemPrompt, userMessage } = buildStagePrompts({
        role: params.role,
        stageKind: params.stageKind,
        mode: run.mode,
        round: params.round,
        maxRounds: run.maxReviewRounds,
        userPrompt: run.prompt,
        workspacePath: run.workspacePath,
        hasTools,
        reviewerCanRunCommands: run.options.reviewerCanRunCommands,
        twoLayerFinalReview: run.options.twoLayerFinalReview,
        threeLayerReviewPolicy: run.options.threeLayerReviewPolicy,
        reviewContextMode: run.options.reviewContextMode,
        diffSnapshot: params.diffSnapshot,
        verificationDigest: params.verificationDigest,
        finalReviewReason: params.finalReviewReason,
        planText: params.planText,
        executorText: params.executorText,
        modifiedFiles: toolKit.getModifiedFiles(),
        previousReview: params.previousReview,
        previousReviewText: params.previousReviewText,
        userFeedback: params.userFeedback,
        replanReason: params.replanReason,
        promptTemplateId: run.promptTemplateId ?? settingsSnapshot.promptTemplateId,
        rolePrompts: settingsSnapshot.rolePrompts,
        promptOverride: settingsSnapshot.promptOverrides[params.role],
      })

      try {
        const res = await runAgenticStage({
          ctx: this.ctx,
          runId: run.id,
          stageId: stage.id,
          route,
          systemPrompt,
          userPrompt: userMessage,
          toolKit,
          toolTier,
          maxSteps: run.options.maxStepsPerStage,
          signal,
          onDelta: (channel, delta) => {
            if (channel === 'reasoning') stage.reasoningText += delta
            else stage.outputText += delta
            this.emit({
              type: 'stage.delta',
              runId: run.id,
              stageId: stage.id,
              channel,
              delta,
            })
          },
          onToolStart: toolCall => {
            stage.toolCalls.push(toolCall)
            this.emit({
              type: 'stage.tool.started',
              runId: run.id,
              stageId: stage.id,
              toolCall,
            })
          },
          onToolFinish: toolCall => {
            const existing = stage.toolCalls.find(tc => tc.id === toolCall.id)
            if (existing) Object.assign(existing, toolCall)
            else stage.toolCalls.push(toolCall)
            run.modifiedFiles = toolKit.getModifiedFiles()
            this.emit({
              type: 'stage.tool.finished',
              runId: run.id,
              stageId: stage.id,
              toolCall,
            })
          },
          onUsage: usage => {
            stage.usage = usage
          },
        })

        stage.status = 'completed'
        stage.finishedAt = Date.now()
        stage.durationMs = Math.max(0, stage.finishedAt - stage.startedAt)
        stage.reasoningText = res.reasoningText
        stage.outputText = res.outputText
        stage.toolCalls = res.toolCalls
        stage.usage = res.usage
        stage.stepsCount = res.stepsCount

        if (params.role === 'reviewer' || params.stageKind === 'final_review') {
          stage.parsedReview = parseReviewOutput(res.outputText)
        } else if (params.role === 'planner') {
          stage.parsedPlan = parsePlanOutput(res.outputText)
        }

        const ledgerPhase = params.stageKind === 'final_review' ? 'final_review' : stage.role
        run.totalUsage = addUsage(run.totalUsage, stage.usage)
        persistRun()
        const usageEntry = this.usageLedger.record({
          timestamp: stage.finishedAt,
          source:
            run.source === 'command' ? 'command' : run.source === 'tool' ? 'tool' : 'workbench',
          mode: run.mode,
          runId: run.id,
          turn: 1,
          turnPromptPreview: run.title,
          round: stage.round,
          role: stage.role,
          phase: ledgerPhase,
          provider: stage.provider,
          model: stage.model,
          ...(stage.reasoningEffort ? { reasoningEffort: stage.reasoningEffort } : {}),
          inputTokens: stage.usage.inputTokens,
          outputTokens: stage.usage.outputTokens,
          cacheReadTokens: stage.usage.cacheReadTokens,
          cacheWriteTokens: stage.usage.cacheWriteTokens,
          totalTokens: stage.usage.totalTokens,
          durationMs: stage.durationMs,
          status: 'completed',
          ...(stage.parsedReview?.verdict ? { verdict: stage.parsedReview.verdict } : {}),
          ...(stage.parsedReview?.score !== undefined ? { score: stage.parsedReview.score } : {}),
        })
        this.emit({ type: 'usage.recorded', entry: usageEntry })
        this.emit({ type: 'stage.completed', runId: run.id, stage: structuredClone(stage) })
        this.emit({ type: 'run.updated', run: structuredClone(run) })
        return stage
      } catch (err) {
        stage.finishedAt = Date.now()
        stage.durationMs = Math.max(0, stage.finishedAt - stage.startedAt)
        if (isAbortError(err) || signal.aborted) {
          stage.status = 'aborted'
          stage.error = 'Aborted'
        } else {
          stage.status = 'failed'
          stage.error = err instanceof Error ? err.message : String(err)
        }
        run.totalUsage = addUsage(run.totalUsage, stage.usage)
        persistRun()
        const errUsageEntry = this.usageLedger.record({
          timestamp: stage.finishedAt,
          source:
            run.source === 'command' ? 'command' : run.source === 'tool' ? 'tool' : 'workbench',
          mode: run.mode,
          runId: run.id,
          turn: 1,
          turnPromptPreview: run.title,
          round: stage.round,
          role: stage.role,
          phase: params.stageKind === 'final_review' ? 'final_review' : stage.role,
          provider: stage.provider,
          model: stage.model,
          ...(stage.reasoningEffort ? { reasoningEffort: stage.reasoningEffort } : {}),
          inputTokens: stage.usage.inputTokens,
          outputTokens: stage.usage.outputTokens,
          cacheReadTokens: stage.usage.cacheReadTokens,
          cacheWriteTokens: stage.usage.cacheWriteTokens,
          totalTokens: stage.usage.totalTokens,
          durationMs: stage.durationMs,
          status: stage.status === 'aborted' ? 'aborted' : 'failed',
        })
        this.emit({ type: 'usage.recorded', entry: errUsageEntry })
        this.emit({ type: 'stage.completed', runId: run.id, stage: structuredClone(stage) })
        throw err
      }
    }

    const planWithOptionalGate = async (params: {
      round: number
      previousReview?: ParsedReview
      previousReviewText?: string
      replanReason?: string
      userFeedback?: string
    }): Promise<StageRecord | null> => {
      let feedback = params.userFeedback
      while (true) {
        const planStage = await runStage({
          role: 'planner',
          round: params.round,
          previousReview: params.previousReview,
          previousReviewText: params.previousReviewText,
          replanReason: params.replanReason,
          userFeedback: feedback,
        })

        if (!run.options.requirePlanApproval) {
          return planStage
        }

        const decision = await this.waitForGate(
          run,
          controller,
          'plan_approval',
          planStage.id,
          'Review the generated plan and approve execution or request a revision.',
        )
        run.pendingGate = undefined

        if (decision.action === 'abort') {
          return null
        }
        if (decision.action === 'revise') {
          run.status = 'running'
          run.updatedAt = Date.now()
          this.store.saveRun(run)
          this.emit({ type: 'run.updated', run: structuredClone(run) })
          feedback = decision.feedback?.trim() || 'Refine the plan with clearer steps and constraints.'
          continue
        }

        // 'approve' or 'accept'
        run.status = 'running'
        run.updatedAt = Date.now()
        this.store.saveRun(run)
        this.emit({ type: 'run.updated', run: structuredClone(run) })
        return planStage
      }
    }

    try {
      // Layer 1: Initial Planning
      let planStage = await planWithOptionalGate({ round: 1 })
      if (!planStage) {
        run.status = 'aborted'
        run.finishedAt = Date.now()
        persistRun()
        this.emit({ type: 'run.updated', run: structuredClone(run) })
        return structuredClone(run)
      }

      let lastExecutorStage: StageRecord | undefined
      let lastReviewStage: StageRecord | undefined

      if (run.mode === 'two-layer') {
        // Layer 2: Execute (with at most 1 automatic replan if requested & enabled)
        let execStage = await runStage({
          role: 'executor',
          round: 1,
          planText: planStage.outputText,
        })
        lastExecutorStage = execStage

        const replanReason = run.options.allowReplan ? extractReplanSignal(execStage.outputText) : undefined
        if (replanReason) {
          run.currentRound = 2
          const revisedPlan = await planWithOptionalGate({
            round: 2,
            replanReason,
          })
          if (!revisedPlan) {
            run.status = 'aborted'
            run.finishedAt = Date.now()
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })
            return structuredClone(run)
          }
          planStage = revisedPlan
          execStage = await runStage({
            role: 'executor',
            round: 2,
            planText: planStage.outputText,
          })
          lastExecutorStage = execStage
        }

        const finalReviewReason =
          run.options.twoLayerFinalReview === 'always'
            ? 'always-enabled'
            : run.options.twoLayerFinalReview === 'auto'
              ? extractFinalReviewSignal(lastExecutorStage.outputText)
              : undefined

        if (finalReviewReason) {
          const diffSnapshot =
            run.options.reviewContextMode === 'diff-first'
              ? await captureGitDiffSnapshot(run.workspacePath, {
                  signal,
                  modifiedFiles: toolKit.getModifiedFiles(),
                })
              : undefined
          const verificationDigest = buildExecutorVerificationDigest(lastExecutorStage.toolCalls)
          const finalCheck = await runStage({
            role: 'planner',
            stageKind: 'final_review',
            round: run.currentRound,
            planText: planStage.outputText,
            executorText: lastExecutorStage.outputText,
            diffSnapshot,
            verificationDigest,
            finalReviewReason,
          })
          const review = finalCheck.parsedReview!

          if (review.verdict === 'APPROVE') {
            run.status = 'completed'
            run.finalVerdict = 'APPROVE'
            run.finalSummary = cleanFinalSummary(lastExecutorStage.outputText)
            run.finishedAt = Date.now()
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })
            return structuredClone(run)
          }

          if (!run.options.autoIterateOnReject) {
            const decision = await this.waitForGate(
              run,
              controller,
              'review_decision',
              finalCheck.id,
              `Planner Final Spot-Check returned ${review.verdict}. Choose to revise, replan, accept as-is, or abort.`,
            )
            run.pendingGate = undefined

            if (decision.action === 'abort') {
              run.status = 'aborted'
              run.finalVerdict = review.verdict
              run.finishedAt = Date.now()
              persistRun()
              this.emit({ type: 'run.updated', run: structuredClone(run) })
              return structuredClone(run)
            }

            if (decision.action === 'accept') {
              run.status = 'completed'
              run.finalVerdict = review.verdict
              run.finalSummary = cleanFinalSummary(lastExecutorStage.outputText)
              run.finishedAt = Date.now()
              persistRun()
              this.emit({ type: 'run.updated', run: structuredClone(run) })
              return structuredClone(run)
            }

            const nextRound = run.currentRound + 1
            run.status = 'running'
            run.currentRound = nextRound
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })

            const feedback = decision.feedback?.trim() || undefined
            if (decision.action === 'replan') {
              const revisedPlan = await planWithOptionalGate({
                round: nextRound,
                previousReview: review,
                previousReviewText: finalCheck.outputText,
                replanReason: review.revisionInstructions || review.summary,
                userFeedback: feedback,
              })
              if (!revisedPlan) {
                run.status = 'aborted'
                run.finishedAt = Date.now()
                persistRun()
                this.emit({ type: 'run.updated', run: structuredClone(run) })
                return structuredClone(run)
              }
              planStage = revisedPlan
            }

            const followExec = await runStage({
              role: 'executor',
              round: nextRound,
              planText: planStage.outputText,
              previousReview: review,
              previousReviewText: finalCheck.outputText,
              userFeedback: feedback,
            })
            lastExecutorStage = followExec
          } else {
            const nextRound = run.currentRound + 1
            run.currentRound = nextRound
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })

            if (review.verdict === 'NEEDS_REPLAN' && run.options.allowReplan) {
              const revisedPlan = await planWithOptionalGate({
                round: nextRound,
                previousReview: review,
                previousReviewText: finalCheck.outputText,
                replanReason: review.revisionInstructions || review.summary,
              })
              if (!revisedPlan) {
                run.status = 'aborted'
                run.finishedAt = Date.now()
                persistRun()
                this.emit({ type: 'run.updated', run: structuredClone(run) })
                return structuredClone(run)
              }
              planStage = revisedPlan
            }

            const followExec = await runStage({
              role: 'executor',
              round: nextRound,
              planText: planStage.outputText,
              previousReview: review,
              previousReviewText: finalCheck.outputText,
            })
            lastExecutorStage = followExec
          }

          run.finalVerdict = review.verdict
        }

        run.status = 'completed'
        run.finalSummary = cleanFinalSummary(lastExecutorStage.outputText)
        run.finishedAt = Date.now()
        persistRun()
        this.emit({ type: 'run.updated', run: structuredClone(run) })
        return structuredClone(run)
      }

      // Three-Layer Mode: Think -> Execute -> Review (with bounded iterations & gates)
      let userFeedback: string | undefined
      let pendingReplanReason: string | undefined
      let didReplan = false

      for (let round = 1; round <= run.maxReviewRounds; round += 1) {
        run.currentRound = round
        persistRun()
        this.emit({ type: 'run.updated', run: structuredClone(run) })

        if (pendingReplanReason) {
          const revisedPlan = await planWithOptionalGate({
            round,
            previousReview: lastReviewStage?.parsedReview,
            previousReviewText: lastReviewStage?.outputText,
            replanReason: pendingReplanReason,
            userFeedback,
          })
          if (!revisedPlan) {
            run.status = 'aborted'
            run.finishedAt = Date.now()
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })
            return structuredClone(run)
          }
          planStage = revisedPlan
          pendingReplanReason = undefined
          userFeedback = undefined
          didReplan = true
        }

        const execStage = await runStage({
          role: 'executor',
          round,
          planText: planStage.outputText,
          previousReview: round > 1 ? lastReviewStage?.parsedReview : undefined,
          previousReviewText: round > 1 ? lastReviewStage?.outputText : undefined,
          userFeedback,
        })
        lastExecutorStage = execStage
        userFeedback = undefined

        const execReplan = run.options.allowReplan ? extractReplanSignal(execStage.outputText) : undefined
        if (execReplan && round < run.maxReviewRounds) {
          pendingReplanReason = execReplan
          didReplan = true
          continue
        }

        if (run.options.threeLayerReviewPolicy === 'adaptive' && round === 1 && !didReplan) {
          const skipReason = extractSkipReviewSignal(execStage.outputText)
          const guardrailBlocked = toolKit.getModifiedFiles().length >= 3 || didReplan
          if (skipReason && !guardrailBlocked) {
            run.reviewSkippedReason = skipReason
            run.status = 'completed'
            run.finalSummary = cleanFinalSummary(lastExecutorStage.outputText)
            run.finishedAt = Date.now()
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })
            return structuredClone(run)
          }
        }

        const diffSnapshot =
          run.options.reviewContextMode === 'diff-first'
            ? await captureGitDiffSnapshot(run.workspacePath, {
                signal,
                modifiedFiles: toolKit.getModifiedFiles(),
              })
            : undefined
        const verificationDigest = buildExecutorVerificationDigest(execStage.toolCalls)

        const reviewStage = await runStage({
          role: 'reviewer',
          round,
          planText: planStage.outputText,
          executorText: execStage.outputText,
          diffSnapshot,
          verificationDigest,
        })
        lastReviewStage = reviewStage
        const review = reviewStage.parsedReview!

        if (review.verdict === 'APPROVE') {
          run.status = 'completed'
          run.finalVerdict = 'APPROVE'
          run.finalSummary = lastExecutorStage.outputText
          run.finishedAt = Date.now()
          persistRun()
          this.emit({ type: 'run.updated', run: structuredClone(run) })
          return structuredClone(run)
        }

        const hasMoreRounds = round < run.maxReviewRounds
        if (!run.options.autoIterateOnReject) {
          const decision = await this.waitForGate(
            run,
            controller,
            'review_decision',
            reviewStage.id,
            `Reviewer returned ${review.verdict}. Choose to revise, replan, accept as-is, or abort.`,
          )
          run.pendingGate = undefined

          if (decision.action === 'abort') {
            run.status = 'aborted'
            run.finalVerdict = review.verdict
            run.finishedAt = Date.now()
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })
            return structuredClone(run)
          }

          if (decision.action === 'accept') {
            run.status = 'completed'
            run.finalVerdict = review.verdict
            run.finalSummary = lastExecutorStage.outputText
            run.finishedAt = Date.now()
            persistRun()
            this.emit({ type: 'run.updated', run: structuredClone(run) })
            return structuredClone(run)
          }

          run.status = 'running'
          userFeedback = decision.feedback?.trim() || undefined
          if (decision.action === 'replan') {
            pendingReplanReason = review.revisionInstructions || review.summary
          }
          if (!hasMoreRounds) {
            // Allow one extra explicit human-requested iteration
            run.maxReviewRounds += 1
          }
          persistRun()
          this.emit({ type: 'run.updated', run: structuredClone(run) })
          continue
        }

        if (!hasMoreRounds) {
          break
        }

        if (review.verdict === 'NEEDS_REPLAN' && run.options.allowReplan) {
          pendingReplanReason = review.revisionInstructions || review.summary
        }
      }

      run.status = 'completed'
      run.finalVerdict = lastReviewStage?.parsedReview?.verdict ?? 'REQUEST_CHANGES'
      run.finalSummary = lastExecutorStage?.outputText ?? ''
      run.finishedAt = Date.now()
      persistRun()
      this.emit({ type: 'run.updated', run: structuredClone(run) })
      return structuredClone(run)
    } catch (err) {
      if (isAbortError(err) || signal.aborted) {
        run.status = 'aborted'
        run.pendingGate = undefined
        run.finishedAt = Date.now()
      } else {
        run.status = 'failed'
        run.pendingGate = undefined
        run.error = err instanceof Error ? err.message : String(err)
        run.finishedAt = Date.now()
      }
      persistRun()
      this.emit({ type: 'run.updated', run: structuredClone(run) })
      return structuredClone(run)
    } finally {
      this.activeRuns.delete(run.id)
    }
  }
}
