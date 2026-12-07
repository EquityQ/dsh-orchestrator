import { DEFAULT_SETTINGS } from '../shared/defaults.js'
import { resolveEffectiveRolePrompt } from '../shared/prompt-templates.js'
import type {
  OrchestrationMode,
  OrchestratorSettings,
  ParsedPlan,
  ParsedReview,
  PlanStep,
  ReviewContextMode,
  ReviewDimension,
  ReviewFinding,
  ReviewVerdict,
  StageRole,
  ThreeLayerReviewPolicy,
  TwoLayerFinalReviewMode,
} from '../shared/types.js'

export interface PromptBuildInput {
  role: StageRole
  stageKind?: 'plan' | 'execute' | 'review' | 'final_review'
  mode: OrchestrationMode
  round: number
  maxRounds: number
  userPrompt: string
  workspacePath?: string
  hasTools: boolean
  reviewerCanRunCommands: boolean
  twoLayerFinalReview?: TwoLayerFinalReviewMode
  threeLayerReviewPolicy?: ThreeLayerReviewPolicy
  reviewContextMode?: ReviewContextMode
  diffSnapshot?: string
  verificationDigest?: string
  finalReviewReason?: string
  planText?: string
  executorText?: string
  modifiedFiles?: string[]
  previousReview?: ParsedReview
  previousReviewText?: string
  userFeedback?: string
  replanReason?: string
  promptTemplateId?: string
  rolePrompts?: OrchestratorSettings['rolePrompts']
  promptOverride?: string
}

const LANGUAGE_RULE =
  'Respond in the same natural language as the user task (e.g. reply in Chinese if the task is written in Chinese, or English if in English). Keep code identifiers, file paths, and JSON keys exact.'

export function buildStagePrompts(input: PromptBuildInput): {
  systemPrompt: string
  userMessage: string
} {
  const roleInstruction = resolveEffectiveRolePrompt(
    {
      promptTemplateId: input.promptTemplateId ?? DEFAULT_SETTINGS.promptTemplateId,
      rolePrompts: input.rolePrompts ?? {},
      promptOverrides: input.promptOverride ? { [input.role]: input.promptOverride } : {},
    },
    input.role,
    input.promptTemplateId,
  )

  const workspaceNotice = input.workspacePath
    ? `Workspace root: ${input.workspacePath}`
    : 'No workspace directory is attached; operate purely by reasoning and structured synthesis.'

  if (input.stageKind === 'final_review') {
    const verifyTools = !input.hasTools
      ? 'No workspace tools are available; spot-check the Executor report rigorously against your approved plan and acceptance criteria.'
      : input.reviewerCanRunCommands
        ? 'Read-only inspection tools PLUS `run_command` are available to independently verify builds/tests. Never modify files.'
        : 'Read-only inspection tools (`list_directory`, `read_file`, `search_files`, `grep_search`, `git_inspect`) are available. Spot-check changed files against your approved plan without modifying files.'

    const systemPrompt = [
      'You are the Thinking & Planning Layer (Layer 1: Planner — Final Spot-Check) inside DeepSeek Harness Orchestrator.',
      roleInstruction,
      '',
      '## Runtime Protocol & Output Contract',
      workspaceNotice,
      verifyTools,
      'You originally designed the plan for this task. Spot-check Executor deliverables for completeness, plan adherence, regression risks, and verification evidence.',
      LANGUAGE_RULE,
      '',
      '- Provide a concise verification summary in Markdown.',
      '- At the very end of your response, append a fenced JSON block tagged ```orchestrator-review with the exact shape:',
      '```orchestrator-review',
      '{',
      '  "verdict": "APPROVE",',
      '  "score": 92,',
      '  "summary": "Concise final spot-check summary",',
      '  "dimensions": [',
      '    { "name": "Plan Adherence", "score": 95, "note": "All steps satisfied" },',
      '    { "name": "Verification", "score": 90, "note": "Checks observed" }',
      '  ],',
      '  "findings": [],',
      '  "revisionInstructions": "Concrete fix instructions if verdict is not APPROVE"',
      '}',
      '```',
    ].join('\n')

    const modifiedSection =
      input.modifiedFiles && input.modifiedFiles.length > 0
        ? `## Modified Files Recorded\n${input.modifiedFiles.map(f => `- ${f}`).join('\n')}`
        : '## Modified Files Recorded\n(none recorded by orchestrator tools)'

    const executorReport =
      input.executorText && input.reviewContextMode === 'diff-first' && input.executorText.length > 6000
        ? `${input.executorText.slice(0, 5997)}...`
        : input.executorText

    const userMessage = [
      `## Original User Task\n${input.userPrompt}`,
      input.finalReviewReason ? `## Final Spot-Check Trigger\n${input.finalReviewReason}` : '',
      input.planText ? `## Your Approved Plan\n${input.planText}` : '',
      modifiedSection,
      input.diffSnapshot ? `## Live Git Diff Snapshot\n${input.diffSnapshot}` : '',
      input.verificationDigest ? `## Executor Verification Evidence\n${input.verificationDigest}` : '',
      executorReport ? `## Executor Report (Round ${input.round})\n${executorReport}` : '',
      'Perform your read-only final spot-check now and issue a structured verdict.',
    ]
      .filter(Boolean)
      .join('\n\n')

    return { systemPrompt, userMessage }
  }

  if (input.role === 'planner') {
    const toolGuide = input.hasTools
      ? 'Read-only workspace tools are available (`list_directory`, `read_file`, `search_files`, `grep_search`, `git_inspect`). Inspect relevant files first so every path, symbol, and constraint in your plan is grounded in facts.'
      : 'No filesystem tools are available in this run. Design a clear, self-contained, directly actionable plan.'

    const systemPrompt = [
      'You are the Thinking & Planning Layer (Layer 1: Planner) inside DeepSeek Harness Orchestrator.',
      roleInstruction,
      '',
      '## Runtime Protocol & Output Contract',
      workspaceNotice,
      toolGuide,
      LANGUAGE_RULE,
      'Never fabricate tool outputs or claim files were modified.',
      '',
      '- First provide a clear, concise Markdown analysis and execution plan.',
      '- At the very end of your response, append a fenced JSON block tagged ```orchestrator-plan with the exact shape:',
      '```orchestrator-plan',
      '{',
      '  "summary": "1-2 sentence overview of the strategy",',
      '  "steps": [',
      '    { "id": "S1", "title": "Short step title", "detail": "Specific implementation instructions", "files": ["path/to/file"] }',
      '  ],',
      '  "acceptanceCriteria": ["Criterion 1", "Criterion 2"],',
      '  "risks": ["Potential risk and mitigation"]',
      '}',
      '```',
    ].join('\n')

    const extraContext: string[] = []
    if (input.replanReason) {
      extraContext.push(`## Re-Plan Trigger\n${input.replanReason}`)
    }
    if (input.previousReview) {
      extraContext.push(
        `## Previous Reviewer Feedback (Round ${input.round - 1})\nVerdict: ${input.previousReview.verdict}\nSummary: ${input.previousReview.summary}\n${input.previousReview.revisionInstructions ?? ''}`,
      )
    }
    if (input.userFeedback) {
      extraContext.push(`## Human Feedback on Prior Plan\n${input.userFeedback}`)
    }

    const userMessage = [
      `## Task\n${input.userPrompt}`,
      ...extraContext,
      '\nProduce a rigorous, actionable plan now.',
    ].join('\n\n')

    return { systemPrompt, userMessage }
  }

  if (input.role === 'executor') {
    const toolGuide = input.hasTools
      ? 'Full workspace tools are available (`list_directory`, `read_file`, `search_files`, `grep_search`, `git_inspect`, `write_file`, `edit_file`, `delete_file`, `run_command`). Implement the changes directly on disk and verify with builds/tests where relevant.'
      : 'No workspace tools are attached. Produce the complete, ready-to-use deliverable (code, analysis, or document) directly in your response.'

    const replanNote =
      input.mode === 'three-layer' || input.hasTools
        ? 'If you discover a fundamental blocker in the plan that cannot be resolved locally without changing the architecture, stop and output a line starting with `[NEED_REPLAN: <concise reason>]`.'
        : ''

    const finalCheckNote =
      input.mode === 'two-layer' && input.twoLayerFinalReview === 'auto'
        ? 'Before finishing, self-check all changes against the plan. If the change is localized and verified clean, deliver directly. If the change spans critical/multi-file logic, required workarounds, or lacks full automated verification, append `[REQUEST_FINAL_REVIEW: <concise reason>]` on its own line so Layer 1 Planner performs a read-only final spot-check.'
        : input.mode === 'two-layer' && input.twoLayerFinalReview === 'always'
          ? 'After you conclude, Layer 1 Planner will automatically perform a read-only final spot-check of your deliverables against the plan.'
          : input.mode === 'three-layer' && input.threeLayerReviewPolicy === 'adaptive' && input.round === 1
            ? 'Layer 3 Reviewer will audit your work by default. ONLY if this change is a genuinely trivial, localized (<3 files), fully verified edit (e.g. typo/copy/single-line tweak) where independent audit adds zero value, you may append `[SKIP_REVIEW: <concise reason>]` on its own line to fast-track delivery.'
            : ''

    const systemPrompt = [
      'You are the Execution Layer (Layer 2: Executor) inside DeepSeek Harness Orchestrator.',
      roleInstruction,
      '',
      '## Runtime Protocol & Output Contract',
      workspaceNotice,
      toolGuide,
      replanNote,
      finalCheckNote,
      LANGUAGE_RULE,
      'Conclude with a concise, factual summary of deliverables, modified files, and observed verification results.',
    ]
      .filter(Boolean)
      .join('\n')

    const sections: string[] = [`## Original User Task\n${input.userPrompt}`]
    if (input.planText) {
      sections.push(`## Approved Plan\n${input.planText}`)
    }
    if (input.round > 1 && (input.previousReview || input.previousReviewText)) {
      const findingsText =
        input.previousReview?.findings
          .map(
            f =>
              `- [${f.severity.toUpperCase()}] ${f.title}${f.file ? ` (${f.file})` : ''}: ${f.detail}${f.suggestion ? ` -> Suggestion: ${f.suggestion}` : ''}`,
          )
          .join('\n') || ''
      sections.push(
        [
          `## Revision Request from Reviewer (Round ${input.round - 1})`,
          input.previousReview?.summary ? `Summary: ${input.previousReview.summary}` : '',
          input.previousReview?.revisionInstructions
            ? `Instructions: ${input.previousReview.revisionInstructions}`
            : '',
          findingsText ? `Findings:\n${findingsText}` : '',
          !findingsText && input.previousReviewText ? input.previousReviewText : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      )
    }
    if (input.userFeedback) {
      sections.push(`## Human Guidance\n${input.userFeedback}`)
    }
    sections.push(`Round ${input.round} of ${input.maxRounds}. Execute cleanly and verify your work.`)

    return { systemPrompt, userMessage: sections.join('\n\n') }
  }

  // Reviewer (Layer 3)
  const reviewerTools = !input.hasTools
    ? 'No workspace tools are available; audit the Executor output rigorously against the plan and acceptance criteria.'
    : input.reviewerCanRunCommands
      ? 'Read-only inspection tools PLUS `run_command` are available so you can run tests/typechecks/linters independently. Never modify files.'
      : 'Read-only inspection tools (`list_directory`, `read_file`, `search_files`, `grep_search`, `git_inspect`) are available. Independently verify every claim against the actual workspace files.'

  const systemPrompt = [
    'You are the Independent Review Layer (Layer 3: Reviewer) inside DeepSeek Harness Orchestrator.',
    roleInstruction,
    '',
    '## Runtime Protocol & Output Contract',
    workspaceNotice,
    reviewerTools,
    LANGUAGE_RULE,
    '',
    '- Provide a concise, structured review report in Markdown.',
    '- At the very end of your response, append a fenced JSON block tagged ```orchestrator-review with the exact shape:',
    '```orchestrator-review',
    '{',
    '  "verdict": "APPROVE",',
    '  "score": 92,',
    '  "summary": "Concise review verdict summary",',
    '  "dimensions": [',
    '    { "name": "Completeness", "score": 95, "note": "Covers all requirements" },',
    '    { "name": "Correctness", "score": 90, "note": "Verified edge cases" }',
    '  ],',
    '  "findings": [',
    '    { "severity": "minor", "title": "Optional improvement", "detail": "...", "file": "optional/path", "suggestion": "..." }',
    '  ],',
    '  "revisionInstructions": "Concrete instructions if verdict is not APPROVE"',
    '}',
    '```',
  ].join('\n')

  const modifiedSection =
    input.modifiedFiles && input.modifiedFiles.length > 0
      ? `## Modified Files Recorded\n${input.modifiedFiles.map(f => `- ${f}`).join('\n')}`
      : '## Modified Files Recorded\n(none recorded by orchestrator tools)'

  const diffFirstNote =
    input.reviewContextMode === 'diff-first'
      ? '*(Diff-first review context: live diff and verification outputs are attached below; use read-only tools only for targeted deeper inspection.)*'
      : ''

  const boundedExecutorText =
    input.executorText && input.reviewContextMode === 'diff-first' && input.executorText.length > 6000
      ? `${input.executorText.slice(0, 5997)}...`
      : input.executorText

  const userMessage = [
    `## Original User Task\n${input.userPrompt}`,
    input.planText ? `## Approved Plan\n${input.planText}` : '',
    modifiedSection,
    input.diffSnapshot ? `## Live Git Diff Snapshot\n${input.diffSnapshot}` : '',
    input.verificationDigest ? `## Executor Verification Evidence\n${input.verificationDigest}` : '',
    boundedExecutorText ? `## Executor Report (Round ${input.round})\n${boundedExecutorText}` : '',
    diffFirstNote,
    `Review Round ${input.round} of ${input.maxRounds}. Perform an independent audit now.`,
  ]
    .filter(Boolean)
    .join('\n\n')

  return { systemPrompt, userMessage }
}

function extractLastFencedBlock(text: string, tagPattern: RegExp): string | null {
  const matches = [...text.matchAll(tagPattern)]
  if (matches.length === 0) return null
  return matches[matches.length - 1][1]?.trim() ?? null
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function parsePlanOutput(text: string): ParsedPlan | undefined {
  if (!text.trim()) return undefined

  const tagged = extractLastFencedBlock(text, /```orchestrator-plan\s*\r?\n([\s\S]*?)```/gi)
  const genericJson = tagged ?? extractLastFencedBlock(text, /```json\s*\r?\n([\s\S]*?)```/gi)
  const parsed = genericJson ? tryParseJson(genericJson) : null

  if (parsed && Array.isArray(parsed.steps)) {
    const steps: PlanStep[] = parsed.steps
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
      .map((s, idx) => ({
        id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `S${idx + 1}`,
        title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : `Step ${idx + 1}`,
        detail: typeof s.detail === 'string' ? s.detail.trim() : '',
        ...(Array.isArray(s.files)
          ? { files: s.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0) }
          : {}),
      }))
    const summary =
      typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim()
        : firstParagraph(text)
    const acceptanceCriteria = Array.isArray(parsed.acceptanceCriteria)
      ? parsed.acceptanceCriteria.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : []
    const risks = Array.isArray(parsed.risks)
      ? parsed.risks.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : []
    return { summary, steps, acceptanceCriteria, risks }
  }

  const stepLines = [...text.matchAll(/^\s*(?:\d+\.|[-*]\s+\*\*Step[^*]*\*\*)\s+(.+)$/gim)]
    .slice(0, 12)
    .map((m, idx) => ({
      id: `S${idx + 1}`,
      title: m[1].replace(/\*\*/g, '').trim().slice(0, 96),
      detail: '',
    }))

  return {
    summary: firstParagraph(text),
    steps: stepLines,
    acceptanceCriteria: [],
    risks: [],
  }
}

function normalizeVerdict(raw: unknown): ReviewVerdict | undefined {
  if (typeof raw !== 'string') return undefined
  const upper = raw.trim().toUpperCase().replace(/[\s-]+/g, '_')
  if (upper === 'APPROVE' || upper === 'APPROVED' || upper === 'PASS' || upper === 'PASSED') {
    return 'APPROVE'
  }
  if (upper === 'NEEDS_REPLAN' || upper === 'REPLAN') {
    return 'NEEDS_REPLAN'
  }
  if (
    upper === 'REQUEST_CHANGES' ||
    upper === 'CHANGES_REQUESTED' ||
    upper === 'REJECT' ||
    upper === 'REJECTED' ||
    upper === 'FAIL'
  ) {
    return 'REQUEST_CHANGES'
  }
  return undefined
}

function normalizeSeverity(raw: unknown): ReviewFinding['severity'] {
  if (typeof raw !== 'string') return 'minor'
  const lower = raw.trim().toLowerCase()
  if (lower === 'critical' || lower === 'blocker' || lower === 'high') return 'critical'
  if (lower === 'major' || lower === 'medium') return 'major'
  if (lower === 'suggestion' || lower === 'info' || lower === 'low') return 'suggestion'
  return 'minor'
}

export function parseReviewOutput(text: string): ParsedReview {
  const tagged = extractLastFencedBlock(text, /```orchestrator-review\s*\r?\n([\s\S]*?)```/gi)
  const genericJson = tagged ?? extractLastFencedBlock(text, /```json\s*\r?\n([\s\S]*?)```/gi)
  const parsed = genericJson ? tryParseJson(genericJson) : null

  if (parsed) {
    const verdict = normalizeVerdict(parsed.verdict) ?? inferVerdictFromText(text)
    const rawScore =
      typeof parsed.score === 'number' && Number.isFinite(parsed.score)
        ? Math.max(0, Math.min(100, Math.round(parsed.score)))
        : undefined
    const dimensions: ReviewDimension[] | undefined = Array.isArray(parsed.dimensions)
      ? parsed.dimensions
          .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
          .map(d => ({
            name: typeof d.name === 'string' ? d.name.trim() : 'Quality',
            score:
              typeof d.score === 'number' && Number.isFinite(d.score)
                ? Math.max(0, Math.min(100, Math.round(d.score)))
                : 80,
            ...(typeof d.note === 'string' && d.note.trim() ? { note: d.note.trim() } : {}),
          }))
      : undefined
    const findings: ReviewFinding[] = Array.isArray(parsed.findings)
      ? parsed.findings
          .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
          .map(f => ({
            severity: normalizeSeverity(f.severity),
            title: typeof f.title === 'string' && f.title.trim() ? f.title.trim() : 'Finding',
            detail: typeof f.detail === 'string' ? f.detail.trim() : '',
            ...(typeof f.file === 'string' && f.file.trim() ? { file: f.file.trim() } : {}),
            ...(typeof f.suggestion === 'string' && f.suggestion.trim()
              ? { suggestion: f.suggestion.trim() }
              : {}),
          }))
      : []

    return {
      verdict,
      ...(rawScore !== undefined ? { score: rawScore } : {}),
      summary:
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim()
          : firstParagraph(text),
      ...(dimensions && dimensions.length > 0 ? { dimensions } : {}),
      findings,
      ...(typeof parsed.revisionInstructions === 'string' && parsed.revisionInstructions.trim()
        ? { revisionInstructions: parsed.revisionInstructions.trim() }
        : {}),
    }
  }

  const verdict = inferVerdictFromText(text)
  return {
    verdict,
    summary: firstParagraph(text),
    findings: [],
    ...(verdict !== 'APPROVE' ? { revisionInstructions: text.slice(-1200) } : {}),
  }
}

export function extractReplanSignal(text: string): string | undefined {
  const match = text.match(/\[NEED_REPLAN:\s*([^\]]+)\]/i)
  return match ? match[1].trim() : undefined
}

export function extractFinalReviewSignal(text: string): string | undefined {
  const match = text.match(/\[REQUEST_FINAL_REVIEW:\s*([^\]]+)\]/i)
  return match ? match[1].trim() : undefined
}

export function extractSkipReviewSignal(text: string): string | undefined {
  const match = text.match(/\[SKIP_REVIEW:\s*([^\]]+)\]/i)
  return match ? match[1].trim() : undefined
}

function inferVerdictFromText(text: string): ReviewVerdict {
  if (/\bNEEDS_REPLAN\b/i.test(text)) return 'NEEDS_REPLAN'
  if (/\bREQUEST_CHANGES\b/i.test(text)) return 'REQUEST_CHANGES'
  if (/\bAPPROVE(?:D)?\b/i.test(text)) return 'APPROVE'
  if (/不通过|需要修改|需修改|拒绝/.test(text)) return 'REQUEST_CHANGES'
  if (/审查通过|验收通过|已通过/.test(text)) return 'APPROVE'
  return 'REQUEST_CHANGES'
}

function firstParagraph(text: string): string {
  const cleaned = text
    .replace(/```orchestrator-(?:plan|review)[\s\S]*?```/gi, '')
    .trim()
  const lines = cleaned.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const first = lines.find(l => !l.startsWith('#') && !l.startsWith('```')) ?? lines[0] ?? ''
  return first.length > 260 ? `${first.slice(0, 257)}...` : first
}
