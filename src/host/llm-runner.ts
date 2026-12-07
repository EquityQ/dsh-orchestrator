import { randomUUID } from 'node:crypto'
import { addUsage, createEmptyUsage } from '../shared/defaults.js'
import type { TokenUsage, ToolCallRecord } from '../shared/types.js'
import type { ResolvedModelRoute } from './catalog.js'
import type {
  DshContext,
  DshLlmCallConfig,
  DshLlmContentBlock,
  DshLlmMessage,
  DshLlmStreamChunk,
  DshLlmStreamOptions,
  DshLlmToolSchema,
} from './dsh-types.js'
import type { ToolAccessTier, WorkspaceToolKit } from './workspace-tools.js'

const DELTA_FLUSH_INTERVAL_MS = 40
const PREVIEW_MAX_CHARS = 280
const TOOL_OUTPUT_FULL_MAX_CHARS = 24_000

export interface AgenticStageInput {
  ctx: DshContext
  runId: string
  stageId: string
  route: ResolvedModelRoute
  systemPrompt: string
  userPrompt: string
  toolKit: WorkspaceToolKit
  toolTier: ToolAccessTier
  maxSteps: number
  signal: AbortSignal
  onDelta: (channel: 'reasoning' | 'output', delta: string) => void
  onToolStart: (toolCall: ToolCallRecord) => void
  onToolFinish: (toolCall: ToolCallRecord) => void
  onUsage?: (usage: TokenUsage) => void
}

export interface AgenticStageResult {
  reasoningText: string
  outputText: string
  toolCalls: ToolCallRecord[]
  usage: TokenUsage
  stepsCount: number
}

interface PartialBlockState {
  blockType: 'text' | 'reasoning' | 'tool-call'
  text: string
  streamedLen: number
  toolCallId?: string
  toolCallName?: string
  toolCallArguments: string
  block?: DshLlmContentBlock
}

function makeAbortError(message = 'Stage aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message === 'The operation was aborted')
}

function truncatePreview(text: string, maxChars = PREVIEW_MAX_CHARS): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, maxChars - 3)}...`
}

function formatArgsPreview(toolName: string, args: Record<string, unknown>): string {
  const priorityKeys = ['path', 'pattern', 'query', 'command', 'action', 'cwd']
  for (const key of priorityKeys) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      return `${toolName}(${truncatePreview(val, 140)})`
    }
  }
  const serialized = JSON.stringify(args)
  return `${toolName}(${truncatePreview(serialized, 140)})`
}

function parseToolArguments(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, args: {} }
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> }
    }
    return { ok: false, error: 'Tool arguments must be a JSON object' }
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

class DeltaBatcher {
  private reasoningBuf = ''
  private outputBuf = ''
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly emit: (channel: 'reasoning' | 'output', delta: string) => void

  constructor(emit: (channel: 'reasoning' | 'output', delta: string) => void) {
    this.emit = emit
  }

  push(channel: 'reasoning' | 'output', text: string): void {
    if (!text) return
    if (channel === 'reasoning') this.reasoningBuf += text
    else this.outputBuf += text
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), DELTA_FLUSH_INTERVAL_MS)
      this.timer.unref?.()
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.reasoningBuf) {
      const chunk = this.reasoningBuf
      this.reasoningBuf = ''
      this.emit('reasoning', chunk)
    }
    if (this.outputBuf) {
      const chunk = this.outputBuf
      this.outputBuf = ''
      this.emit('output', chunk)
    }
  }
}

async function openPreparedStream(
  ctx: DshContext,
  route: ResolvedModelRoute,
  messages: DshLlmMessage[],
  tools: DshLlmToolSchema[],
  signal: AbortSignal,
  sessionId: string,
  purpose: string,
): Promise<AsyncIterable<DshLlmStreamChunk>> {
  const baseConfig: DshLlmCallConfig = {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
  }

  if (typeof ctx.llm.prepareCall === 'function') {
    const prepared = await ctx.llm.prepareCall(baseConfig, signal)
    signal.throwIfAborted()
    const streamOpts: DshLlmStreamOptions = {
      ...prepared.config,
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      sessionId,
      purpose,
      signal,
    }
    return prepared.stream(streamOpts)
  }

  const fallbackOpts: DshLlmStreamOptions = {
    ...baseConfig,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    sessionId,
    purpose,
    signal,
  }
  return ctx.llm.stream(fallbackOpts)
}

/**
 * Execute one orchestration stage with DSH's native `ctx.llm` stream protocol
 * and an optional multi-step ReAct tool loop.
 */
export async function runAgenticStage(input: AgenticStageInput): Promise<AgenticStageResult> {
  const {
    ctx,
    runId,
    route,
    systemPrompt,
    userPrompt,
    toolKit,
    toolTier,
    maxSteps,
    signal,
    onDelta,
    onToolStart,
    onToolFinish,
    onUsage,
  } = input

  const messages: DshLlmMessage[] = [
    {
      id: randomUUID(),
      role: 'system',
      content: [{ type: 'text', text: systemPrompt }],
      source: { kind: 'system-prompt' },
    },
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: userPrompt }],
      source: { kind: 'user' },
    },
  ]

  const allToolCalls: ToolCallRecord[] = []
  let totalUsage = createEmptyUsage()
  let fullReasoning = ''
  let fullOutput = ''
  let stepsCount = 0

  const tools = toolKit.getToolSchemas(toolTier)
  const batcher = new DeltaBatcher((channel, delta) => {
    if (channel === 'reasoning') fullReasoning += delta
    else fullOutput += delta
    onDelta(channel, delta)
  })

  // Allow up to maxSteps tool steps + 1 wrap-up step if maxSteps ended with tool calls
  for (let step = 1; step <= maxSteps + 1; step += 1) {
    if (signal.aborted) throw makeAbortError()
    const isWrapUpStep = step > maxSteps
    const stepTools = isWrapUpStep ? [] : tools
    stepsCount += 1

    const hadPriorReasoning = fullReasoning.length > 0
    const hadPriorOutput = fullOutput.length > 0
    let insertedReasoningSep = false
    let insertedOutputSep = false

    const emitStepDelta = (channel: 'reasoning' | 'output', text: string): void => {
      if (!text) return
      if (channel === 'reasoning') {
        if (hadPriorReasoning && !insertedReasoningSep) {
          insertedReasoningSep = true
          batcher.push('reasoning', '\n\n')
        }
        batcher.push('reasoning', text)
      } else {
        if (hadPriorOutput && !insertedOutputSep) {
          insertedOutputSep = true
          batcher.push('output', '\n\n')
        }
        batcher.push('output', text)
      }
    }

    const partials = new Map<number, PartialBlockState>()
    const order: number[] = []
    let finishReason:
      | { kind: 'stop' | 'tool-calls' | 'max-tokens' | 'error' | 'aborted'; failure?: { message?: string; code?: string } }
      | undefined
    let replayState: unknown

    const ensurePartial = (
      index: number,
      blockType: 'text' | 'reasoning' | 'tool-call',
    ): PartialBlockState => {
      let existing = partials.get(index)
      if (!existing) {
        existing = {
          blockType,
          text: '',
          streamedLen: 0,
          toolCallArguments: '',
        }
        partials.set(index, existing)
        order.push(index)
      }
      return existing
    }

    const stream = await openPreparedStream(
      ctx,
      route,
      messages,
      stepTools,
      signal,
      `orch:${runId}`,
      'dsh-orchestrator',
    )

    for await (const chunk of stream) {
      if (signal.aborted) {
        batcher.flush()
        throw makeAbortError()
      }

      switch (chunk.type) {
        case 'block-start':
          ensurePartial(chunk.index, chunk.blockType)
          break
        case 'reasoning-delta': {
          const p = ensurePartial(chunk.index, 'reasoning')
          if (!p.block) {
            p.text += chunk.text
            p.streamedLen += chunk.text.length
            emitStepDelta('reasoning', chunk.text)
          }
          break
        }
        case 'text-delta': {
          const p = ensurePartial(chunk.index, 'text')
          if (!p.block) {
            p.text += chunk.text
            p.streamedLen += chunk.text.length
            emitStepDelta('output', chunk.text)
          }
          break
        }
        case 'tool-call-delta': {
          const p = ensurePartial(chunk.index, 'tool-call')
          if (!p.block) {
            p.toolCallId = chunk.id
            if (chunk.name) p.toolCallName = chunk.name
            p.toolCallArguments += chunk.argumentsDelta
          }
          break
        }
        case 'block-end': {
          const p = ensurePartial(chunk.index, chunk.block.type)
          p.block = chunk.block
          if (chunk.block.type === 'reasoning' && chunk.block.text.length > p.streamedLen) {
            emitStepDelta('reasoning', chunk.block.text.slice(p.streamedLen))
            p.streamedLen = chunk.block.text.length
          } else if (chunk.block.type === 'text' && chunk.block.text.length > p.streamedLen) {
            emitStepDelta('output', chunk.block.text.slice(p.streamedLen))
            p.streamedLen = chunk.block.text.length
          }
          break
        }
        case 'usage':
          totalUsage = addUsage(totalUsage, chunk.usage)
          onUsage?.(totalUsage)
          break
        case 'finish':
          finishReason = chunk.reason
          replayState = chunk.replayState
          break
      }
    }

    batcher.flush()

    if (signal.aborted || finishReason?.kind === 'aborted') {
      throw makeAbortError(finishReason?.failure?.message || 'LLM call aborted')
    }
    if (finishReason?.kind === 'error') {
      const code = finishReason.failure?.code ? `[${finishReason.failure.code}] ` : ''
      throw new Error(`${code}${finishReason.failure?.message || 'LLM adapter returned an error'}`)
    }

    const assembledBlocks: DshLlmContentBlock[] = order.map(index => {
      const p = partials.get(index)!
      if (p.block) return p.block
      if (p.blockType === 'reasoning') return { type: 'reasoning', text: p.text }
      if (p.blockType === 'text') return { type: 'text', text: p.text }
      return {
        type: 'tool-call',
        id: p.toolCallId ?? `call-${step}-${index}`,
        name: p.toolCallName ?? '',
        arguments: p.toolCallArguments,
      }
    })

    // Match DSH BlockAssembler: drop incomplete tool calls on max-tokens truncation.
    const keptBlocks =
      finishReason?.kind === 'max-tokens'
        ? assembledBlocks.filter(b => b.type !== 'tool-call')
        : assembledBlocks

    messages.push({
      id: randomUUID(),
      role: 'assistant',
      content: keptBlocks,
      source: {
        kind: 'model',
        provider: route.provider,
        model: route.model,
        ...(replayState !== undefined ? { replayState } : {}),
      },
    })

    const toolCalls = keptBlocks.filter(
      (b): b is Extract<DshLlmContentBlock, { type: 'tool-call' }> => b.type === 'tool-call',
    )

    if (toolCalls.length === 0 || isWrapUpStep) {
      break
    }

    // Strict DSH pairing invariant: every tool-call must immediately get a matching role: "tool" result.
    if (step === maxSteps) {
      for (const tc of toolCalls) {
        messages.push({
          id: randomUUID(),
          role: 'tool',
          toolCallId: tc.id,
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Maximum tool step budget reached for this stage. Do not invoke any more tools; produce your final structured deliverable now.',
            },
          ],
          source: { kind: 'tool', callId: tc.id },
        })
      }
      continue
    }

    for (const tc of toolCalls) {
      if (signal.aborted) throw makeAbortError()
      const parsed = parseToolArguments(tc.arguments)
      const startedAt = Date.now()
      const callId = tc.id || randomUUID()

      if (!parsed.ok) {
        const errRecord: ToolCallRecord = {
          id: callId,
          name: tc.name || 'unknown',
          argsPreview: `${tc.name || 'unknown'}(invalid JSON)`,
          args: {},
          status: 'error',
          outputPreview: parsed.error,
          output: parsed.error,
          startedAt,
          finishedAt: Date.now(),
          durationMs: 0,
        }
        allToolCalls.push(errRecord)
        onToolStart(errRecord)
        onToolFinish(errRecord)
        messages.push({
          id: randomUUID(),
          role: 'tool',
          toolCallId: callId,
          isError: true,
          content: [{ type: 'text', text: parsed.error }],
          source: { kind: 'tool', callId },
        })
        continue
      }

      const record: ToolCallRecord = {
        id: callId,
        name: tc.name,
        argsPreview: formatArgsPreview(tc.name, parsed.args),
        args: parsed.args,
        status: 'running',
        startedAt,
      }
      allToolCalls.push(record)
      onToolStart({ ...record })

      const res = await toolKit.executeTool(toolTier, tc.name, parsed.args, signal)
      const finishedAt = Date.now()
      record.status = res.isError ? 'error' : 'success'
      record.finishedAt = finishedAt
      record.durationMs = Math.max(0, finishedAt - startedAt)
      record.output =
        res.output.length > TOOL_OUTPUT_FULL_MAX_CHARS
          ? `${res.output.slice(0, TOOL_OUTPUT_FULL_MAX_CHARS)}\n\n[truncated]`
          : res.output
      record.outputPreview = truncatePreview(res.output, 220)

      onToolFinish({ ...record })

      messages.push({
        id: randomUUID(),
        role: 'tool',
        toolCallId: callId,
        isError: res.isError,
        content: [{ type: 'text', text: res.output }],
        source: { kind: 'tool', callId },
      })
    }
  }

  return {
    reasoningText: fullReasoning,
    outputText: fullOutput,
    toolCalls: allToolCalls,
    usage: totalUsage,
    stepsCount,
  }
}
