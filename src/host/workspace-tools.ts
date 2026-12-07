import { execFile, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { DshLlmToolSchema } from './dsh-types.js'

const execFileAsync = promisify(execFile)

export type ToolAccessTier = 'none' | 'readonly' | 'verify' | 'full'

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.turbo',
  'dist',
  'build',
  'coverage',
  '.pnpm-store',
])

const MAX_READ_BYTES = 48 * 1024
const MAX_READ_LINES = 400
const MAX_GREP_FILE_BYTES = 1024 * 1024
const MAX_COMMAND_OUTPUT_BYTES = 32 * 1024
const MAX_LIST_ENTRIES = 250

const DANGEROUS_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+-[a-z]*r[a-z]*f?\s+\/(?:\s|$|\*)/i,
  /\brm\s+-[a-z]*f[a-z]*r\s+\/(?:\s|$|\*)/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bformat\s+[a-z]:/i,
  /\bremove-item\b[^\n]*-recurse[^\n]*(?:[a-z]:\\|\/)(?:\s|$|['"]?(?:\*|\s))/i,
  /:\(\)\s*\{\s*:\|\:&\s*\}\s*;\s*:/,
  /\bshutdown\s+(?:-[hr]|\/[sr])\b/i,
]

function isInsideRoot(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  if (normCand === normRoot) return true
  const sepRoot = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
  return normCand.startsWith(sepRoot)
}

function realpathOfClosestExisting(targetPath: string): string {
  const missing: string[] = []
  let probe = targetPath
  while (!existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    missing.unshift(path.basename(probe))
    probe = parent
  }
  const realBase = existsSync(probe) ? realpathSync(probe) : probe
  return path.join(realBase, ...missing)
}

/**
 * Resolve a user/model-supplied path inside `workspaceRoot`, rejecting escapes.
 */
export function resolveSafePath(workspaceRoot: string, rawPath = '.'): {
  abs: string
  rel: string
} {
  const resolvedRoot = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : path.resolve(workspaceRoot)
  const trimmed = rawPath.trim() || '.'
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed)

  if (!isInsideRoot(resolvedRoot, candidate)) {
    throw new Error(`Path "${rawPath}" escapes workspace root "${workspaceRoot}"`)
  }

  const realCandidate = realpathOfClosestExisting(candidate)
  if (!isInsideRoot(resolvedRoot, realCandidate)) {
    throw new Error(`Resolved path for "${rawPath}" escapes workspace root via symlink`)
  }

  const rel = path.relative(resolvedRoot, candidate).replace(/\\/g, '/') || '.'
  return { abs: candidate, rel }
}

function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096)
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

function truncateText(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  const sliced = buf.subarray(0, maxBytes).toString('utf8')
  return `${sliced}\n\n[truncated: exceeded ${maxBytes} bytes]`
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/::DOUBLE_STAR::/g, '.*')
  return new RegExp(escaped, 'i')
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.unref()
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill error on already exited process.
      }
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore.
    }
  }
}

const READONLY_SCHEMAS: DshLlmToolSchema[] = [
  {
    name: 'list_directory',
    description: 'List files and subdirectories inside the workspace (read-only).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative directory path inside workspace (default ".").' },
        depth: { type: 'integer', minimum: 1, maximum: 3, description: 'Traversal depth 1-3 (default 2).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file in the workspace with line numbers.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or workspace-contained file path.' },
        start_line: { type: 'integer', minimum: 1, description: '1-based start line (optional).' },
        end_line: { type: 'integer', minimum: 1, description: '1-based inclusive end line (optional).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    description: 'Find workspace files whose relative path matches a substring or glob pattern.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Filename substring or glob pattern (e.g. "*.ts", "src/*").' },
        path: { type: 'string', description: 'Subdirectory to search within (default ".").' },
        max_results: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum matched paths (default 60).' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'grep_search',
    description: 'Search text or regex across UTF-8 workspace files.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring or regex pattern to search for.' },
        path: { type: 'string', description: 'File or directory path inside workspace (default ".").' },
        is_regex: { type: 'boolean', description: 'Treat query as regular expression (default false).' },
        case_sensitive: { type: 'boolean', description: 'Case-sensitive match (default false).' },
        max_results: { type: 'integer', minimum: 1, maximum: 120, description: 'Max matching lines (default 50).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'git_inspect',
    description: 'Inspect git repository status, diff, log, or branches (read-only).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'branch'], description: 'Git inspection command.' },
        target: { type: 'string', description: 'Optional file path or commit range.' },
        staged: { type: 'boolean', description: 'For diff: inspect staged changes.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
]

const COMMAND_SCHEMA: DshLlmToolSchema = {
  name: 'run_command',
  description: 'Execute a shell command inside the workspace (use for tests, typechecks, builds, or read-only checks).',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute.' },
      cwd: { type: 'string', description: 'Relative working directory inside workspace (default ".").' },
      timeout_ms: { type: 'integer', minimum: 1000, maximum: 300000, description: 'Timeout in ms.' },
    },
    required: ['command'],
    additionalProperties: false,
  },
}

const WRITE_SCHEMAS: DshLlmToolSchema[] = [
  {
    name: 'write_file',
    description: 'Create or overwrite a text file inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path inside workspace.' },
        content: { type: 'string', description: 'Full file content to write.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description: 'Replace exact text inside an existing workspace file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path inside workspace.' },
        old_text: { type: 'string', description: 'Exact text to replace.' },
        new_text: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
      },
      required: ['path', 'old_text', 'new_text'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a single file inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path inside workspace.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
]

/**
 * Sandboxed workspace toolkit shared across orchestration stages with strict
 * tier enforcement (`none`, `readonly`, `verify`, `full`) and modification tracking.
 */
export class WorkspaceToolKit {
  readonly workspaceRoot?: string
  readonly commandTimeoutMs: number
  private readonly modifiedSet = new Set<string>()

  constructor(workspaceRoot?: string, commandTimeoutMs = 60_000) {
    this.workspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : undefined
    this.commandTimeoutMs = commandTimeoutMs
  }

  getModifiedFiles(): string[] {
    return [...this.modifiedSet].sort()
  }

  getToolSchemas(tier: ToolAccessTier): DshLlmToolSchema[] {
    if (!this.workspaceRoot || tier === 'none') return []
    if (!existsSync(this.workspaceRoot)) return []
    if (tier === 'readonly') return [...READONLY_SCHEMAS]
    if (tier === 'verify') return [...READONLY_SCHEMAS, COMMAND_SCHEMA]
    return [...READONLY_SCHEMAS, ...WRITE_SCHEMAS, COMMAND_SCHEMA]
  }

  async executeTool(
    tier: ToolAccessTier,
    name: string,
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ output: string; isError: boolean }> {
    const allowed = this.getToolSchemas(tier)
    if (!allowed.some(t => t.name === name)) {
      return {
        output: `Tool "${name}" is not permitted in the current stage tier ("${tier}") or workspace is unavailable.`,
        isError: true,
      }
    }
    if (!this.workspaceRoot) {
      return { output: 'No workspace directory is bound to this run.', isError: true }
    }

    try {
      switch (name) {
        case 'list_directory':
          return { output: this.listDirectory(rawArgs), isError: false }
        case 'read_file':
          return { output: this.readFile(rawArgs), isError: false }
        case 'search_files':
          return { output: this.searchFiles(rawArgs), isError: false }
        case 'grep_search':
          return { output: this.grepSearch(rawArgs), isError: false }
        case 'git_inspect':
          return { output: await this.gitInspect(rawArgs, signal), isError: false }
        case 'write_file':
          return { output: this.writeFile(rawArgs), isError: false }
        case 'edit_file':
          return { output: this.editFile(rawArgs), isError: false }
        case 'delete_file':
          return { output: this.deleteFile(rawArgs), isError: false }
        case 'run_command':
          return await this.runCommand(rawArgs, signal)
        default:
          return { output: `Unknown tool "${name}"`, isError: true }
      }
    } catch (err) {
      return {
        output: err instanceof Error ? err.message : String(err),
        isError: true,
      }
    }
  }

  private listDirectory(args: Record<string, unknown>): string {
    const targetPath = typeof args.path === 'string' ? args.path : '.'
    const depth = typeof args.depth === 'number' ? Math.min(3, Math.max(1, Math.trunc(args.depth))) : 2
    const { abs, rel } = resolveSafePath(this.workspaceRoot!, targetPath)
    const stat = statSync(abs)
    if (!stat.isDirectory()) {
      throw new Error(`"${rel}" is not a directory`)
    }

    const lines: string[] = []
    let truncated = false

    const walk = (dirAbs: string, prefix: string, currentDepth: number): void => {
      if (lines.length >= MAX_LIST_ENTRIES) {
        truncated = true
        return
      }
      const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name.localeCompare(b.name)
      })

      for (const entry of entries) {
        if (lines.length >= MAX_LIST_ENTRIES) {
          truncated = true
          return
        }
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
        const entryRel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          lines.push(`${entryRel}/`)
          if (currentDepth < depth) {
            walk(path.join(dirAbs, entry.name), entryRel, currentDepth + 1)
          }
        } else {
          let sizeLabel = ''
          try {
            const st = statSync(path.join(dirAbs, entry.name))
            sizeLabel = ` (${st.size} B)`
          } catch {
            // Ignore stat error.
          }
          lines.push(`${entryRel}${sizeLabel}`)
        }
      }
    }

    walk(abs, '', 1)
    if (lines.length === 0) return `(empty directory: ${rel})`
    if (truncated) lines.push(`... (truncated at ${MAX_LIST_ENTRIES} entries)`)
    return lines.join('\n')
  }

  private readFile(args: Record<string, unknown>): string {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      throw new Error('read_file requires a non-empty "path"')
    }
    const { abs, rel } = resolveSafePath(this.workspaceRoot!, args.path)
    const stat = statSync(abs)
    if (stat.isDirectory()) throw new Error(`"${rel}" is a directory`)

    const buf = readFileSync(abs)
    if (isLikelyBinary(buf)) {
      throw new Error(`"${rel}" appears to be a binary file (${buf.length} bytes)`)
    }

    const allLines = buf.toString('utf8').split(/\r?\n/)
    const total = allLines.length
    const start = typeof args.start_line === 'number' ? Math.max(1, Math.trunc(args.start_line)) : 1
    const requestedEnd =
      typeof args.end_line === 'number' ? Math.min(total, Math.trunc(args.end_line)) : total
    const cappedEnd = Math.min(requestedEnd, start + MAX_READ_LINES - 1)

    if (start > total) {
      return `File "${rel}" has ${total} lines; requested start_line=${start} is past EOF.`
    }

    const body = allLines
      .slice(start - 1, cappedEnd)
      .map((line, i) => `${start + i}: ${line}`)
      .join('\n')

    const header = `File: ${rel} (lines ${start}-${cappedEnd} of ${total})`
    return truncateText(`${header}\n${body}`, MAX_READ_BYTES)
  }

  private searchFiles(args: Record<string, unknown>): string {
    if (typeof args.pattern !== 'string' || args.pattern.trim().length === 0) {
      throw new Error('search_files requires a non-empty "pattern"')
    }
    const pattern = args.pattern.trim()
    const subPath = typeof args.path === 'string' ? args.path : '.'
    const maxResults =
      typeof args.max_results === 'number'
        ? Math.min(100, Math.max(1, Math.trunc(args.max_results)))
        : 60

    const { abs } = resolveSafePath(this.workspaceRoot!, subPath)
    const isGlob = /[*?]/.test(pattern)
    const regex = isGlob ? globToRegex(pattern) : null
    const lowerNeedle = pattern.toLowerCase()
    const matches: string[] = []

    const walk = (dirAbs: string): void => {
      if (matches.length >= maxResults) return
      let entries
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (matches.length >= maxResults) return
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          walk(path.join(dirAbs, entry.name))
        } else {
          const full = path.join(dirAbs, entry.name)
          const rel = path.relative(this.workspaceRoot!, full).replace(/\\/g, '/')
          const hit = regex ? regex.test(rel) || regex.test(entry.name) : rel.toLowerCase().includes(lowerNeedle)
          if (hit) matches.push(rel)
        }
      }
    }

    walk(abs)
    return matches.length > 0 ? matches.join('\n') : `No files matched "${pattern}".`
  }

  private grepSearch(args: Record<string, unknown>): string {
    if (typeof args.query !== 'string' || args.query.length === 0) {
      throw new Error('grep_search requires a non-empty "query"')
    }
    const subPath = typeof args.path === 'string' ? args.path : '.'
    const isRegex = args.is_regex === true
    const caseSensitive = args.case_sensitive === true
    const maxResults =
      typeof args.max_results === 'number'
        ? Math.min(120, Math.max(1, Math.trunc(args.max_results)))
        : 50

    const matcher = isRegex
      ? new RegExp(args.query, caseSensitive ? '' : 'i')
      : null
    const needle = caseSensitive ? args.query : args.query.toLowerCase()

    const { abs } = resolveSafePath(this.workspaceRoot!, subPath)
    const hits: string[] = []

    const searchFile = (fileAbs: string): void => {
      if (hits.length >= maxResults) return
      let st
      try {
        st = statSync(fileAbs)
      } catch {
        return
      }
      if (!st.isFile() || st.size > MAX_GREP_FILE_BYTES) return
      const buf = readFileSync(fileAbs)
      if (isLikelyBinary(buf)) return
      const rel = path.relative(this.workspaceRoot!, fileAbs).replace(/\\/g, '/')
      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        const matched = matcher
          ? matcher.test(line)
          : (caseSensitive ? line : line.toLowerCase()).includes(needle)
        if (matched) {
          const snippet = line.length > 260 ? `${line.slice(0, 257)}...` : line
          hits.push(`${rel}:${i + 1}: ${snippet}`)
          if (hits.length >= maxResults) break
        }
      }
    }

    const walk = (targetAbs: string): void => {
      if (hits.length >= maxResults) return
      const st = statSync(targetAbs)
      if (st.isFile()) {
        searchFile(targetAbs)
        return
      }
      if (!st.isDirectory()) return
      for (const entry of readdirSync(targetAbs, { withFileTypes: true })) {
        if (hits.length >= maxResults) return
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          walk(path.join(targetAbs, entry.name))
        } else if (entry.isFile()) {
          searchFile(path.join(targetAbs, entry.name))
        }
      }
    }

    walk(abs)
    return hits.length > 0 ? hits.join('\n') : `No matches found for "${args.query}".`
  }

  private async gitInspect(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const action = typeof args.action === 'string' ? args.action : 'status'
    const target = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : undefined
    const staged = args.staged === true

    const gitArgs: string[] = []
    switch (action) {
      case 'status':
        gitArgs.push('status', '--short', '--branch')
        break
      case 'diff':
        gitArgs.push('diff')
        if (staged) gitArgs.push('--staged')
        if (target) gitArgs.push('--', target)
        break
      case 'log':
        gitArgs.push('log', '-n', '15', '--oneline')
        if (target) gitArgs.push(target)
        break
      case 'branch':
        gitArgs.push('branch', '--list', '-vv')
        break
      default:
        throw new Error(`Unsupported git_inspect action "${action}"`)
    }

    const { stdout, stderr } = await execFileAsync('git', gitArgs, {
      cwd: this.workspaceRoot,
      timeout: 15_000,
      maxBuffer: 512 * 1024,
      signal,
      windowsHide: true,
    })
    const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
    return truncateText(combined || '(no git output)', MAX_COMMAND_OUTPUT_BYTES)
  }

  private writeFile(args: Record<string, unknown>): string {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      throw new Error('write_file requires a non-empty "path"')
    }
    if (typeof args.content !== 'string') {
      throw new Error('write_file requires string "content"')
    }
    const { abs, rel } = resolveSafePath(this.workspaceRoot!, args.path)
    if (rel === '.' || rel.startsWith('.git/')) {
      throw new Error(`Refusing to write protected path "${rel}"`)
    }
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, args.content, 'utf8')
    this.modifiedSet.add(rel)
    const lines = args.content.split(/\r?\n/).length
    return `Wrote ${rel} (${Buffer.byteLength(args.content, 'utf8')} bytes, ${lines} lines).`
  }

  private editFile(args: Record<string, unknown>): string {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      throw new Error('edit_file requires a non-empty "path"')
    }
    if (typeof args.old_text !== 'string' || args.old_text.length === 0) {
      throw new Error('edit_file requires non-empty "old_text"')
    }
    if (typeof args.new_text !== 'string') {
      throw new Error('edit_file requires string "new_text"')
    }
    const replaceAll = args.replace_all === true
    const { abs, rel } = resolveSafePath(this.workspaceRoot!, args.path)
    const current = readFileSync(abs, 'utf8')
    const parts = current.split(args.old_text)
    const count = parts.length - 1
    if (count === 0) {
      throw new Error(`edit_file: "old_text" was not found in "${rel}"`)
    }
    if (count > 1 && !replaceAll) {
      throw new Error(
        `edit_file: "old_text" matched ${count} times in "${rel}". Provide more context or set replace_all=true.`,
      )
    }
    const next = replaceAll ? parts.join(args.new_text) : current.replace(args.old_text, args.new_text)
    writeFileSync(abs, next, 'utf8')
    this.modifiedSet.add(rel)
    return `Edited ${rel}: replaced ${replaceAll ? count : 1} occurrence(s).`
  }

  private deleteFile(args: Record<string, unknown>): string {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      throw new Error('delete_file requires a non-empty "path"')
    }
    const { abs, rel } = resolveSafePath(this.workspaceRoot!, args.path)
    if (rel === '.' || rel === '.git' || rel.startsWith('.git/')) {
      throw new Error(`Refusing to delete protected path "${rel}"`)
    }
    const st = statSync(abs)
    if (st.isDirectory()) {
      throw new Error(`delete_file only deletes files, not directory "${rel}"`)
    }
    rmSync(abs)
    this.modifiedSet.add(rel)
    return `Deleted ${rel}.`
  }

  private runCommand(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ output: string; isError: boolean }> {
    if (typeof args.command !== 'string' || args.command.trim().length === 0) {
      return Promise.resolve({ output: 'run_command requires a non-empty "command"', isError: true })
    }
    const command = args.command.trim()
    for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
      if (pattern.test(command)) {
        return Promise.resolve({
          output: `Blocked potentially destructive command: ${command}`,
          isError: true,
        })
      }
    }

    const relCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.'
    const { abs: cwd } = resolveSafePath(this.workspaceRoot!, relCwd)
    const timeoutMs =
      typeof args.timeout_ms === 'number'
        ? Math.min(300_000, Math.max(1_000, Math.trunc(args.timeout_ms)))
        : this.commandTimeoutMs

    return new Promise(resolve => {
      if (signal?.aborted) {
        resolve({ output: 'Command aborted before start.', isError: true })
        return
      }

      const isWin = process.platform === 'win32'
      const shellCmd = isWin ? 'powershell.exe' : 'sh'
      const shellArgs = isWin
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-lc', command]

      const child = spawn(shellCmd, shellArgs, {
        cwd,
        detached: !isWin,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let output = ''
      let settled = false
      let timedOut = false
      let aborted = false

      const appendChunk = (chunk: Buffer): void => {
        if (Buffer.byteLength(output, 'utf8') >= MAX_COMMAND_OUTPUT_BYTES * 2) return
        output += chunk.toString('utf8')
      }

      child.stdout?.on('data', appendChunk)
      child.stderr?.on('data', appendChunk)

      const timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, timeoutMs)
      timer.unref?.()

      const onAbort = (): void => {
        aborted = true
        killProcessTree(child)
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const finish = (code: number | null, errMessage?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const trimmed = truncateText(output.trim(), MAX_COMMAND_OUTPUT_BYTES)
        if (aborted) {
          resolve({
            output: `${trimmed ? `${trimmed}\n\n` : ''}[aborted]`,
            isError: true,
          })
          return
        }
        if (timedOut) {
          resolve({
            output: `${trimmed ? `${trimmed}\n\n` : ''}[timed out after ${timeoutMs}ms]`,
            isError: true,
          })
          return
        }
        if (errMessage) {
          resolve({
            output: `${trimmed ? `${trimmed}\n\n` : ''}Command error: ${errMessage}`,
            isError: true,
          })
          return
        }
        const exitCode = code ?? 0
        const body = trimmed || `(no output, exit code ${exitCode})`
        resolve({
          output: exitCode === 0 ? body : `Exit code ${exitCode}\n${body}`,
          isError: exitCode !== 0,
        })
      }

      child.on('error', err => finish(1, err.message))
      child.on('close', code => finish(code))
    })
  }
}
