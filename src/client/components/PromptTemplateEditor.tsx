import { useState } from 'react'
import {
  BUILTIN_PROMPT_TEMPLATES,
  getPromptTemplatePreset,
} from '../../shared/prompt-templates.js'
import type { OrchestratorSettings, StageRole } from '../../shared/types.js'
import type { TranslateFn } from '../i18n.js'
import { BrainIcon, ShieldCheckIcon, SparklesIcon, ZapIcon } from '../icons.js'

interface PromptTemplateEditorProps {
  settings: OrchestratorSettings
  localeActive?: string
  onChange: (next: OrchestratorSettings) => void
  t: TranslateFn
}

const ROLE_ICON: Record<StageRole, typeof BrainIcon> = {
  planner: BrainIcon,
  executor: ZapIcon,
  reviewer: ShieldCheckIcon,
}

export function PromptTemplateEditor({
  settings,
  localeActive = 'zh',
  onChange,
  t,
}: PromptTemplateEditorProps) {
  const [activeRole, setActiveRole] = useState<StageRole>('planner')
  const lang: 'zh' | 'en' = localeActive.startsWith('en') ? 'en' : 'zh'

  const activePreset = getPromptTemplatePreset(settings.promptTemplateId)
  const customRoleText = settings.rolePrompts?.[activeRole]
  const isRoleCustomized = typeof customRoleText === 'string' && customRoleText.trim().length > 0
  const displayedPrompt = isRoleCustomized ? customRoleText! : activePreset.roles[activeRole]
  const anyCustomized =
    Object.values(settings.rolePrompts ?? {}).some(v => typeof v === 'string' && v.trim().length > 0) ||
    Object.values(settings.promptOverrides ?? {}).some(
      v => typeof v === 'string' && v.trim().length > 0,
    )

  const handleRoleTextChange = (nextText: string) => {
    const trimmed = nextText.trim()
    const presetText = activePreset.roles[activeRole].trim()
    const nextRolePrompts = { ...(settings.rolePrompts ?? {}) }
    if (!trimmed || trimmed === presetText) {
      delete nextRolePrompts[activeRole]
    } else {
      nextRolePrompts[activeRole] = nextText
    }
    onChange({
      ...settings,
      rolePrompts: nextRolePrompts,
    })
  }

  const handleRestoreRole = () => {
    const nextRolePrompts = { ...(settings.rolePrompts ?? {}) }
    delete nextRolePrompts[activeRole]
    const nextOverrides = { ...(settings.promptOverrides ?? {}) }
    delete nextOverrides[activeRole]
    onChange({
      ...settings,
      rolePrompts: nextRolePrompts,
      promptOverrides: nextOverrides,
    })
  }

  const handleRestoreAll = () => {
    onChange({
      ...settings,
      rolePrompts: {},
      promptOverrides: {},
    })
  }

  return (
    <div className="dsh-orch-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 13.5 }}>
            <SparklesIcon size={14} style={{ color: 'var(--orch-brand)' }} />
            <span>{t('template.sectionTitle')}</span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--orch-text-3)', marginTop: 2 }}>
            {t('template.sectionHint')}
          </div>
        </div>
        {anyCustomized && (
          <button type="button" className="dsh-orch-btn" onClick={handleRestoreAll}>
            {t('template.restoreAll')}
          </button>
        )}
      </div>

      {/* Preset Selector */}
      <div className="dsh-orch-preset-grid">
        {BUILTIN_PROMPT_TEMPLATES.map(preset => {
          const selected = preset.id === activePreset.id
          return (
            <button
              key={preset.id}
              type="button"
              className="dsh-orch-preset-card"
              data-selected={selected}
              onClick={() =>
                onChange({
                  ...settings,
                  promptTemplateId: preset.id,
                })
              }
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>{preset.name[lang]}</span>
                <span className="dsh-orch-badge" data-tone={selected ? 'brand' : undefined}>
                  {preset.badge[lang]}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--orch-text-2)', lineHeight: 1.45 }}>
                {preset.description[lang]}
              </div>
            </button>
          )
        })}
      </div>

      {/* Role Tabs & Editable Template */}
      <div className="dsh-orch-role-tabs">
        {(['planner', 'executor', 'reviewer'] as const).map(role => {
          const Icon = ROLE_ICON[role]
          const modified =
            typeof settings.rolePrompts?.[role] === 'string' &&
            settings.rolePrompts[role]!.trim().length > 0
          return (
            <button
              key={role}
              type="button"
              className="dsh-orch-pill-btn"
              data-active={activeRole === role}
              onClick={() => setActiveRole(role)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 11px',
                fontSize: 12,
              }}
            >
              <Icon size={13} />
              <span>{t(`role.${role}`)}</span>
              {modified && <span className="dsh-orch-pulse-dot" style={{ animation: 'none' }} />}
            </button>
          )
        })}

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="dsh-orch-badge" data-tone={isRoleCustomized ? 'brand' : undefined}>
            {isRoleCustomized ? t('template.customized') : t('template.defaultActive')}
          </span>
          {(isRoleCustomized || Boolean(settings.promptOverrides?.[activeRole])) && (
            <button
              type="button"
              className="dsh-orch-btn-ghost"
              style={{ fontSize: 11.5 }}
              onClick={handleRestoreRole}
            >
              {t('template.restoreRole')}
            </button>
          )}
        </div>
      </div>

      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        <span style={{ fontSize: 12, fontWeight: 550, color: 'var(--orch-text-2)' }}>
          {t('template.rolePromptLabel')}
        </span>
        <textarea
          className="dsh-orch-textarea"
          style={{ minHeight: 148, fontSize: 12.5, fontFamily: 'var(--orch-mono)' }}
          value={displayedPrompt}
          onChange={e => handleRoleTextChange(e.target.value)}
        />
      </label>

      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        <span style={{ fontSize: 12, fontWeight: 550, color: 'var(--orch-text-2)' }}>
          {t('template.extraOverrideLabel')}
        </span>
        <textarea
          className="dsh-orch-textarea"
          style={{ minHeight: 54, padding: '8px 10px', fontSize: 12.5 }}
          value={settings.promptOverrides?.[activeRole] ?? ''}
          placeholder={t('template.extraOverridePlaceholder')}
          onChange={e =>
            onChange({
              ...settings,
              promptOverrides: {
                ...(settings.promptOverrides ?? {}),
                [activeRole]: e.target.value,
              },
            })
          }
        />
      </label>
    </div>
  )
}
