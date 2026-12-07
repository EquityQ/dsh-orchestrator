import { Component, useEffect, useState, type ReactNode } from 'react'
import {
  ModelPickerOrchestratorOptions,
  SessionHeaderPill,
  SessionSidebarPanel,
  TurnAttributionStrip,
} from './components/ConversationWidgets.js'
import { SettingsPanel } from './components/SettingsPanel.js'
import { Workbench } from './components/Workbench.js'
import { en, formatText, ORCHESTRATOR_NS, zh, type TranslateFn } from './i18n.js'
import { OrchestratorMark } from './icons.js'
import { ORCHESTRATOR_CSS, STYLE_ELEMENT_ID } from './styles.js'

export const name = 'dsh-multi-orchestrator'
export const inject = ['slots', 'locale']

const SIDEBAR_TAB_ID = 'dsh-orchestrator'
const SIDEBAR_TAB_KIND = 'dsh-orchestrator'

interface LocaleServiceLike {
  register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): unknown
  bind(ns: string): (key: string, params?: Record<string, string | number>) => string
  subscribe?(cb: () => void): () => void
  getSnapshot?(): { active?: string }
}

interface SlotsServiceLike {
  inject(slot: string, register: () => unknown): () => void
  register(
    meta: Record<string, unknown>,
    component: (props: Record<string, unknown>) => unknown,
  ): () => void
}

interface SidebarRightTabsLike {
  register(spec: {
    id: string
    kind: string
    title: () => string
    guide?: Array<{ order: number; title: () => string; icon?: unknown }>
  }): () => void
}

export interface ClientContextLike {
  effect(callback: () => unknown, label?: string): () => void
  inject?(deps: string[], cb: (scoped: Record<string, unknown>) => unknown): () => void
  locale: LocaleServiceLike
  slots: SlotsServiceLike
  get?(name: string): unknown
}

class OrchestratorErrorBoundary extends Component<
  { t: TranslateFn; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <div
          className="dsh-orch-card"
          style={{ margin: 24, display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <div style={{ fontWeight: 600 }}>{this.props.t('settings.errorBoundary')}</div>
          <div style={{ fontSize: 12, color: 'var(--orch-text-2)' }}>
            {this.state.error.message}
          </div>
          <div>
            <button
              type="button"
              className="dsh-orch-btn"
              onClick={() => this.setState({ error: null })}
            >
              {this.props.t('settings.retry')}
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function useLiveTranslator(
  boundT: (key: string, params?: Record<string, string | number>) => string,
  locale?: LocaleServiceLike,
): TranslateFn {
  const [, setTick] = useState(0)

  useEffect(() => {
    if (typeof locale?.subscribe !== 'function') return
    return locale.subscribe(() => setTick(n => n + 1))
  }, [locale])

  return (key, params) => {
    const active = locale?.getSnapshot?.()?.active ?? 'zh'
    const dict = active.startsWith('en') ? en : zh
    const fallback = active.startsWith('en') ? zh : en
    try {
      const fromHost = boundT(key, params)
      if (fromHost && fromHost !== key) {
        if (!params) return fromHost
        let out = fromHost
        for (const [k, v] of Object.entries(params)) {
          out = out.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
        }
        return out
      }
    } catch {
      // Fallback to local dictionary.
    }
    return formatText(dict, fallback, key, params)
  }
}

function OrchestratorIcon({ size = 18 }: { size?: number }) {
  return <OrchestratorMark size={size} />
}

function WorkbenchRoot({ t, locale }: { t: TranslateFn; locale?: LocaleServiceLike }) {
  const liveT = useLiveTranslator(t, locale)
  const localeActive = locale?.getSnapshot?.()?.active ?? 'zh'
  return (
    <OrchestratorErrorBoundary t={liveT}>
      <Workbench t={liveT} localeActive={localeActive} />
    </OrchestratorErrorBoundary>
  )
}

function SettingsRoot({ t, locale }: { t: TranslateFn; locale?: LocaleServiceLike }) {
  const liveT = useLiveTranslator(t, locale)
  const localeActive = locale?.getSnapshot?.()?.active ?? 'zh'
  return (
    <OrchestratorErrorBoundary t={liveT}>
      <SettingsPanel t={liveT} localeActive={localeActive} />
    </OrchestratorErrorBoundary>
  )
}

function installStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  let el = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = STYLE_ELEMENT_ID
    el.textContent = ORCHESTRATOR_CSS
    document.head?.appendChild(el)
  }
  return () => {
    const existing = document.getElementById(STYLE_ELEMENT_ID)
    existing?.remove()
  }
}

function openOrchestratorInspector(ctx: ClientContextLike, sessionId?: string): void {
  try {
    const sidebarRight = ctx.get?.('sidebarRight') as
      | { openTab?: (kind: string, opts?: Record<string, unknown>) => void }
      | undefined
    if (typeof sidebarRight?.openTab === 'function') {
      sidebarRight.openTab(SIDEBAR_TAB_KIND, sessionId ? { params: { sessionId } } : undefined)
      return
    }
  } catch {
    // Fallback to main panel.
  }
  try {
    const layout = ctx.get?.('layout') as { selectPanel?: (id: string) => void } | undefined
    layout?.selectPanel?.('dsh-orchestrator')
  } catch {
    // Ignore if unavailable.
  }
}

export function apply(ctx: ClientContextLike): void {
  ctx.effect(() => ctx.locale.register(ORCHESTRATOR_NS, { zh, en }), 'dsh-orchestrator: dictionaries')
  ctx.effect(() => installStyles(), 'dsh-orchestrator: styles')

  const t = ctx.locale.bind(ORCHESTRATOR_NS)

  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: 'dsh-orchestrator',
        order: 15,
        locale: ORCHESTRATOR_NS,
        label: () => t('panel'),
      },
      props => <OrchestratorIcon size={typeof props.size === 'number' ? props.size : 18} />,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: 'dsh-orchestrator',
        locale: ORCHESTRATOR_NS,
        inject: () => ({ t, locale: ctx.locale }),
      },
      props => (
        <WorkbenchRoot
          t={(props.t as TranslateFn) ?? t}
          locale={(props.locale as LocaleServiceLike) ?? ctx.locale}
        />
      ),
    ),
  )

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'dsh-orchestrator',
        order: 38,
        locale: ORCHESTRATOR_NS,
        label: () => t('settingsNav'),
        inject: () => ({ t, locale: ctx.locale }),
      },
      props => (
        <SettingsRoot
          t={(props.t as TranslateFn) ?? t}
          locale={(props.locale as LocaleServiceLike) ?? ctx.locale}
        />
      ),
    ),
  )

  ctx.slots.inject('conversation.input.model.options', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.model.options',
        id: 'dsh-orchestrator-config',
        order: 90,
        locale: ORCHESTRATOR_NS,
        inject: (sessionId?: string) => ({ sessionId }),
      },
      props => {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined
        const locked = Boolean(props.locked)
        const dismiss = props.dismiss as (() => void) | undefined
        const reportFailure = props.reportFailure as ((message: string) => void) | undefined
        const liveT = useLiveTranslator(t, ctx.locale)
        const localeActive = ctx.locale.getSnapshot?.()?.active ?? 'zh'
        return (
          <ModelPickerOrchestratorOptions
            sessionId={sessionId}
            locked={locked}
            dismiss={dismiss}
            reportFailure={reportFailure}
            localeActive={localeActive}
            t={liveT}
            onOpenSettings={() => {
              const layout = ctx.get?.('layout') as { selectPanel?: (id: string) => void } | undefined
              layout?.selectPanel?.('dsh-orchestrator')
            }}
          />
        )
      },
    ),
  )

  ctx.slots.inject('conversation.chat.turnTail', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.turnTail',
        id: 'dsh-orchestrator-turn-attribution',
        order: 35,
        locale: ORCHESTRATOR_NS,
        inject: (sessionId?: string) => ({ sessionId }),
      },
      props => {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined
        const turn = typeof props.turn === 'number' ? props.turn : undefined
        const liveT = useLiveTranslator(t, ctx.locale)
        return (
          <TurnAttributionStrip
            sessionId={sessionId}
            turn={turn}
            onInspect={() => openOrchestratorInspector(ctx, sessionId)}
            t={liveT}
          />
        )
      },
    ),
  )

  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'dsh-orchestrator-header-pill',
        order: 15,
        locale: ORCHESTRATOR_NS,
        inject: (sessionId?: string) => ({ sessionId }),
      },
      props => {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined
        const liveT = useLiveTranslator(t, ctx.locale)
        const localeActive = ctx.locale.getSnapshot?.()?.active ?? 'zh'
        return (
          <SessionHeaderPill
            sessionId={sessionId}
            localeActive={localeActive}
            onOpenSidebar={() => openOrchestratorInspector(ctx, sessionId)}
            t={liveT}
          />
        )
      },
    ),
  )

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRightTabs'], raw => {
      try {
        const tabs = raw.sidebarRightTabs as SidebarRightTabsLike | undefined
        const slots = (raw.slots as SlotsServiceLike | undefined) ?? ctx.slots
        if (!tabs || typeof tabs.register !== 'function') return
        const disposeType = tabs.register({
          id: SIDEBAR_TAB_ID,
          kind: SIDEBAR_TAB_KIND,
          title: () => t('sidebar.tabTitle'),
          guide: [
            {
              order: 25,
              title: () => t('sidebar.tabTitle'),
              icon: OrchestratorIcon,
            },
          ],
        })
        const disposeBody = slots.inject('sidebar.right.pane.tab', () =>
          slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: SIDEBAR_TAB_ID,
              locale: ORCHESTRATOR_NS,
            },
            props => {
              const sessionId =
                typeof props.sessionId === 'string' ? props.sessionId : undefined
              const liveT = useLiveTranslator(t, ctx.locale)
              const localeActive = ctx.locale.getSnapshot?.()?.active ?? 'zh'
              return (
                <OrchestratorErrorBoundary t={liveT}>
                  <SessionSidebarPanel
                    sessionId={sessionId}
                    localeActive={localeActive}
                    t={liveT}
                  />
                </OrchestratorErrorBoundary>
              )
            },
          ),
        )
        return () => {
          disposeType()
          if (typeof disposeBody === 'function') disposeBody()
        }
      } catch {
        return
      }
    })
  }
}
