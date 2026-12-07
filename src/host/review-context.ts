import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ToolCallRecord } from '../shared/types.js'
import type { DshLlmContentBlock, DshLlmMessage } from './dsh-types.js'
import { resolveSafePath } from './workspace-tools.js'

const execFileAsync = promisify(execFile)

const DEFAULT_DIFF_MAX_BYTES = 14_000
const DEFAULT_GIT_TIMEOUT_MS = 5_000
const UNTRACKED_PREVIEW_MAX_BYTES = 2_400
const MAX_UNTRACKED_PREVIEWS = 4
const MAX_DIGEST_COMMANDS = 6
const MAX_DIGEST_EXECUTOR_CHARS = 6_000

const MUTATION_TOOL_NAMES = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'write_file',
  'edit_file',
  'delete_file',
  'delete',
])

const COMMAND_TOOL_NAMES = new Set(['run_command', 'bash', 'pwsh', 'terminal_open'])

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  const sliced = buf.subarray(0, maxBytes).toString('utf8')
  return `${sliced}\n\n... [truncated at ${maxBytes} bytes]`
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096)
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

function readBoundedFilePreview(workspaceRoot: string, relPath: string): string | undefined {
  try {
    const { abs, rel } = resolveSafePath(workspaceRoot, relPath)
    if (!existsSync(abs)) return undefined
    const st = statSync(abs)
    if (!st.isFile() || st.size === 0) return undefined
    const raw = readFileSync(abs)
    if (isBinaryBuffer(raw)) return `(binary file: ${rel}, ${st.size} bytes)`
    const text = raw.toString('utf8')
    return truncateUtf8(text, UNTRACKED_PREVIEW_MAX_BYTES)
  } catch {
    return undefined
  }
}

async function runGit(
  cwd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      signal,
      windowsHide: true,
    })
    return { ok: true, stdout: stdout.trimEnd() }
  } catch {
    return { ok: false, stdout: '' }
  }
}

/**
 * Capture a bounded live git diff snapshot (`status --short`, `diff --stat`, `diff`,
 * plus bounded previews for untracked/non-git modified files) for diff-first review.
 * Never throws on non-git directories or missing git binaries.
 */
export async function captureGitDiffSnapshot(
  cwd?: string,
  opts?: {
    signal?: AbortSignal
    modifiedFiles?: readonly string[]
    maxBytes?: number
    timeoutMs?: number
  },
): Promise<string | undefined> {
  if (!cwd || !existsSync(cwd)) return undefined
  const maxBytes = opts?.maxBytes ?? DEFAULT_DIFF_MAX_BYTES
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS

  const statusRes = await runGit(cwd, ['status', '--short', '--branch'], timeoutMs, opts?.signal)
  const sections: string[] = []

  if (statusRes.ok) {
    const statusLines = statusRes.stdout
      .split(/\r?\n/)
      .map(l => l.trimEnd())
      .filter(Boolean)
    if (statusLines.length > 0) {
      sections.push(`### Git Status\n\`\`\`text\n${statusLines.join('\n')}\n\`\`\``)
    }

    const [unstagedStat, stagedStat, unstagedDiff, stagedDiff] = await Promise.all([
      runGit(cwd, ['diff', '--stat'], timeoutMs, opts?.signal),
      runGit(cwd, ['diff', '--cached', '--stat'], timeoutMs, opts?.signal),
      runGit(cwd, ['diff', '--no-color'], timeoutMs, opts?.signal),
      runGit(cwd, ['diff', '--cached', '--no-color'], timeoutMs, opts?.signal),
    ])

    const statParts = [stagedStat.stdout, unstagedStat.stdout].filter(Boolean)
    if (statParts.length > 0) {
      sections.push(`### Diff Stat\n\`\`\`text\n${statParts.join('\n')}\n\`\`\``)
    }

    const diffParts = [stagedDiff.stdout, unstagedDiff.stdout].filter(Boolean)
    if (diffParts.length > 0) {
      sections.push(`### Unified Diff\n\`\`\`diff\n${diffParts.join('\n')}\n\`\`\``)
    }

    const untracked = statusLines
      .filter(line => line.startsWith('?? '))
      .map(line => line.slice(3).trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean)
    const previewTargets = [...new Set([...untracked, ...(opts?.modifiedFiles ?? [])])].slice(
      0,
      MAX_UNTRACKED_PREVIEWS,
    )
    const untrackedOnly = previewTargets.filter(
      rel => untracked.includes(rel) || (!diffParts.join('\n').includes(rel) && existsSync(path.resolve(cwd, rel))),
    )
    if (untrackedOnly.length > 0 && untracked.length > 0) {
      const previews: string[] = []
      for (const rel of untracked.slice(0, MAX_UNTRACKED_PREVIEWS)) {
        const content = readBoundedFilePreview(cwd, rel)
        if (content) {
          previews.push(`#### New/Untracked File: ${rel}\n\`\`\`text\n${content}\n\`\`\``)
        }
      }
      if (previews.length > 0) {
        sections.push(previews.join('\n\n'))
      }
    }
  } else if (opts?.modifiedFiles && opts.modifiedFiles.length > 0) {
    const previews: string[] = []
    for (const rel of opts.modifiedFiles.slice(0, MAX_UNTRACKED_PREVIEWS)) {
      const content = readBoundedFilePreview(cwd, rel)
      if (content) {
        previews.push(`#### Modified File Preview: ${rel}\n\`\`\`text\n${content}\n\`\`\``)
      }
    }
    if (previews.length > 0) {
      sections.push(previews.join('\n\n'))
    }
  }

  if (sections.length === 0) return undefined
  return truncateUtf8(sections.join('\n\n'), maxBytes)
}

/**
 * Distill file mutations and command verification outputs from Executor tool calls
 * so Reviewer / Final Spot-Check sees concrete verification evidence without raw read noise.
 */
export function buildExecutorVerificationDigest(toolCalls: readonly ToolCallRecord[]): string | undefined {
  const editedPaths: string[] = []
  const cmdSummaries: string[] = []

  for (const tc of toolCalls) {
    if (MUTATION_TOOL_NAMES.has(tc.name)) {
      const pathArg =
        typeof tc.args.path === 'string'
          ? tc.args.path
          : typeof tc.args.file_path === 'string'
            ? tc.args.file_path
            : undefined
      editedPaths.push(`${tc.name}${pathArg ? `(${pathArg})` : ''} [${tc.status}]`)
      continue
    }
    if (COMMAND_TOOL_NAMES.has(tc.name)) {
      const cmdStr =
        typeof tc.args.command === 'string' ? tc.args.command.trim() : tc.argsPreview
      const dur = tc.durationMs !== undefined ? ` · ${tc.durationMs}ms` : ''
      const rawOut = (tc.output ?? tc.outputPreview ?? '').trim()
      const boundedOut =
        rawOut.length > 800 ? `${rawOut.slice(0, 797)}...` : rawOut
      cmdSummaries.push(
        [
          `- \`${cmdStr}\` -> **${tc.status}**${dur}`,
          boundedOut ? `  \`\`\`text\n  ${boundedOut.replace(/\n/g, '\n  ')}\n  \`\`\`` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      )
    }
  }

  if (editedPaths.length === 0 && cmdSummaries.length === 0) {
    return undefined
  }

  const parts: string[] = []
  if (editedPaths.length > 0) {
    parts.push(`Mutation tool calls: ${editedPaths.join(', ')}`)
  }
  if (cmdSummaries.length > 0) {
    parts.push(`Verification commands:\n${cmdSummaries.slice(-MAX_DIGEST_COMMANDS).join('\n')}`)
  }
  return parts.join('\n\n')
}

function tryParseArgs(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore malformed JSON arguments.
  }
  return undefined
}

function isReviewTransitionNotice(msg: DshLlmMessage, handoffSourceKind: string): boolean {
  if (msg.role !== 'user' || msg.source.kind !== handoffSourceKind) return false
  const text = msg.content.map(c => c.text).join('\n')
  return (
    text.includes('takes over in') ||
    text.includes('Final Spot-Check') ||
    text.includes('Independent Review') ||
    text.includes('orchestrator_submit_review')
  ) && !text.includes('[Orchestrator Reminder]')
}

function findLastHumanIndex(messages: readonly DshLlmMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg.role === 'user' && msg.source.kind === 'user') {
      return i
    }
  }
  return -1
}

function findLatestReviewBoundary(
  messages: readonly DshLlmMessage[],
  afterIdx: number,
  handoffSourceKind: string,
): number {
  const toolNameById = new Map<string, string>()
  let boundary = -1

  for (let i = afterIdx + 1; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          toolNameById.set(block.id, block.name)
        }
      }
      continue
    }

    if (isReviewTransitionNotice(msg, handoffSourceKind)) {
      boundary = i
      continue
    }

    if (msg.role === 'tool') {
      const toolName = toolNameById.get(msg.toolCallId)
      if (toolName === 'orchestrator_request_final_review') {
        boundary = i
      } else if (toolName === 'orchestrator_complete_without_review') {
        const text = msg.content.map(c => c.text).join('\n')
        if (text.includes('reviewing') || text.includes('Guardrail') || text.includes('guardrail')) {
          boundary = i
        }
      }
    }
  }

  return boundary
}

function synthesizeSpanDigest(
  span: readonly DshLlmMessage[],
  params: {
    planText?: string
    modifiedFiles?: readonly string[]
    reviewReason?: string
    diffSnapshot?: string
  },
): string {
  let extractedPlan = params.planText?.trim()
  const priorReviews: string[] = []
  const touchedFiles = new Set<string>(params.modifiedFiles ?? [])
  const cmdRecords: string[] = []
  let lastExecutorText = ''
  const toolCallsById = new Map<string, { name: string; args?: Record<string, unknown> }>()

  for (const msg of span) {
    if (msg.role === 'assistant') {
      const textParts: string[] = []
      for (const block of msg.content) {
        if (block.type === 'text' && block.text.trim()) {
          textParts.push(block.text.trim())
        } else if (block.type === 'tool-call') {
          const parsed = tryParseArgs(block.arguments)
          toolCallsById.set(block.id, { name: block.name, args: parsed })

          if (block.name === 'orchestrator_exit_plan_mode' && typeof parsed?.plan === 'string' && parsed.plan.trim()) {
            extractedPlan = parsed.plan.trim()
          }
          if (block.name === 'orchestrator_submit_review' && parsed) {
            const v = typeof parsed.verdict === 'string' ? parsed.verdict : 'REVIEW'
            const s = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
            priorReviews.push(`- ${v}${s ? `: ${s}` : ''}`)
          }
          if (MUTATION_TOOL_NAMES.has(block.name) && parsed) {
            const file =
              (typeof parsed.path === 'string' && parsed.path.trim()) ||
              (typeof parsed.file_path === 'string' && parsed.file_path.trim()) ||
              (typeof parsed.target_file === 'string' && parsed.target_file.trim())
            if (file) touchedFiles.add(file)
          }
        }
      }
      if (textParts.length > 0) {
        lastExecutorText = textParts.join('\n')
      }
      continue
    }

    if (msg.role === 'tool') {
      const meta = toolCallsById.get(msg.toolCallId)
      if (!meta) continue
      if (COMMAND_TOOL_NAMES.has(meta.name)) {
        const cmd =
          typeof meta.args?.command === 'string' ? meta.args.command.trim() : meta.name
        const out = msg.content
          .map(c => c.text)
          .join('\n')
          .trim()
        const cappedOut = out.length > 500 ? `${out.slice(0, 497)}...` : out
        cmdRecords.push(
          [
            `- \`${cmd}\` (${msg.isError ? 'error' : 'ok'})`,
            cappedOut ? `  \`\`\`text\n  ${cappedOut.replace(/\n/g, '\n  ')}\n  \`\`\`` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        )
      }
    }
  }

  const lines: string[] = [
    `[Orchestrator Diff-First Digest — ${span.length} intermediate planning/execution messages compacted; read-only workspace tools remain available if you need full file contents.]`,
  ]

  if (params.reviewReason) {
    lines.push(`**Review Trigger:** ${params.reviewReason}`)
  }
  if (extractedPlan) {
    const planPreview =
      extractedPlan.length > 3500 ? `${extractedPlan.slice(0, 3497)}...` : extractedPlan
    lines.push(`### Approved Plan\n${planPreview}`)
  }
  if (touchedFiles.size > 0) {
    lines.push(`### Modified Files\n${[...touchedFiles].sort().map(f => `- \`${f}\``).join('\n')}`)
  }
  if (cmdRecords.length > 0) {
    lines.push(`### Verification Commands Run\n${cmdRecords.slice(-MAX_DIGEST_COMMANDS).join('\n')}`)
  }
  if (priorReviews.length > 0) {
    lines.push(`### Prior Review Decisions\n${priorReviews.join('\n')}`)
  }
  if (params.diffSnapshot) {
    lines.push(`### Live Workspace Diff Snapshot\n${params.diffSnapshot}`)
  }
  if (lastExecutorText) {
    const cappedExec =
      lastExecutorText.length > MAX_DIGEST_EXECUTOR_CHARS
        ? `${lastExecutorText.slice(0, MAX_DIGEST_EXECUTOR_CHARS - 3)}...`
        : lastExecutorText
    lines.push(`### Executor Summary\n${cappedExec}`)
  }

  return lines.join('\n\n')
}

/**
 * Compact noisy intermediate Planner/Executor file-read and tool chatter before handing
 * off to Reviewer / Final Spot-Check, while strictly preserving `tool-call` <-> `tool`
 * message pairing and leaving all post-handoff review messages untouched.
 */
export function compactMessagesForReview(
  messages: readonly DshLlmMessage[],
  params: {
    planText?: string
    modifiedFiles?: readonly string[]
    reviewReason?: string
    diffSnapshot?: string
    handoffSourceKind?: string
  } = {},
): DshLlmMessage[] {
  if (messages.length === 0) return []
  const handoffSourceKind = params.handoffSourceKind ?? 'orchestrator-handoff'
  const humanIdx = findLastHumanIndex(messages)
  const boundaryIdx = findLatestReviewBoundary(messages, humanIdx, handoffSourceKind)

  if (boundaryIdx === -1) {
    return [...messages]
  }

  const boundaryMsg = messages[boundaryIdx]
  if (boundaryMsg.role === 'tool') {
    // Tool-triggered entry (e.g. `orchestrator_request_final_review` or guardrail block):
    // Find its immediately owning assistant message so `role: 'tool'` stays paired cleanly.
    let ownerIdx = -1
    for (let i = boundaryIdx - 1; i > humanIdx; i -= 1) {
      if (messages[i].role === 'assistant') {
        ownerIdx = i
        break
      }
      if (messages[i].role !== 'tool') break
    }

    if (ownerIdx === -1) {
      return [...messages]
    }

    const spanStart = humanIdx + 1
    if (ownerIdx - spanStart < 1) {
      return [...messages]
    }

    const suffixToolCallIds = new Set<string>()
    for (let i = boundaryIdx; i < messages.length; i += 1) {
      const m = messages[i]
      if (m.role !== 'tool') break
      suffixToolCallIds.add(m.toolCallId)
    }

    const ownerMsg = messages[ownerIdx] as Extract<DshLlmMessage, { role: 'assistant' }>
    const keptToolCalls: DshLlmContentBlock[] = ownerMsg.content.filter(
      b => b.type === 'tool-call' && suffixToolCallIds.has(b.id),
    )
    if (keptToolCalls.length === 0) {
      return [...messages]
    }

    const digest = synthesizeSpanDigest(messages.slice(spanStart, ownerIdx), params)
    const patchedOwner: Extract<DshLlmMessage, { role: 'assistant' }> = {
      ...ownerMsg,
      content: [{ type: 'text', text: digest }, ...keptToolCalls],
    }

    return [
      ...messages.slice(0, spanStart),
      patchedOwner,
      ...messages.slice(boundaryIdx),
    ]
  }

  // Notice-triggered entry (`role === 'user'`): compact `[humanIdx + 1 .. boundaryIdx - 1]`.
  const spanStart = humanIdx + 1
  const span = messages.slice(spanStart, boundaryIdx)
  if (span.length < 2) {
    return [...messages]
  }

  const digest = synthesizeSpanDigest(span, params)
  const digestMsg: Extract<DshLlmMessage, { role: 'assistant' }> = {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text: digest }],
    source: {
      kind: 'model',
      provider: 'orchestrator',
      model: 'diff-first-digest',
    },
  }

  return [
    ...messages.slice(0, spanStart),
    digestMsg,
    ...messages.slice(boundaryIdx),
  ]
}
