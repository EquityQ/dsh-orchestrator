import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveSafePath, WorkspaceToolKit } from '../src/host/workspace-tools.js'

const tempDirs: string[] = []

function makeTempWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-tools-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore.
    }
  }
})

describe('WorkspaceToolKit', () => {
  it('rejects path traversal outside workspace root', () => {
    const ws = makeTempWorkspace()
    expect(() => resolveSafePath(ws, '../outside.txt')).toThrow(/escapes workspace/)
    expect(() => resolveSafePath(ws, path.resolve(ws, '..', 'secret.txt'))).toThrow(/escapes workspace/)
  })

  it('enforces readonly, verify, and full tool tiers', async () => {
    const ws = makeTempWorkspace()
    writeFileSync(path.join(ws, 'sample.txt'), 'line 1\nline 2\n', 'utf8')
    const kit = new WorkspaceToolKit(ws, 10_000)

    expect(kit.getToolSchemas('none')).toHaveLength(0)
    expect(kit.getToolSchemas('readonly').map(t => t.name)).not.toContain('write_file')
    expect(kit.getToolSchemas('readonly').map(t => t.name)).not.toContain('run_command')
    expect(kit.getToolSchemas('verify').map(t => t.name)).toContain('run_command')
    expect(kit.getToolSchemas('verify').map(t => t.name)).not.toContain('write_file')
    expect(kit.getToolSchemas('full').map(t => t.name)).toContain('write_file')

    const denied = await kit.executeTool('readonly', 'write_file', {
      path: 'sample.txt',
      content: 'hacked',
    })
    expect(denied.isError).toBe(true)
    expect(denied.output).toContain('not permitted')
    expect(readFileSync(path.join(ws, 'sample.txt'), 'utf8')).toBe('line 1\nline 2\n')
  })

  it('supports list, read, write, edit, search, grep, and delete cleanly', async () => {
    const ws = makeTempWorkspace()
    mkdirSync(path.join(ws, 'src'), { recursive: true })
    const kit = new WorkspaceToolKit(ws, 10_000)

    const w = await kit.executeTool('full', 'write_file', {
      path: 'src/math.ts',
      content: 'export function add(a: number, b: number) {\n  return a + b\n}\n',
    })
    expect(w.isError).toBe(false)
    expect(kit.getModifiedFiles()).toEqual(['src/math.ts'])

    const e = await kit.executeTool('full', 'edit_file', {
      path: 'src/math.ts',
      old_text: 'return a + b',
      new_text: 'return a + b + 0',
    })
    expect(e.isError).toBe(false)

    const r = await kit.executeTool('readonly', 'read_file', { path: 'src/math.ts' })
    expect(r.isError).toBe(false)
    expect(r.output).toContain('2:   return a + b + 0')

    const ls = await kit.executeTool('readonly', 'list_directory', { path: '.', depth: 2 })
    expect(ls.isError).toBe(false)
    expect(ls.output).toContain('src/math.ts')

    const sf = await kit.executeTool('readonly', 'search_files', { pattern: '*.ts' })
    expect(sf.isError).toBe(false)
    expect(sf.output).toContain('src/math.ts')

    const gr = await kit.executeTool('readonly', 'grep_search', { query: 'function add' })
    expect(gr.isError).toBe(false)
    expect(gr.output).toContain('src/math.ts:1:')

    const del = await kit.executeTool('full', 'delete_file', { path: 'src/math.ts' })
    expect(del.isError).toBe(false)
  })

  it('executes commands and aborts running commands cleanly', async () => {
    const ws = makeTempWorkspace()
    const kit = new WorkspaceToolKit(ws, 10_000)

    const ok = await kit.executeTool('verify', 'run_command', {
      command: 'node -e "console.log(21 * 2)"',
    })
    expect(ok.isError).toBe(false)
    expect(ok.output.trim()).toBe('42')

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 120)
    const aborted = await kit.executeTool(
      'full',
      'run_command',
      { command: 'node -e "setTimeout(() => {}, 5000)"' },
      ac.signal,
    )
    expect(aborted.isError).toBe(true)
    expect(aborted.output).toContain('[aborted]')
  })
})
