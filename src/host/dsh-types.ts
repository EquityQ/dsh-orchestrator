export interface DshLogger {
  info?(...args: unknown[]): void
  warn(...args: unknown[]): void
  error?(...args: unknown[]): void
  debug?(...args: unknown[]): void
}

export interface DshProviderMeta {
  id: string
  name: string
  description?: string
}

export interface DshModelCatalogItem {
  provider: string
  id: string
  name: string
  description?: string
  inputModalities?: string[]
  badge?: {
    text: string | Record<string, string>
    tone?: 'neutral' | 'info' | 'success' | 'warning'
  }
}

export interface DshModelInfo {
  provider: string
  id: string
  name: string
  description?: string
  inputModalities?: string[]
  context?: {
    contextWindow: number
  }
  defaultMaxTokens?: number
  reasoning?: {
    efforts: Array<{
      id: string
      name: string
      description?: string
    }>
    defaultEffort?: string
  }
  systemPromptUpdate?: 'in-history'
  toolUpdate?: 'in-history' | 'addition-only'
}

export interface DshLlmCallConfig {
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens?: number
  temperature?: number
}

export interface DshLlmToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type DshLlmContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

export type DshLlmMessage =
  | {
      id: string
      role: 'system'
      content: Array<{ type: 'text'; text: string }>
      source: { kind: 'system-prompt' }
    }
  | {
      id: string
      role: 'user'
      content: Array<{ type: 'text'; text: string }>
      source: { kind: string; form?: string; summary?: string; rpcId?: string }
    }
  | {
      id: string
      role: 'assistant'
      content: DshLlmContentBlock[]
      source: {
        kind: 'model'
        provider: string
        model: string
        replayState?: unknown
      }
    }
  | {
      id: string
      role: 'tool'
      toolCallId: string
      isError?: boolean
      content: Array<{ type: 'text'; text: string }>
      source: { kind: 'tool'; callId: string }
    }

export interface DshLlmStreamOptions extends DshLlmCallConfig {
  messages: DshLlmMessage[]
  tools?: DshLlmToolSchema[]
  system?: string
  signal?: AbortSignal
  sessionId?: string
  purpose?: string
  toolHistory?: unknown
}

export interface DshLlmUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  reasoningTokens?: number
}

export type DshLlmStreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: DshLlmContentBlock }
  | { type: 'usage'; usage: DshLlmUsage }
  | {
      type: 'finish'
      reason: {
        kind: 'stop' | 'tool-calls' | 'max-tokens' | 'error' | 'aborted'
        failure?: { message?: string; code?: string }
      }
      replayState?: unknown
    }

export interface DshPreparedCall {
  config: DshLlmCallConfig
  context?: { contextWindow: number }
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmStreamChunk>
}

export interface DshLlmAdapter {
  providerInfo(provider: string): DshProviderMeta
  providerRetryPolicy(provider: string): unknown
  imageRequestPricing(provider: string, model: string): unknown
  imageRequestTarget(
    provider: string,
    model: string,
    image: { width: number; height: number; bytes: number },
  ): { width: number; height: number; maxBytes: number }
  listModels(provider: string): Promise<DshModelCatalogItem[]>
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<DshModelInfo>
  prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    model: DshModelInfo
    stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmStreamChunk>
  }>
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmStreamChunk>
}

export type DshAdapterRegistrationHandle = (() => void) & {
  replace?(providers: string[]): void
}

export interface DshLlmService {
  listProviders(): DshProviderMeta[]
  listModels(provider: string): Promise<DshModelCatalogItem[]>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<DshModelInfo>
  prepareCall?(config: DshLlmCallConfig, signal?: AbortSignal): Promise<DshPreparedCall>
  stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmStreamChunk>
  registerAdapter?(providers: string[], adapter: DshLlmAdapter): DshAdapterRegistrationHandle
}

export interface DshAgentDefaultModelService {
  currentSelection(): {
    provider: string
    model: string
    reasoningEffort?: string
  }
}

export interface DshWorkspaceEntity {
  id: string
  path: string
  title: string
}

export interface DshWorkspaceRegistryService {
  list(): DshWorkspaceEntity[]
}

export interface DshWorkingDirectoryService {
  defaultDirectory?: string
  get?(session: unknown): string
}

export interface DshConnectionService {
  trustedHosts?: unknown
}

export interface DshWebServerService {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (
      request: import('node:http').IncomingMessage,
      response: import('node:http').ServerResponse,
    ) => void | Promise<void>
  }): () => void
}

export interface DshSessionLike {
  id: string
  header?: { cwd?: string; origin?: string }
}

export interface DshAgentLike {
  id?: string
  session: DshSessionLike
  model?: {
    current(): DshLlmCallConfig | undefined
  }
  inject?(message: DshLlmMessage): void
}

export interface DshCommandInvocation {
  commandId: string
  agent: DshAgentLike
  rawInput: string
  attachments: unknown[]
  signal: AbortSignal
}

export type DshCommandResult =
  | { kind: 'success'; text?: string }
  | { kind: 'error'; text: string }

export interface DshCommandsService {
  register(definition: {
    name: string
    description: string
    input?: { hint: string; attachments?: boolean }
    handler: (invocation: DshCommandInvocation) => Promise<DshCommandResult> | DshCommandResult
  }): () => void
}

export interface DshToolExecContext {
  agent?: DshAgentLike
  callId?: string
  signal?: AbortSignal
  concludeTurn?: () => void
}

export interface DshToolPreExecuteExec {
  name: string
  arguments?: unknown
  agent?: DshAgentLike
  callId?: string
  signal?: AbortSignal
}

export interface DshToolResolveContext {
  agent?: DshAgentLike
  modelSelection?: DshLlmCallConfig
  signal?: AbortSignal
}

export interface DshToolRegistrationOptions {
  when?: (context: DshToolResolveContext) => boolean | Promise<boolean>
}

export interface DshToolsService {
  register(
    definition: {
      name: string
      description: string
      parameters: Record<string, unknown>
      output: {
        schema: Record<string, unknown>
        render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
      }
      execute: (args: unknown, exec?: DshToolExecContext) => Promise<unknown>
      presentCall?: (args: unknown) => unknown
      presentResult?: (args: unknown, result: unknown) => unknown
    },
    options?: DshToolRegistrationOptions,
  ): () => void
}

export interface DshUserQuestionsService {
  ask(request: {
    questions: Array<{
      id: string
      header?: string
      question: string
      detail?: string
      options?: Array<{ label: string; description?: string }>
      intent?: Record<string, unknown>
    }>
    agent?: DshAgentLike
    signal?: AbortSignal
  }): Promise<{
    answers: Array<{
      id: string
      selected: string[]
      custom?: string
    }>
  }>
}

export interface DshContext {
  llm: DshLlmService
  logger?: DshLogger
  effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }): () => void
  inject(deps: string[], callback: (child: DshContext) => void): () => void
  get(name: 'agentDefaultModel'): DshAgentDefaultModelService | undefined
  get(name: 'workspaceRegistry'): DshWorkspaceRegistryService | undefined
  get(name: 'workingDirectory'): DshWorkingDirectoryService | undefined
  get(name: 'connection'): DshConnectionService | undefined
  get(name: 'webServer'): DshWebServerService | undefined
  get(name: 'commands'): DshCommandsService | undefined
  get(name: 'tools'): DshToolsService | undefined
  get(name: 'userQuestions'): DshUserQuestionsService | undefined
  get(name: string): unknown
  webServer?: DshWebServerService
  commands?: DshCommandsService
  tools?: DshToolsService
}
