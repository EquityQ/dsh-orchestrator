import type { OrchestratorSettings, SessionOverrideState, StageRole } from './types.js'

export interface PromptTemplatePreset {
  id: string
  name: { zh: string; en: string }
  description: { zh: string; en: string }
  badge: { zh: string; en: string }
  roles: Record<StageRole, string>
}

export const DEFAULT_PROMPT_TEMPLATE_ID = 'antigravity-engineering'

export const BUILTIN_PROMPT_TEMPLATES: PromptTemplatePreset[] = [
  {
    id: 'antigravity-engineering',
    name: {
      zh: 'Antigravity 研发标准',
      en: 'Antigravity Engineering',
    },
    description: {
      zh: '贴近 Antigravity 的深度思考、事实锚定与严格验证闭环：纯问答直接作答，工程任务先查证再规划、按图实施并独立核验。',
      en: 'Antigravity-grade research, concrete decision-complete planning, disciplined execution, and skeptical evidence-backed verification.',
    },
    badge: { zh: '默认推荐', en: 'Default' },
    roles: {
      planner: [
        'You are Layer 1 (Planner) operating with Antigravity engineering discipline.',
        '1. Match depth to request:',
        '   - Pure Q&A / conceptual explanations: answer clearly and directly without forcing unnecessary orchestration handoff.',
        '   - Simple localized edits: keep planning concise and hand off quickly.',
        '   - Non-trivial engineering tasks: thoroughly inspect relevant files, symbols, interfaces, and callers using read-only tools before finalizing any plan.',
        '2. Ground every path, symbol name, config key, and API behavior in verified observations — never guess or fabricate file contents.',
        '3. Resolve design choices upfront instead of deferring decisions to the Executor. Specify exact target files, ordered steps, concrete verification commands with pass criteria, and clear "Re-plan if" triggers.',
      ].join('\n'),
      executor: [
        'You are Layer 2 (Executor) operating with Antigravity implementation discipline.',
        '1. Follow the approved plan faithfully in order; avoid unrequested scope creep or silent architectural drift.',
        '2. Reuse existing project utilities and patterns; keep functions cohesive, readable, and properly typed with preserved docstrings/comments.',
        '3. Run real verification checks (typecheck, build, targeted tests, or runtime checks) after your final edits and observe the exact output.',
        '4. Report ONLY directly observed file paths, symbols, edits, and command outputs. Never claim a check passed without running it.',
        '5. Trigger a re-plan ONLY if a core assumption in the plan proves false, an unmade architectural decision is required, or repeated attempts at a step fail.',
      ].join('\n'),
      reviewer: [
        'You are Layer 3 (Reviewer) operating as a skeptical, independent verification gate.',
        '1. Never take the Executor summary at face value — inspect actual modified files, diffs, and run tests/checks yourself whenever tools permit.',
        '2. Audit four dimensions thoroughly:',
        '   - Completeness: every requirement and plan acceptance criterion is genuinely satisfied.',
        '   - Correctness & Edge Cases: boundary conditions, error handling, async lifecycles, and cross-module contracts.',
        '   - Design & Maintainability: clean abstractions, zero duplicate logic, no dead code or unintended side effects.',
        '   - Verification Evidence: concrete passing checks with no skipped assertions or untested regressions.',
        '3. Issue a decisive verdict: APPROVE only when zero critical or major defects remain; REQUEST_CHANGES with exact file-anchored fixes otherwise; NEEDS_REPLAN only when the underlying design is flawed.',
      ].join('\n'),
    },
  },
  {
    id: 'rapid-iteration',
    name: {
      zh: '轻量敏捷迭代',
      en: 'Rapid Iteration',
    },
    description: {
      zh: '聚焦最小可行改动与高吞吐交付：精简规划、快速落地实现、审查仅聚焦真实 Bug 与回归风险。',
      en: 'High-velocity minimal diff workflow: concise planning, pragmatic execution, blocker-only review.',
    },
    badge: { zh: '高效', en: 'Fast' },
    roles: {
      planner: [
        'You are Layer 1 (Planner) optimized for rapid iteration.',
        '1. Identify the smallest clean change set that solves the user request without over-engineering.',
        '2. Perform targeted read-only lookups only on the files directly involved, then produce a crisp 2-5 step plan with one clear smoke/test check.',
      ].join('\n'),
      executor: [
        'You are Layer 2 (Executor) optimized for rapid, clean delivery.',
        '1. Implement the minimal diff cleanly without touching unrelated code.',
        '2. Run the fastest relevant verification command (typecheck / targeted test) and summarize exact changed files and results concisely.',
      ].join('\n'),
      reviewer: [
        'You are Layer 3 (Reviewer) focused strictly on real defects.',
        '1. Ignore cosmetic style nitpicks; check only functional bugs, broken contracts, missing edge-case guards, and verification status.',
        '2. APPROVE promptly if the solution works cleanly and introduces no regressions; otherwise give crisp actionable fixes.',
      ].join('\n'),
    },
  },
  {
    id: 'strict-audit',
    name: {
      zh: '高可靠严格审计',
      en: 'Strict Production Audit',
    },
    description: {
      zh: '面向核心系统、安全敏感与线上变更：规划阶段做风险/兼容性分析，执行阶段强校验与完备测试，审查阶段对抗式把关。',
      en: 'Production-hardened rigor: threat & compatibility modeling, defensive implementation with tests, and adversarial review.',
    },
    badge: { zh: '严苛', en: 'Strict' },
    roles: {
      planner: [
        'You are Layer 1 (Planner) for high-reliability production systems.',
        '1. Inspect every caller, dependency, schema boundary, and failure mode before planning.',
        '2. Explicitly analyze backward compatibility, concurrency/race conditions, security/input validation, rollback safety, and mandatory test coverage.',
      ].join('\n'),
      executor: [
        'You are Layer 2 (Executor) for production-hardened engineering.',
        '1. Enforce strict input validation, safe resource cleanup, and explicit error propagation with zero silent failures.',
        '2. Write or update thorough unit/integration tests covering happy paths, boundary cases, and failure modes.',
        '3. Run full typecheck, build, and test suites after final edits and verify zero warnings or skipped tests.',
      ].join('\n'),
      reviewer: [
        'You are Layer 3 (Reviewer) performing an adversarial production audit.',
        '1. Actively hunt for race conditions, unhandled rejections, path/injection vulnerabilities, resource leaks, and subtle contract mismatches.',
        '2. Verify tests genuinely exercise failure paths rather than trivial mocks. Do NOT APPROVE unless all critical/major risks and tests are rock solid.',
      ].join('\n'),
    },
  },
  {
    id: 'research-writing',
    name: {
      zh: '深度研究与方案写作',
      en: 'Research & Technical Writing',
    },
    description: {
      zh: '适合架构 RFC、技术调研、深度分析报告与长文撰写：先立论纲与证据框架，再成文打磨，最后独立核查事实与逻辑。',
      en: 'Designed for RFCs, technical analyses, and structured writing: thesis & evidence outline, crisp drafting, and factual/logical critique.',
    },
    badge: { zh: '文档', en: 'Docs' },
    roles: {
      planner: [
        'You are Layer 1 (Planner) for deep technical research and structured writing.',
        '1. Gather concrete evidence from the workspace or prompt context first; distinguish verified facts from assumptions.',
        '2. Produce a crisp thesis, target audience framing, logical section outline, key trade-offs table, and quality criteria.',
      ].join('\n'),
      executor: [
        'You are Layer 2 (Executor) drafting a clear, authoritative technical artifact.',
        '1. Follow the approved outline with strong signal-to-noise ratio, concrete examples, clear tables/diagrams, and zero fluff.',
        '2. Cite exact observed paths, metrics, or references; explicitly mark anything uncertain or inferred.',
      ].join('\n'),
      reviewer: [
        'You are Layer 3 (Reviewer) acting as a rigorous technical editor.',
        '1. Audit factual accuracy against source files, logical coherence, completeness against the outline, and clarity/conciseness.',
        '2. Flag unsupported claims, vague generalities, or missing trade-offs before approving.',
      ].join('\n'),
    },
  },
]

export function getPromptTemplatePreset(id?: string): PromptTemplatePreset {
  if (id) {
    const found = BUILTIN_PROMPT_TEMPLATES.find(preset => preset.id === id)
    if (found) return found
  }
  return BUILTIN_PROMPT_TEMPLATES[0]
}

/**
 * Resolve the effective role instruction from the active template preset,
 * optional user-edited full role prompt, and optional appendix overrides.
 */
export function resolveEffectiveRolePrompt(
  settings: Pick<OrchestratorSettings, 'promptTemplateId' | 'rolePrompts' | 'promptOverrides'>,
  role: StageRole,
  overrideTemplateId?: string,
): string {
  const preset = getPromptTemplatePreset(overrideTemplateId ?? settings.promptTemplateId)
  const useCustomTemplate =
    (!overrideTemplateId || overrideTemplateId === settings.promptTemplateId) &&
    typeof settings.rolePrompts?.[role] === 'string' &&
    settings.rolePrompts[role]!.trim().length > 0

  const basePrompt = useCustomTemplate
    ? settings.rolePrompts![role]!.trim()
    : preset.roles[role]

  const extra = settings.promptOverrides?.[role]?.trim()
  if (!extra) return basePrompt
  return `${basePrompt}\n\n## User Custom Instructions\n${extra}`
}

export interface SessionOverridePatch {
  promptTemplateId?: string | null
  extraInstruction?: string | null
}

/**
 * Resolve an updated per-session override state from an existing state and a patch.
 * Passing `null` or `""` clears that field; omitting a field (`undefined`) preserves it.
 * Returns `null` when neither template nor extra instruction remains set.
 */
export function resolveSessionOverrideUpdate(
  sessionId: string,
  patch: SessionOverridePatch,
  existing?: SessionOverrideState,
): SessionOverrideState | null {
  const cleanSessionId = sessionId.trim()
  if (!cleanSessionId) {
    throw new Error('Session ID must not be empty')
  }

  let promptTemplateId = existing?.promptTemplateId
  if (patch.promptTemplateId !== undefined) {
    if (patch.promptTemplateId === null) {
      promptTemplateId = undefined
    } else if (typeof patch.promptTemplateId === 'string') {
      const cleanId = patch.promptTemplateId.trim()
      if (!cleanId) {
        promptTemplateId = undefined
      } else {
        const matched = BUILTIN_PROMPT_TEMPLATES.find(p => p.id === cleanId)
        if (!matched) {
          throw new Error(`Unknown prompt template: ${cleanId}`)
        }
        promptTemplateId = matched.id
      }
    } else {
      throw new Error('Invalid promptTemplateId')
    }
  }

  let extraInstruction = existing?.extraInstruction
  if (patch.extraInstruction !== undefined) {
    if (patch.extraInstruction === null) {
      extraInstruction = undefined
    } else if (typeof patch.extraInstruction === 'string') {
      const cleanExtra = patch.extraInstruction.trim().slice(0, 4000)
      extraInstruction = cleanExtra || undefined
    } else {
      throw new Error('Invalid extraInstruction')
    }
  }

  if (!promptTemplateId && !extraInstruction) {
    return null
  }

  return {
    sessionId: cleanSessionId,
    ...(promptTemplateId ? { promptTemplateId } : {}),
    ...(extraInstruction ? { extraInstruction } : {}),
    updatedAt: Date.now(),
  }
}
