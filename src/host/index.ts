import { ModelCatalogService } from './catalog.js'
import {
  ChatOrchestratorBridge,
  inferPhaseFromMessages,
  installChatOrchestratorBridge,
  prepareForwardedMessages,
  resolveTargetRole,
} from './chat-bridge.js'
import { registerOrchestrateCommand } from './command.js'
import type { DshContext } from './dsh-types.js'
import { OrchestratorEngine } from './engine.js'
import { mountOrchestratorRoutes } from './routes.js'
import { OrchestratorStore } from './store.js'
import { registerOrchestrateTool } from './tool.js'
import { UsageLedgerStore } from './usage-ledger.js'

export const name = 'dsh-multi-orchestrator'
export const inject = ['llm']

export interface OrchestratorConfig {
  dataDir?: string
}

/**
 * Cordis host plugin entry point for `dsh-orchestrator`.
 * Reuses DSH's `llm` runtime, registers `Orchestrator` as a native chat model
 * provider (`orchestrator/two-layer` & `orchestrator/three-layer`) with independent
 * per-mode models, persists usage & per-turn attribution telemetry, and mounts
 * HTTP/SSE routes, `/orchestrate` command, and `orchestrate_task` tool.
 */
export function apply(ctx: DshContext, config?: OrchestratorConfig): void {
  const store = new OrchestratorStore(config?.dataDir)
  const usageLedger = new UsageLedgerStore(store.dataDir)
  const catalog = new ModelCatalogService(ctx)
  const chatBridge = installChatOrchestratorBridge(ctx, catalog, store, usageLedger)
  const engine = new OrchestratorEngine(ctx, catalog, store, chatBridge, usageLedger)
  chatBridge.setEventSink(event => engine.emit(event))

  ctx.effect(() => {
    let disposed = false
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    let refreshInFlight = false
    let refreshPending = false

    const runCatalogSync = async () => {
      if (disposed) return
      if (refreshInFlight) {
        refreshPending = true
        return
      }
      refreshInFlight = true
      try {
        do {
          refreshPending = false
          catalog.invalidate()
          const snap = await catalog.getCatalog(true)
          if (disposed) return
          chatBridge.refresh()
          engine.emit({ type: 'catalog.updated', catalog: snap })
        } while (refreshPending && !disposed)
      } catch {
        // Ignore transient catalog lookup errors during startup or shutdown.
      } finally {
        refreshInFlight = false
      }
    }

    const scheduleCatalogSync = () => {
      if (disposed) return
      if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer)
      }
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void runCatalogSync()
      }, 150)
      refreshTimer.unref?.()
    }

    const offAdapters = ctx.on('llm/adapters-updated', () => {
      if (disposed || chatBridge.isSelfRefreshing()) return
      catalog.invalidate()
      scheduleCatalogSync()
    })

    return () => {
      disposed = true
      if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer)
        refreshTimer = undefined
      }
      offAdapters()
      void engine.dispose()
    }
  }, 'dsh-orchestrator: core lifecycle')

  ctx.inject(['webServer'], childCtx => {
    const webServer = childCtx.webServer ?? childCtx.get('webServer')
    if (!webServer) return
    childCtx.effect(
      () => mountOrchestratorRoutes(childCtx, webServer, engine, catalog),
      'dsh-orchestrator: web routes',
    )
  })

  ctx.inject(['commands'], childCtx => {
    const commands = childCtx.commands ?? childCtx.get('commands')
    if (!commands) return
    childCtx.effect(
      () => registerOrchestrateCommand(childCtx, commands, engine),
      'dsh-orchestrator: slash command',
    )
  })

  ctx.inject(['tools'], childCtx => {
    const tools = childCtx.tools ?? childCtx.get('tools')
    if (!tools) return
    childCtx.effect(
      () => registerOrchestrateTool(childCtx, tools, engine),
      'dsh-orchestrator: model tool',
    )
  })
}

export { ModelCatalogService } from './catalog.js'
export {
  ChatOrchestratorBridge,
  inferPhaseFromMessages,
  installChatOrchestratorBridge,
  prepareForwardedMessages,
  resolveTargetRole,
}
export { OrchestratorEngine } from './engine.js'
export { mountOrchestratorRoutes, ROUTE_PREFIX } from './routes.js'
export { OrchestratorStore } from './store.js'
export { UsageLedgerStore, resolveTimeBounds } from './usage-ledger.js'
export {
  WorkspaceToolKit,
  resolveSafePath,
} from './workspace-tools.js'
export {
  buildExecutorVerificationDigest,
  captureGitDiffSnapshot,
  compactMessagesForReview,
} from './review-context.js'
export {
  parsePlanOutput,
  parseReviewOutput,
  buildStagePrompts,
  extractFinalReviewSignal,
  extractSkipReviewSignal,
} from './prompts.js'
export { runAgenticStage } from './llm-runner.js'
export type * from './dsh-types.js'
