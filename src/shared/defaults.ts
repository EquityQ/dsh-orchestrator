import { normalizePricingConfig } from './pricing.js'
import { DEFAULT_PROMPT_TEMPLATE_ID, getPromptTemplatePreset } from './prompt-templates.js'
import type {
  ModelSelectionRef,
  ModelsByMode,
  OrchestrationMode,
  OrchestratorOptions,
  OrchestratorSettings,
  RolePromptOverrides,
  RunRecord,
  RunSummary,
  StageRole,
  TokenUsage,
} from './types.js'

export const ORCHESTRATOR_PROVIDER_ID = 'orchestrator'
export const ORCHESTRATOR_MODEL_TWO_LAYER = 'two-layer'
export const ORCHESTRATOR_MODEL_THREE_LAYER = 'three-layer'

export const DEFAULT_OPTIONS: OrchestratorOptions = {
  maxReviewRounds: 2,
  requirePlanApproval: false,
  autoIterateOnReject: true,
  allowReplan: true,
  workspaceToolsEnabled: true,
  reviewerCanRunCommands: true,
  twoLayerFinalReview: 'auto',
  threeLayerReviewPolicy: 'adaptive',
  reviewContextMode: 'diff-first',
  maxStepsPerStage: 18,
  commandTimeoutMs: 60_000,
}

export const FOLLOW_PLANNER_REF: ModelSelectionRef = {
  followDefault: false,
  followPlanner: true,
}

export type ConcreteOrDefaultModelRef = Exclude<
  ModelSelectionRef,
  { followDefault: false; followPlanner: true }
>

export function isFollowPlannerRef(
  ref: ModelSelectionRef | undefined,
): ref is { followDefault: false; followPlanner: true } {
  return Boolean(ref && !ref.followDefault && 'followPlanner' in ref && ref.followPlanner === true)
}

export function resolveEffectiveRoleSelection(
  models: Pick<Record<StageRole, ModelSelectionRef>, 'planner' | 'executor' | 'reviewer'>,
  role: StageRole,
): ConcreteOrDefaultModelRef {
  const raw = models[role]
  if (!isFollowPlannerRef(raw)) {
    return raw
  }
  const planner = models.planner
  if (isFollowPlannerRef(planner)) {
    return { followDefault: true }
  }
  return planner
}

export const DEFAULT_MODELS_BY_MODE: ModelsByMode = {
  'two-layer': {
    planner: { followDefault: true },
    executor: { followDefault: true },
  },
  'three-layer': {
    planner: { followDefault: true },
    executor: { followDefault: true },
    reviewer: { followDefault: false, followPlanner: true },
  },
}

export const DEFAULT_SETTINGS: OrchestratorSettings = {
  defaultMode: 'three-layer',
  models: {
    planner: { followDefault: true },
    executor: { followDefault: true },
    reviewer: { followDefault: false, followPlanner: true },
  },
  modelsByMode: {
    'two-layer': {
      planner: { followDefault: true },
      executor: { followDefault: true },
    },
    'three-layer': {
      planner: { followDefault: true },
      executor: { followDefault: true },
      reviewer: { followDefault: false, followPlanner: true },
    },
  },
  options: { ...DEFAULT_OPTIONS },
  promptTemplateId: DEFAULT_PROMPT_TEMPLATE_ID,
  rolePrompts: {},
  promptOverrides: {},
  pricing: {
    displayCurrency: 'CNY',
    usdToCnyRate: 7.2,
    rules: [],
  },
}

export function getModelsForMode(
  settings: Pick<OrchestratorSettings, 'models' | 'modelsByMode'>,
  mode: OrchestrationMode,
): Record<StageRole, ModelSelectionRef> {
  if (mode === 'two-layer') {
    const two = settings.modelsByMode?.['two-layer']
    const three = settings.modelsByMode?.['three-layer']
    return {
      planner: two?.planner ?? settings.models?.planner ?? { followDefault: true },
      executor: two?.executor ?? settings.models?.executor ?? { followDefault: true },
      reviewer: three?.reviewer ?? settings.models?.reviewer ?? { followDefault: false, followPlanner: true },
    }
  }
  const three = settings.modelsByMode?.['three-layer']
  return {
    planner: three?.planner ?? settings.models?.planner ?? { followDefault: true },
    executor: three?.executor ?? settings.models?.executor ?? { followDefault: true },
    reviewer: three?.reviewer ?? settings.models?.reviewer ?? { followDefault: false, followPlanner: true },
  }
}

export function createEmptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  }
}

function sanitizeTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

export function computeTotalInputTokens(usage?: Partial<TokenUsage>): number {
  return (
    sanitizeTokenCount(usage?.inputTokens) +
    sanitizeTokenCount(usage?.cacheReadTokens) +
    sanitizeTokenCount(usage?.cacheWriteTokens)
  )
}

export function computeActualTotalTokens(usage?: Partial<TokenUsage>): number {
  const componentSum =
    sanitizeTokenCount(usage?.inputTokens) +
    sanitizeTokenCount(usage?.outputTokens) +
    sanitizeTokenCount(usage?.cacheReadTokens) +
    sanitizeTokenCount(usage?.cacheWriteTokens)
  return Math.max(sanitizeTokenCount(usage?.totalTokens), componentSum)
}

export function normalizeTokenUsage(raw?: Partial<TokenUsage>): TokenUsage {
  const inputTokens = sanitizeTokenCount(raw?.inputTokens)
  const outputTokens = sanitizeTokenCount(raw?.outputTokens)
  const cacheReadTokens = sanitizeTokenCount(raw?.cacheReadTokens)
  const cacheWriteTokens = sanitizeTokenCount(raw?.cacheWriteTokens)
  const totalTokens = Math.max(
    sanitizeTokenCount(raw?.totalTokens),
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  )
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  }
}

export function addUsage(base: TokenUsage, delta?: Partial<TokenUsage>): TokenUsage {
  const safeBase = normalizeTokenUsage(base)
  if (!delta) return safeBase
  const safeDelta = normalizeTokenUsage(delta)
  return {
    inputTokens: safeBase.inputTokens + safeDelta.inputTokens,
    outputTokens: safeBase.outputTokens + safeDelta.outputTokens,
    cacheReadTokens: safeBase.cacheReadTokens + safeDelta.cacheReadTokens,
    cacheWriteTokens: safeBase.cacheWriteTokens + safeDelta.cacheWriteTokens,
    totalTokens: safeBase.totalTokens + safeDelta.totalTokens,
  }
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.trunc(value)
  if (n < min) return min
  if (n > max) return max
  return n
}

export function normalizeOptions(raw?: Partial<OrchestratorOptions>): OrchestratorOptions {
  return {
    maxReviewRounds: clampInt(raw?.maxReviewRounds, 1, 5, DEFAULT_OPTIONS.maxReviewRounds),
    requirePlanApproval:
      typeof raw?.requirePlanApproval === 'boolean'
        ? raw.requirePlanApproval
        : DEFAULT_OPTIONS.requirePlanApproval,
    autoIterateOnReject:
      typeof raw?.autoIterateOnReject === 'boolean'
        ? raw.autoIterateOnReject
        : DEFAULT_OPTIONS.autoIterateOnReject,
    allowReplan:
      typeof raw?.allowReplan === 'boolean' ? raw.allowReplan : DEFAULT_OPTIONS.allowReplan,
    workspaceToolsEnabled:
      typeof raw?.workspaceToolsEnabled === 'boolean'
        ? raw.workspaceToolsEnabled
        : DEFAULT_OPTIONS.workspaceToolsEnabled,
    reviewerCanRunCommands:
      typeof raw?.reviewerCanRunCommands === 'boolean'
        ? raw.reviewerCanRunCommands
        : DEFAULT_OPTIONS.reviewerCanRunCommands,
    twoLayerFinalReview:
      raw?.twoLayerFinalReview === 'always' ||
      raw?.twoLayerFinalReview === 'off' ||
      raw?.twoLayerFinalReview === 'auto'
        ? raw.twoLayerFinalReview
        : DEFAULT_OPTIONS.twoLayerFinalReview,
    threeLayerReviewPolicy:
      raw?.threeLayerReviewPolicy === 'always' || raw?.threeLayerReviewPolicy === 'adaptive'
        ? raw.threeLayerReviewPolicy
        : DEFAULT_OPTIONS.threeLayerReviewPolicy,
    reviewContextMode:
      raw?.reviewContextMode === 'full' || raw?.reviewContextMode === 'diff-first'
        ? raw.reviewContextMode
        : DEFAULT_OPTIONS.reviewContextMode,
    maxStepsPerStage: clampInt(raw?.maxStepsPerStage, 1, 40, DEFAULT_OPTIONS.maxStepsPerStage),
    commandTimeoutMs: clampInt(
      raw?.commandTimeoutMs,
      5_000,
      300_000,
      DEFAULT_OPTIONS.commandTimeoutMs,
    ),
  }
}

export function normalizeModelRef(
  raw: unknown,
  opts?: { allowFollowPlanner?: boolean; fallback?: ModelSelectionRef },
): ModelSelectionRef {
  const fallback = opts?.fallback ?? { followDefault: true }
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== 'object') return fallback
  const obj = raw as Record<string, unknown>
  if (obj.followDefault === true) return { followDefault: true }
  if (obj.followPlanner === true) {
    return opts?.allowFollowPlanner ? { followDefault: false, followPlanner: true } : { followDefault: true }
  }
  if (
    typeof obj.provider === 'string' &&
    obj.provider.trim().length > 0 &&
    typeof obj.model === 'string' &&
    obj.model.trim().length > 0
  ) {
    const effort =
      typeof obj.reasoningEffort === 'string' && obj.reasoningEffort.trim().length > 0
        ? obj.reasoningEffort.trim()
        : undefined
    return {
      followDefault: false,
      provider: obj.provider.trim(),
      model: obj.model.trim(),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    }
  }
  return fallback
}

export function normalizeRolePrompts(raw: unknown): Partial<Record<StageRole, string>> {
  if (!raw || typeof raw !== 'object') return {}
  const obj = raw as Record<string, unknown>
  const out: Partial<Record<StageRole, string>> = {}
  for (const role of ['planner', 'executor', 'reviewer'] as const) {
    const val = obj[role]
    if (typeof val === 'string' && val.trim().length > 0) {
      out[role] = val.trim().slice(0, 16_000)
    }
  }
  return out
}

export function normalizePromptOverrides(raw: unknown): RolePromptOverrides {
  if (!raw || typeof raw !== 'object') return {}
  const obj = raw as Record<string, unknown>
  const out: RolePromptOverrides = {}
  for (const role of ['planner', 'executor', 'reviewer'] as const) {
    const val = obj[role]
    if (typeof val === 'string' && val.trim().length > 0) {
      out[role] = val.trim().slice(0, 8000)
    }
  }
  return out
}

export function normalizeSettings(raw: unknown): OrchestratorSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const defaultMode: OrchestrationMode =
    obj.defaultMode === 'two-layer' ? 'two-layer' : 'three-layer'
  const rawModels =
    obj.models && typeof obj.models === 'object' ? (obj.models as Record<string, unknown>) : {}
  const legacyModels: Record<StageRole, ModelSelectionRef> = {
    planner: normalizeModelRef(rawModels.planner),
    executor: normalizeModelRef(rawModels.executor),
    reviewer: normalizeModelRef(rawModels.reviewer, {
      allowFollowPlanner: true,
      fallback: { followDefault: false, followPlanner: true },
    }),
  }

  const rawByMode =
    obj.modelsByMode && typeof obj.modelsByMode === 'object'
      ? (obj.modelsByMode as Record<string, unknown>)
      : null

  let modelsByMode: ModelsByMode
  if (rawByMode) {
    const rawTwo =
      rawByMode['two-layer'] && typeof rawByMode['two-layer'] === 'object'
        ? (rawByMode['two-layer'] as Record<string, unknown>)
        : {}
    const rawThree =
      rawByMode['three-layer'] && typeof rawByMode['three-layer'] === 'object'
        ? (rawByMode['three-layer'] as Record<string, unknown>)
        : {}
    modelsByMode = {
      'two-layer': {
        planner: normalizeModelRef(rawTwo.planner ?? legacyModels.planner),
        executor: normalizeModelRef(rawTwo.executor ?? legacyModels.executor),
      },
      'three-layer': {
        planner: normalizeModelRef(rawThree.planner ?? legacyModels.planner),
        executor: normalizeModelRef(rawThree.executor ?? legacyModels.executor),
        reviewer: normalizeModelRef(rawThree.reviewer ?? legacyModels.reviewer, {
          allowFollowPlanner: true,
          fallback: { followDefault: false, followPlanner: true },
        }),
      },
    }
  } else {
    modelsByMode = {
      'two-layer': {
        planner: legacyModels.planner,
        executor: legacyModels.executor,
      },
      'three-layer': {
        planner: legacyModels.planner,
        executor: legacyModels.executor,
        reviewer: legacyModels.reviewer,
      },
    }
  }

  const models = getModelsForMode({ models: legacyModels, modelsByMode }, defaultMode)

  const templateId =
    typeof obj.promptTemplateId === 'string'
      ? getPromptTemplatePreset(obj.promptTemplateId).id
      : DEFAULT_PROMPT_TEMPLATE_ID
  return {
    defaultMode,
    models,
    modelsByMode,
    options: normalizeOptions(
      obj.options && typeof obj.options === 'object'
        ? (obj.options as Partial<OrchestratorOptions>)
        : undefined,
    ),
    promptTemplateId: templateId,
    rolePrompts: normalizeRolePrompts(obj.rolePrompts),
    promptOverrides: normalizePromptOverrides(obj.promptOverrides),
    pricing: normalizePricingConfig(obj.pricing),
  }
}

export function summarizeRun(run: RunRecord): RunSummary {
  return {
    id: run.id,
    title: run.title,
    mode: run.mode,
    ...(run.workspacePath ? { workspacePath: run.workspacePath } : {}),
    status: run.status,
    currentRound: run.currentRound,
    maxReviewRounds: run.maxReviewRounds,
    ...(run.finalVerdict ? { finalVerdict: run.finalVerdict } : {}),
    stageCount: run.stages.length,
    totalTokens: computeActualTotalTokens(run.totalUsage),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.source ? { source: run.source } : {}),
  }
}

export function isActiveRunStatus(status: RunRecord['status']): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'awaiting_plan_approval' ||
    status === 'awaiting_review_decision'
  )
}
