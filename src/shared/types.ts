export type OrchestrationMode = 'two-layer' | 'three-layer'

export type StageRole = 'planner' | 'executor' | 'reviewer'

export type ModelSelectionRef =
  | { followDefault: true }
  | { followDefault: false; followPlanner: true }
  | {
      followDefault: false
      followPlanner?: false
      provider: string
      model: string
      reasoningEffort?: string
    }

export interface DefaultModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface CatalogEffort {
  id: string
  name: string
  description?: string
}

export interface CatalogModel {
  provider: string
  id: string
  name: string
  description?: string
  contextWindow?: number
  defaultMaxTokens?: number
  inputModalities?: string[]
  badge?: {
    text: string
    tone?: string
  }
  reasoning?: {
    efforts: CatalogEffort[]
    defaultEffort?: string
  }
}

export interface CatalogProvider {
  id: string
  name: string
  description?: string
  models: CatalogModel[]
  error?: string
}

export interface ModelCatalogSnapshot {
  defaultSelection?: DefaultModelSelection
  providers: CatalogProvider[]
  updatedAt: number
  totalModels: number
}

export type TwoLayerFinalReviewMode = 'auto' | 'always' | 'off'

export type ThreeLayerReviewPolicy = 'adaptive' | 'always'

export type ReviewContextMode = 'diff-first' | 'full'

export interface OrchestratorOptions {
  maxReviewRounds: number
  requirePlanApproval: boolean
  autoIterateOnReject: boolean
  allowReplan: boolean
  workspaceToolsEnabled: boolean
  reviewerCanRunCommands: boolean
  twoLayerFinalReview: TwoLayerFinalReviewMode
  threeLayerReviewPolicy: ThreeLayerReviewPolicy
  reviewContextMode: ReviewContextMode
  maxStepsPerStage: number
  commandTimeoutMs: number
}

export interface RolePromptOverrides {
  planner?: string
  executor?: string
  reviewer?: string
}

export interface TwoLayerModelMap {
  planner: ModelSelectionRef
  executor: ModelSelectionRef
}

export interface ThreeLayerModelMap {
  planner: ModelSelectionRef
  executor: ModelSelectionRef
  reviewer: ModelSelectionRef
}

export interface ModelsByMode {
  'two-layer': TwoLayerModelMap
  'three-layer': ThreeLayerModelMap
}

export type PricingCurrency = 'CNY' | 'USD'

export interface ModelPricingRule {
  id: string
  provider: string
  model: string
  currency: PricingCurrency
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
  cacheWritePerMillion?: number
  label?: string
}

export interface PricingConfig {
  displayCurrency: PricingCurrency
  usdToCnyRate: number
  rules: ModelPricingRule[]
}

export interface SessionOverrideState {
  sessionId: string
  promptTemplateId?: string
  extraInstruction?: string
  updatedAt: number
}

export interface OrchestratorSettings {
  defaultMode: OrchestrationMode
  models: Record<StageRole, ModelSelectionRef>
  modelsByMode: ModelsByMode
  options: OrchestratorOptions
  promptTemplateId: string
  rolePrompts: Partial<Record<StageRole, string>>
  promptOverrides: RolePromptOverrides
  pricing: PricingConfig
}

export interface ToolCallRecord {
  id: string
  name: string
  argsPreview: string
  args: Record<string, unknown>
  status: 'running' | 'success' | 'error'
  outputPreview?: string
  output?: string
  startedAt: number
  finishedAt?: number
  durationMs?: number
}

export interface PlanStep {
  id: string
  title: string
  detail: string
  files?: string[]
}

export interface ParsedPlan {
  summary: string
  steps: PlanStep[]
  acceptanceCriteria: string[]
  risks: string[]
}

export type ReviewVerdict = 'APPROVE' | 'REQUEST_CHANGES' | 'NEEDS_REPLAN'

export interface ReviewFinding {
  severity: 'critical' | 'major' | 'minor' | 'suggestion'
  title: string
  detail: string
  file?: string
  suggestion?: string
}

export interface ReviewDimension {
  name: string
  score: number
  note?: string
}

export interface ParsedReview {
  verdict: ReviewVerdict
  score?: number
  summary: string
  dimensions?: ReviewDimension[]
  findings: ReviewFinding[]
  revisionInstructions?: string
}

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

export type StageStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted'

export interface StageRecord {
  id: string
  round: number
  role: StageRole
  stageKind?: 'plan' | 'execute' | 'review' | 'final_review'
  status: StageStatus
  provider: string
  model: string
  reasoningEffort?: string
  startedAt: number
  finishedAt?: number
  durationMs?: number
  reasoningText: string
  outputText: string
  toolCalls: ToolCallRecord[]
  usage: TokenUsage
  stepsCount: number
  parsedPlan?: ParsedPlan
  parsedReview?: ParsedReview
  error?: string
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_plan_approval'
  | 'awaiting_review_decision'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'interrupted'

export interface PendingGate {
  kind: 'plan_approval' | 'review_decision'
  stageId: string
  round: number
  message: string
}

export interface RunRecord {
  id: string
  title: string
  prompt: string
  mode: OrchestrationMode
  workspacePath?: string
  status: RunStatus
  currentRound: number
  maxReviewRounds: number
  models: Record<StageRole, ModelSelectionRef>
  options: OrchestratorOptions
  promptTemplateId?: string
  stages: StageRecord[]
  modifiedFiles: string[]
  finalSummary?: string
  finalVerdict?: ReviewVerdict
  reviewSkippedReason?: string
  pendingGate?: PendingGate
  totalUsage: TokenUsage
  createdAt: number
  updatedAt: number
  finishedAt?: number
  error?: string
  source?: 'ui' | 'command' | 'tool'
}

export interface RunSummary {
  id: string
  title: string
  mode: OrchestrationMode
  workspacePath?: string
  status: RunStatus
  currentRound: number
  maxReviewRounds: number
  finalVerdict?: ReviewVerdict
  stageCount: number
  totalTokens: number
  createdAt: number
  updatedAt: number
  finishedAt?: number
  source?: 'ui' | 'command' | 'tool'
}

export interface WorkspaceOption {
  id?: string
  title: string
  path: string
}

export type GateResolutionAction = 'approve' | 'revise' | 'replan' | 'accept' | 'abort'

export interface GateResolutionPayload {
  action: GateResolutionAction
  feedback?: string
}

export interface StartRunInput {
  prompt: string
  title?: string
  mode?: OrchestrationMode
  workspacePath?: string
  models?: Partial<Record<StageRole, ModelSelectionRef>>
  options?: Partial<OrchestratorOptions>
  promptTemplateId?: string
  source?: 'ui' | 'command' | 'tool'
}

export interface ChatBridgeModelSummary {
  id: 'two-layer' | 'three-layer'
  name: string
  plannerLabel: string
  executorLabel: string
  reviewerLabel?: string
}

export interface ChatBridgeStatus {
  enabled: boolean
  providerId: string
  models: ChatBridgeModelSummary[]
  activeSessions: Array<{
    sessionId: string
    mode: OrchestrationMode
    phase: string
    round: number
    maxReviewRounds: number
  }>
}

export interface BootstrapSnapshot {
  settings: OrchestratorSettings
  catalog: ModelCatalogSnapshot
  runs: RunSummary[]
  activeRunIds: string[]
  workspaces: WorkspaceOption[]
  defaultWorkspacePath?: string
  chatBridge?: ChatBridgeStatus
}

export type UsageTimeRangePreset = 'today' | '24h' | '7d' | '30d' | 'all' | 'custom'

export type UsageRecordSource = 'chat' | 'workbench' | 'command' | 'tool'

export interface UsageLedgerEntry {
  id: string
  timestamp: number
  source: UsageRecordSource
  mode: OrchestrationMode
  sessionId?: string
  runId?: string
  turn?: number
  turnPromptPreview?: string
  round: number
  role: StageRole
  phase: string
  provider: string
  model: string
  reasoningEffort?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  durationMs: number
  status: 'completed' | 'failed' | 'aborted'
  verdict?: ReviewVerdict
  score?: number
}

export interface UsageQueryFilter {
  range?: UsageTimeRangePreset
  from?: number
  to?: number
  mode?: OrchestrationMode | 'all'
  source?: 'all' | UsageRecordSource
  sessionId?: string
  search?: string
}

export interface UsageModelStats {
  provider: string
  model: string
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalInputTokens: number
  totalTokens: number
  cacheHitRate: number
  avgDurationMs: number
  rolesUsed: StageRole[]
  modesUsed: OrchestrationMode[]
  sharePct: number
  estimatedCost: number
  costCurrency: PricingCurrency
  costMatched: boolean
  matchedRuleLabel?: string
}

export interface UsageRoleStats {
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalInputTokens: number
  totalTokens: number
  avgDurationMs: number
  sharePct: number
  estimatedCost: number
}

export interface UsageTimelineBucket {
  bucket: string
  label: string
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalInputTokens: number
  totalTokens: number
  byRole: Record<StageRole, number>
}

export interface TurnAttributionStep {
  id: string
  round: number
  role: StageRole
  phase: string
  provider: string
  model: string
  reasoningEffort?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalInputTokens: number
  totalTokens: number
  durationMs: number
  status: 'completed' | 'failed' | 'aborted'
  verdict?: ReviewVerdict
  score?: number
  timestamp: number
  estimatedCost: number
  costCurrency: PricingCurrency
  costMatched: boolean
}

export interface TurnAttributionRecord {
  key: string
  source: UsageRecordSource
  mode: OrchestrationMode
  sessionId?: string
  runId?: string
  turn: number
  promptPreview: string
  startedAt: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalInputTokens: number
  totalDurationMs: number
  verdict?: ReviewVerdict
  score?: number
  estimatedCost: number
  costCurrency: PricingCurrency
  pricedSteps: number
  steps: TurnAttributionStep[]
}

export interface UsageAnalyticsReport {
  range: UsageTimeRangePreset
  from?: number
  to?: number
  totals: {
    calls: number
    sessions: number
    turns: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    totalInputTokens: number
    totalTokens: number
    avgDurationMs: number
    cacheHitRate: number
    firstPassApprovalRate: number | null
    estimatedCost: number
    costCurrency: PricingCurrency
    pricedCalls: number
    unpricedCalls: number
  }
  byModel: UsageModelStats[]
  byRole: Record<StageRole, UsageRoleStats>
  byMode: Record<
    OrchestrationMode,
    { calls: number; turns: number; totalTokens: number; estimatedCost: number }
  >
  timeline: UsageTimelineBucket[]
  recentTurns: TurnAttributionRecord[]
}

export interface SessionUsageReport {
  sessionId: string
  activeState?: {
    mode: OrchestrationMode
    phase: string
    round: number
    maxReviewRounds: number
    activeRole?: StageRole
    activeProvider?: string
    activeModel?: string
  }
  override?: SessionOverrideState
  totals: UsageAnalyticsReport['totals']
  byModel: UsageModelStats[]
  turns: TurnAttributionRecord[]
}

export type OrchestratorSseEvent =
  | {
      type: 'snapshot'
      runs: RunSummary[]
      activeRunIds: string[]
    }
  | {
      type: 'run.created'
      run: RunRecord
    }
  | {
      type: 'run.updated'
      run: RunRecord
    }
  | {
      type: 'run.deleted'
      runId: string
    }
  | {
      type: 'stage.started'
      runId: string
      stage: StageRecord
    }
  | {
      type: 'stage.delta'
      runId: string
      stageId: string
      channel: 'reasoning' | 'output'
      delta: string
    }
  | {
      type: 'stage.tool.started'
      runId: string
      stageId: string
      toolCall: ToolCallRecord
    }
  | {
      type: 'stage.tool.finished'
      runId: string
      stageId: string
      toolCall: ToolCallRecord
    }
  | {
      type: 'stage.completed'
      runId: string
      stage: StageRecord
    }
  | {
      type: 'gate.waiting'
      runId: string
      gate: PendingGate
    }
  | {
      type: 'catalog.updated'
      catalog: ModelCatalogSnapshot
    }
  | {
      type: 'settings.updated'
      settings: OrchestratorSettings
    }
  | {
      type: 'usage.recorded'
      entry: UsageLedgerEntry
    }
  | {
      type: 'chat.phase.changed'
      sessionId: string
      mode: OrchestrationMode
      phase: string
      round: number
      maxReviewRounds: number
      provider?: string
      model?: string
      role?: StageRole
    }
  | {
      type: 'session.override.updated'
      sessionId: string
      override: SessionOverrideState | null
    }
