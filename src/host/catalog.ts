import { isFollowPlannerRef, ORCHESTRATOR_PROVIDER_ID } from '../shared/defaults.js'
import type {
  CatalogModel,
  CatalogProvider,
  DefaultModelSelection,
  ModelCatalogSnapshot,
  ModelSelectionRef,
} from '../shared/types.js'
import type { DshContext, DshModelCatalogItem, DshModelInfo } from './dsh-types.js'

const PROVIDER_TIMEOUT_MS = 6_000
const MODEL_INFO_TIMEOUT_MS = 4_000
const RESOLVE_CONCURRENCY = 6

export interface ResolvedModelRoute {
  provider: string
  model: string
  reasoningEffort?: string
  modelInfo?: DshModelInfo
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`))
    }, ms)
    timer.unref?.()
    promise.then(
      val => {
        clearTimeout(timer)
        resolve(val)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function normalizeBadgeText(raw: string | Record<string, string>): string {
  if (typeof raw === 'string') return raw
  return raw.zh ?? raw.en ?? Object.values(raw).find(v => typeof v === 'string') ?? ''
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIndex
      nextIndex += 1
      if (idx >= items.length) break
      results[idx] = await worker(items[idx])
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Discovers live LLM providers and models from DSH's `ctx.llm` registry and
 * validates per-role model routes and reasoning efforts before dispatch.
 * Excludes the `orchestrator` virtual provider itself to prevent recursion.
 */
export class ModelCatalogService {
  private readonly ctx: DshContext
  private cachedSnapshot: ModelCatalogSnapshot | null = null
  private modelInfoCache = new Map<string, DshModelInfo>()
  private inflightRefresh: Promise<ModelCatalogSnapshot> | null = null
  private lastRealDefault?: DefaultModelSelection

  constructor(ctx: DshContext) {
    this.ctx = ctx
  }

  /**
   * Read the active DSH default model selection if configured and NOT pointing
   * to the `orchestrator` virtual provider itself.
   */
  getDefaultSelection(): DefaultModelSelection | undefined {
    try {
      const svc = this.ctx.get('agentDefaultModel')
      const current = svc?.currentSelection()
      if (
        current &&
        typeof current.provider === 'string' &&
        current.provider.length > 0 &&
        typeof current.model === 'string' &&
        current.model.length > 0
      ) {
        if (current.provider === ORCHESTRATOR_PROVIDER_ID) {
          return this.lastRealDefault
        }
        const resolved: DefaultModelSelection = {
          provider: current.provider,
          model: current.model,
          ...(current.reasoningEffort ? { reasoningEffort: String(current.reasoningEffort) } : {}),
        }
        this.lastRealDefault = resolved
        return resolved
      }
    } catch {
      // Optional service unavailable or unconfigured.
    }
    return this.lastRealDefault
  }

  /**
   * Format a short display label for a role's configured model selection.
   */
  formatSelectionLabel(
    selection: ModelSelectionRef,
    plannerSelection?: ModelSelectionRef,
  ): string {
    if (isFollowPlannerRef(selection)) {
      if (plannerSelection && !isFollowPlannerRef(plannerSelection)) {
        return `同规划(${this.formatSelectionLabel(plannerSelection)})`
      }
      return '跟随规划模型'
    }
    if (!selection.followDefault) {
      return selection.reasoningEffort
        ? `${selection.model} (${selection.reasoningEffort})`
        : selection.model
    }
    const def = this.getDefaultSelection() ?? this.cachedSnapshot?.defaultSelection
    if (def) {
      return `默认(${def.model})`
    }
    const first = this.cachedSnapshot?.providers.find(p => p.models.length > 0)?.models[0]
    if (first) {
      return `默认(${first.id})`
    }
    return 'DSH 默认'
  }

  /**
   * Return the cached catalog snapshot synchronously if already populated.
   */
  peekCatalog(): ModelCatalogSnapshot | null {
    return this.cachedSnapshot
  }

  /**
   * Invalidate cached catalog and model metadata when adapters change.
   */
  invalidate(): void {
    this.cachedSnapshot = null
    this.modelInfoCache.clear()
  }

  /**
   * Return cached catalog snapshot or refresh from `ctx.llm`.
   */
  async getCatalog(forceRefresh = false): Promise<ModelCatalogSnapshot> {
    if (!forceRefresh && this.cachedSnapshot) {
      return {
        ...this.cachedSnapshot,
        defaultSelection: this.getDefaultSelection() ?? this.cachedSnapshot.defaultSelection,
      }
    }
    if (this.inflightRefresh && !forceRefresh) {
      return this.inflightRefresh
    }

    const promise = this.loadCatalog().finally(() => {
      if (this.inflightRefresh === promise) {
        this.inflightRefresh = null
      }
    })
    this.inflightRefresh = promise
    return promise
  }

  private async loadCatalog(): Promise<ModelCatalogSnapshot> {
    const providerMetas = this.ctx.llm
      .listProviders()
      .filter(meta => meta.id !== ORCHESTRATOR_PROVIDER_ID)
    const defaultSelection = this.getDefaultSelection()

    const providerResults = await Promise.allSettled(
      providerMetas.map(async (meta): Promise<CatalogProvider> => {
        try {
          const rawModels = await withTimeout(
            this.ctx.llm.listModels(meta.id),
            PROVIDER_TIMEOUT_MS,
            `listModels(${meta.id})`,
          )
          const enriched = await mapLimit(rawModels, RESOLVE_CONCURRENCY, item =>
            this.enrichModel(meta.id, item),
          )
          return {
            id: meta.id,
            name: meta.name,
            ...(meta.description ? { description: meta.description } : {}),
            models: enriched,
          }
        } catch (err) {
          return {
            id: meta.id,
            name: meta.name,
            ...(meta.description ? { description: meta.description } : {}),
            models: [],
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }),
    )

    const providers: CatalogProvider[] = providerResults.map((res, idx) => {
      if (res.status === 'fulfilled') return res.value
      const meta = providerMetas[idx]
      return {
        id: meta?.id ?? `provider-${idx}`,
        name: meta?.name ?? `Provider ${idx}`,
        models: [],
        error: res.reason instanceof Error ? res.reason.message : String(res.reason),
      }
    })

    let resolvedDefault = defaultSelection
    if (!resolvedDefault) {
      const firstProvider = providers.find(p => p.models.length > 0)
      const firstModel = firstProvider?.models[0]
      if (firstModel) {
        resolvedDefault = {
          provider: firstModel.provider,
          model: firstModel.id,
          ...(firstModel.reasoning?.defaultEffort
            ? { reasoningEffort: firstModel.reasoning.defaultEffort }
            : {}),
        }
      }
    }

    const totalModels = providers.reduce((acc, p) => acc + p.models.length, 0)
    const snapshot: ModelCatalogSnapshot = {
      ...(resolvedDefault ? { defaultSelection: resolvedDefault } : {}),
      providers,
      updatedAt: Date.now(),
      totalModels,
    }
    this.cachedSnapshot = snapshot
    return snapshot
  }

  private async enrichModel(providerId: string, item: DshModelCatalogItem): Promise<CatalogModel> {
    const cacheKey = `${providerId}\0${item.id}`
    let info = this.modelInfoCache.get(cacheKey)
    if (!info) {
      try {
        info = await withTimeout(
          this.ctx.llm.resolveModelInfo(providerId, item.id),
          MODEL_INFO_TIMEOUT_MS,
          `resolveModelInfo(${providerId}/${item.id})`,
        )
        this.modelInfoCache.set(cacheKey, info)
      } catch {
        info = undefined
      }
    }

    const badgeText = item.badge ? normalizeBadgeText(item.badge.text) : undefined
    return {
      provider: item.provider,
      id: item.id,
      name: info?.name || item.name,
      ...(info?.description || item.description
        ? { description: info?.description || item.description }
        : {}),
      ...(info?.context?.contextWindow !== undefined
        ? { contextWindow: info.context.contextWindow }
        : {}),
      ...(info?.defaultMaxTokens !== undefined
        ? { defaultMaxTokens: info.defaultMaxTokens }
        : {}),
      ...(info?.inputModalities || item.inputModalities
        ? { inputModalities: info?.inputModalities ?? item.inputModalities }
        : {}),
      ...(badgeText ? { badge: { text: badgeText, tone: item.badge?.tone } } : {}),
      ...(info?.reasoning
        ? {
            reasoning: {
              efforts: info.reasoning.efforts.map(e => ({
                id: e.id,
                name: e.name,
                ...(e.description ? { description: e.description } : {}),
              })),
              ...(info.reasoning.defaultEffort
                ? { defaultEffort: info.reasoning.defaultEffort }
                : {}),
            },
          }
        : {}),
    }
  }

  /**
   * Resolve a ModelSelectionRef into an exact DSH provider/model/effort route.
   * Unsupported reasoningEfforts are dropped cleanly so DSH adapters never fail
   * with UNSUPPORTED_REASONING_EFFORT.
   */
  async resolveRoleRoute(
    selection: ModelSelectionRef,
    signal?: AbortSignal,
    plannerSelection?: ModelSelectionRef,
  ): Promise<ResolvedModelRoute> {
    const effective = isFollowPlannerRef(selection)
      ? plannerSelection && !isFollowPlannerRef(plannerSelection)
        ? plannerSelection
        : ({ followDefault: true } as const)
      : selection

    let provider: string | undefined
    let model: string | undefined
    let requestedEffort: string | undefined

    if (effective.followDefault) {
      const def = this.getDefaultSelection()
      if (def) {
        provider = def.provider
        model = def.model
        requestedEffort = def.reasoningEffort
      } else {
        const snap = await this.getCatalog()
        const first = snap.providers.find(p => p.models.length > 0)?.models[0]
        if (first) {
          provider = first.provider
          model = first.id
          requestedEffort = first.reasoning?.defaultEffort
        }
      }
    } else {
      provider = effective.provider
      model = effective.model
      requestedEffort = effective.reasoningEffort
    }

    if (!provider || !model) {
      throw new Error('No available LLM provider or model is configured in DSH')
    }
    if (provider === ORCHESTRATOR_PROVIDER_ID) {
      throw new Error(
        'Orchestrator role cannot route to itself; configure an underlying DSH model.',
      )
    }

    const cacheKey = `${provider}\0${model}`
    let modelInfo = this.modelInfoCache.get(cacheKey)
    if (!modelInfo) {
      try {
        modelInfo = await withTimeout(
          this.ctx.llm.resolveModelInfo(provider, model, signal),
          MODEL_INFO_TIMEOUT_MS,
          `resolveModelInfo(${provider}/${model})`,
        )
        this.modelInfoCache.set(cacheKey, modelInfo)
      } catch {
        modelInfo = undefined
      }
    }

    let safeEffort: string | undefined
    if (requestedEffort && modelInfo?.reasoning?.efforts) {
      const supported = modelInfo.reasoning.efforts.some(e => e.id === requestedEffort)
      if (supported) {
        safeEffort = requestedEffort
      }
    } else if (requestedEffort && !modelInfo) {
      safeEffort = effective.followDefault ? undefined : requestedEffort
    }

    return {
      provider,
      model,
      ...(safeEffort ? { reasoningEffort: safeEffort } : {}),
      ...(modelInfo ? { modelInfo } : {}),
    }
  }
}
