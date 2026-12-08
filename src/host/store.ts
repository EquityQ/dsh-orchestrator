import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_SETTINGS,
  isActiveRunStatus,
  normalizeSettings,
  normalizeTokenUsage,
  summarizeRun,
} from '../shared/defaults.js'
import type { OrchestratorSettings, RunRecord, RunSummary } from '../shared/types.js'

const MAX_RETAINED_RUNS = 100

function defaultDataDir(): string {
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'dsh-orchestrator')
}

function atomicWriteJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmpPath, filePath)
}

/**
 * Local-first JSON persistence for orchestrator settings and run history.
 * Marks leftover active runs from a previous process as `interrupted` on load.
 */
export class OrchestratorStore {
  readonly dataDir: string
  readonly settingsPath: string
  readonly runsDir: string

  private settings: OrchestratorSettings
  private runs = new Map<string, RunRecord>()

  constructor(dataDir?: string) {
    this.dataDir = dataDir ?? defaultDataDir()
    this.settingsPath = path.join(this.dataDir, 'settings.json')
    this.runsDir = path.join(this.dataDir, 'runs')
    mkdirSync(this.runsDir, { recursive: true })
    this.settings = this.loadSettings()
    this.loadRuns()
  }

  private loadSettings(): OrchestratorSettings {
    if (!existsSync(this.settingsPath)) {
      return structuredClone(DEFAULT_SETTINGS)
    }
    try {
      const raw = JSON.parse(readFileSync(this.settingsPath, 'utf8'))
      return normalizeSettings(raw)
    } catch {
      return structuredClone(DEFAULT_SETTINGS)
    }
  }

  private loadRuns(): void {
    if (!existsSync(this.runsDir)) return
    let files: string[]
    try {
      files = readdirSync(this.runsDir).filter(f => f.endsWith('.json'))
    } catch {
      return
    }

    const loaded: RunRecord[] = []
    for (const file of files) {
      const fullPath = path.join(this.runsDir, file)
      try {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as RunRecord
        if (!parsed || typeof parsed.id !== 'string' || typeof parsed.prompt !== 'string') {
          continue
        }
        if (Array.isArray(parsed.stages)) {
          for (const stage of parsed.stages) {
            stage.usage = normalizeTokenUsage(stage.usage)
          }
        }
        parsed.totalUsage = normalizeTokenUsage(parsed.totalUsage)
        // Any run that was active when the host died is now interrupted
        if (isActiveRunStatus(parsed.status)) {
          parsed.status = 'interrupted'
          parsed.pendingGate = undefined
          parsed.updatedAt = Date.now()
          parsed.finishedAt = parsed.finishedAt ?? parsed.updatedAt
          for (const stage of parsed.stages) {
            if (stage.status === 'running' || stage.status === 'pending') {
              stage.status = 'aborted'
              stage.finishedAt = parsed.updatedAt
            }
            for (const tc of stage.toolCalls) {
              if (tc.status === 'running') {
                tc.status = 'error'
                tc.finishedAt = parsed.updatedAt
              }
            }
          }
          atomicWriteJson(fullPath, parsed)
        }
        loaded.push(parsed)
      } catch {
        // Ignore corrupted run file rather than failing startup.
      }
    }

    loaded.sort((a, b) => b.updatedAt - a.updatedAt)
    for (const run of loaded) {
      this.runs.set(run.id, run)
    }
    this.pruneOldRuns()
  }

  private pruneOldRuns(): void {
    if (this.runs.size <= MAX_RETAINED_RUNS) return
    const sorted = [...this.runs.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    for (const run of sorted.slice(MAX_RETAINED_RUNS)) {
      if (isActiveRunStatus(run.status)) continue
      this.runs.delete(run.id)
      const filePath = path.join(this.runsDir, `${run.id}.json`)
      try {
        rmSync(filePath, { force: true })
      } catch {
        // Best-effort pruning.
      }
    }
  }

  getSettings(): OrchestratorSettings {
    return structuredClone(this.settings)
  }

  saveSettings(next: unknown): OrchestratorSettings {
    const normalized = normalizeSettings(next)
    this.settings = normalized
    atomicWriteJson(this.settingsPath, normalized)
    return structuredClone(normalized)
  }

  listRunSummaries(): RunSummary[] {
    return [...this.runs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(summarizeRun)
  }

  getRun(id: string): RunRecord | undefined {
    const found = this.runs.get(id)
    return found ? structuredClone(found) : undefined
  }

  saveRun(run: RunRecord): void {
    const snapshot = structuredClone(run)
    this.runs.set(snapshot.id, snapshot)
    const safeId = snapshot.id.replace(/[^a-zA-Z0-9_-]/g, '')
    atomicWriteJson(path.join(this.runsDir, `${safeId}.json`), snapshot)
    this.pruneOldRuns()
  }

  deleteRun(id: string): boolean {
    const existed = this.runs.delete(id)
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '')
    const filePath = path.join(this.runsDir, `${safeId}.json`)
    try {
      if (existsSync(filePath)) {
        rmSync(filePath, { force: true })
        return true
      }
    } catch {
      // Ignore delete error if already missing.
    }
    return existed
  }
}
