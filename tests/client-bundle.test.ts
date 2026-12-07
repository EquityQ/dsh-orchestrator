import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

describe('Built client bundle', () => {
  it('loads via __ModuleLoader__ and registers sidebar, main, and settings slots cleanly', () => {
    const clientPath = path.resolve(process.cwd(), 'client/client.js')
    expect(existsSync(clientPath)).toBe(true)

    const code = readFileSync(clientPath, 'utf8')
    let registeredFactory:
      | ((require: (id: string) => unknown) => {
          name: string
          inject: string[]
          apply: (ctx: unknown) => void
        })
      | undefined
    let registeredId = ''

    const sandbox: Record<string, unknown> = {
      console,
      setTimeout,
      clearTimeout,
      structuredClone,
      document: undefined,
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: typeof registeredFactory }) {
            registeredId = entry.id
            registeredFactory = entry.factory
          },
        },
      },
    }

    vm.runInNewContext(code, sandbox)
    expect(registeredId).toBe('dsh-multi-orchestrator')
    expect(typeof registeredFactory).toBe('function')

    const mockReact = {
      Component: class {},
      Fragment: Symbol('Fragment'),
      createElement: () => ({}),
      useEffect: () => {},
      useMemo: (fn: () => unknown) => fn(),
      useRef: (v: unknown) => ({ current: v }),
      useState: (v: unknown) => [v, () => {}],
    }

    const exports = registeredFactory!((id: string) => {
      if (id === 'react') return mockReact
      if (id === 'react-dom') return {}
      if (id === 'react/jsx-runtime') {
        return {
          Fragment: mockReact.Fragment,
          jsx: () => ({}),
          jsxs: () => ({}),
        }
      }
      throw new Error(`Unexpected external require: ${id}`)
    })

    expect(exports.name).toBe('dsh-multi-orchestrator')
    expect(exports.inject).toEqual(['slots', 'locale'])
    expect(typeof exports.apply).toBe('function')

    const slotsRegistered: Array<{
      name: string
      id?: string
      key?: string
      inject?: (...args: unknown[]) => unknown
    }> = []
    const sidebarTabsRegistered: Array<{ id: string; kind: string }> = []
    const disposers: Array<() => void> = []

    exports.apply({
      effect(cb: () => unknown) {
        const res = cb()
        if (typeof res === 'function') disposers.push(res as () => void)
        return () => {}
      },
      inject(_deps: string[], cb: (scoped: Record<string, unknown>) => unknown) {
        const res = cb({
          sidebarRightTabs: {
            register(spec: { id: string; kind: string }) {
              sidebarTabsRegistered.push(spec)
              return () => {}
            },
          },
          slots: {
            inject(_slot: string, fn: () => unknown) {
              fn()
              return () => {}
            },
            register(meta: { name: string; id?: string; key?: string }) {
              slotsRegistered.push(meta)
              return () => {}
            },
          },
        })
        if (typeof res === 'function') disposers.push(res as () => void)
        return () => {}
      },
      locale: {
        register: () => () => {},
        bind: () => (k: string) => k,
      },
      slots: {
        inject(_slot: string, fn: () => unknown) {
          fn()
          return () => {}
        },
        register(meta: { name: string; id?: string; key?: string }) {
          slotsRegistered.push(meta)
          return () => {}
        },
      },
    })

    expect(slotsRegistered.map(s => s.name)).toEqual([
      'sidebar.panellist',
      'main',
      'settings.section',
      'conversation.input.model.options',
      'conversation.chat.turnTail',
      'conversation.session.header.utilities',
      'sidebar.right.pane.tab',
    ])
    expect(sidebarTabsRegistered.map(t => t.id)).toEqual(['dsh-orchestrator'])
    const modelOptionsMeta = slotsRegistered.find(s => s.name === 'conversation.input.model.options')
    expect(typeof modelOptionsMeta?.inject).toBe('function')
    expect(modelOptionsMeta!.inject!('s-123')).toEqual({ sessionId: 's-123' })
    for (const d of disposers) d()
  })
})
