export const STYLE_ELEMENT_ID = 'dsh-orchestrator-styles'

export const ORCHESTRATOR_CSS = `
.dsh-orch-root,
.dsh-orch-settings-wrap,
.dsh-orch-sidebar-pane,
.dsh-orch-picker-panel,
.dsh-orch-turn-strip {
  --orch-bg: var(--dsw-alias-bg-base, #ffffff);
  --orch-surface: var(--dsw-alias-bg-layer-1, #f8fafc);
  --orch-surface-2: var(--dsw-alias-bg-layer-2, #f1f5f9);
  --orch-card: var(--dsw-alias-card-fill, #ffffff);
  --orch-card-hover: var(--dsw-alias-card-fill-hover, #f8fafc);
  --orch-border: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.09));
  --orch-border-strong: var(--dsw-alias-border-l3, rgba(15, 23, 42, 0.16));
  --orch-text: var(--dsw-alias-label-primary, #0f172a);
  --orch-text-2: var(--dsw-alias-label-secondary, #475569);
  --orch-text-3: var(--dsw-alias-label-tertiary, #94a3b8);
  --orch-brand: var(--dsw-alias-brand-primary, #3b6ff5);
  --orch-brand-fill: var(--dsw-alias-button-primary-fill, #3b6ff5);
  --orch-brand-hover: var(--dsw-alias-button-primary-hover, #2b5ce0);
  --orch-on-brand: var(--dsw-alias-label-on-color, #ffffff);
  --orch-hover: var(--dsw-alias-interactive-bg-hover, rgba(15, 23, 42, 0.045));
  --orch-active: var(--dsw-alias-interactive-bg-active, rgba(59, 111, 245, 0.1));
  --orch-code-bg: var(--dsw-alias-markdown-code-block, rgba(15, 23, 42, 0.04));
  --orch-code-banner: var(--dsw-alias-markdown-code-block-banner, rgba(15, 23, 42, 0.06));
  --orch-success: var(--dsw-alias-state-success-primary, #10b981);
  --orch-warn: var(--dsw-alias-state-warn-primary, #f59e0b);
  --orch-error: var(--dsw-alias-state-error-primary, #ef4444);
  --orch-planner: #5b6ef5;
  --orch-executor: #0ea57a;
  --orch-reviewer: #8b5cf6;
  --orch-font: var(--dsh-font-family-text, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  --orch-mono: var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  --orch-radius: var(--dsw-radius-lg, 12px);
  --orch-radius-md: var(--dsw-radius-md, 9px);
}

.dsh-orch-root {
  color: var(--orch-text);
  font-family: var(--orch-font);
  background: var(--orch-bg);
  height: 100%;
  width: 100%;
  display: flex;
  overflow: hidden;
  box-sizing: border-box;
  font-size: 13.5px;
  line-height: 1.55;
}

.dsh-orch-root *,
.dsh-orch-root *::before,
.dsh-orch-root *::after {
  box-sizing: border-box;
}

.dsh-orch-rail {
  width: 268px;
  flex-shrink: 0;
  border-right: 1px solid var(--orch-border);
  background: var(--orch-surface);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.dsh-orch-rail-head {
  padding: 16px 14px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsh-orch-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  font-weight: 600;
  font-size: 14px;
  letter-spacing: -0.01em;
}

.dsh-orch-brand-icon {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--orch-brand) 12%, transparent);
  color: var(--orch-brand);
}

.dsh-orch-rail-filters {
  display: flex;
  gap: 4px;
  padding: 0 14px 10px;
}

.dsh-orch-chip-tab {
  border: none;
  background: transparent;
  color: var(--orch-text-2);
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 999px;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}

.dsh-orch-chip-tab:hover {
  background: var(--orch-hover);
  color: var(--orch-text);
}

.dsh-orch-chip-tab[data-active="true"] {
  background: var(--orch-active);
  color: var(--orch-brand);
  font-weight: 600;
}

.dsh-orch-rail-list {
  flex: 1;
  overflow-y: auto;
  padding: 2px 10px 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsh-orch-run-item {
  width: 100%;
  text-align: left;
  border: 1px solid transparent;
  background: transparent;
  border-radius: var(--orch-radius-md);
  padding: 10px 11px;
  cursor: pointer;
  color: var(--orch-text);
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: background 140ms ease, border-color 140ms ease;
  position: relative;
}

.dsh-orch-run-item:hover {
  background: var(--orch-hover);
}

.dsh-orch-run-item[data-selected="true"] {
  background: var(--orch-card);
  border-color: var(--orch-border-strong);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.dsh-orch-run-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsh-orch-run-title {
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}

.dsh-orch-run-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--orch-text-3);
  font-variant-numeric: tabular-nums;
}

.dsh-orch-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  background: var(--orch-bg);
}

.dsh-orch-container {
  width: 100%;
  max-width: 920px;
  margin: 0 auto;
  padding: 28px 32px 56px;
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.dsh-orch-header-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.dsh-orch-h1 {
  margin: 0;
  font-size: 21px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--orch-text);
}

.dsh-orch-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--orch-text-2);
}

.dsh-orch-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 8px;
  border: 1px solid var(--orch-border-strong);
  background: var(--orch-card);
  color: var(--orch-text);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  padding: 6px 12px;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
  white-space: nowrap;
}

.dsh-orch-btn:hover:not(:disabled) {
  background: var(--orch-hover);
}

.dsh-orch-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.dsh-orch-btn-primary {
  background: var(--orch-brand-fill);
  border-color: transparent;
  color: var(--orch-on-brand);
  font-weight: 600;
  padding: 7px 15px;
}

.dsh-orch-btn-primary:hover:not(:disabled) {
  background: var(--orch-brand-hover);
}

.dsh-orch-btn-danger {
  color: var(--orch-error);
  border-color: color-mix(in srgb, var(--orch-error) 35%, transparent);
  background: color-mix(in srgb, var(--orch-error) 6%, transparent);
}

.dsh-orch-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--orch-error) 12%, transparent);
}

.dsh-orch-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--orch-text-2);
  padding: 5px 8px;
}

.dsh-orch-btn-ghost:hover:not(:disabled) {
  background: var(--orch-hover);
  color: var(--orch-text);
}

.dsh-orch-card {
  border: 1px solid var(--orch-border);
  background: var(--orch-card);
  border-radius: var(--orch-radius);
  padding: 16px 18px;
}

.dsh-orch-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.dsh-orch-mode-card {
  text-align: left;
  border: 1px solid var(--orch-border);
  background: var(--orch-card);
  border-radius: var(--orch-radius);
  padding: 15px 16px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 8px;
  color: var(--orch-text);
  transition: border-color 150ms ease, background 150ms ease, box-shadow 150ms ease;
}

.dsh-orch-mode-card:hover {
  background: var(--orch-card-hover);
  border-color: var(--orch-border-strong);
}

.dsh-orch-mode-card[data-selected="true"] {
  border-color: var(--orch-brand);
  background: color-mix(in srgb, var(--orch-brand) 5%, var(--orch-card));
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--orch-brand) 25%, transparent);
}

.dsh-orch-mode-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsh-orch-mode-name {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
}

.dsh-orch-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 550;
  background: var(--orch-surface-2);
  color: var(--orch-text-2);
  white-space: nowrap;
}

.dsh-orch-badge[data-tone="brand"] {
  background: color-mix(in srgb, var(--orch-brand) 12%, transparent);
  color: var(--orch-brand);
}

.dsh-orch-badge[data-tone="success"] {
  background: color-mix(in srgb, var(--orch-success) 13%, transparent);
  color: var(--orch-success);
}

.dsh-orch-badge[data-tone="warn"] {
  background: color-mix(in srgb, var(--orch-warn) 15%, transparent);
  color: color-mix(in srgb, var(--orch-warn) 85%, #000);
}

.dsh-orch-badge[data-tone="error"] {
  background: color-mix(in srgb, var(--orch-error) 13%, transparent);
  color: var(--orch-error);
}

.dsh-orch-role-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}

.dsh-orch-role-card {
  border: 1px solid var(--orch-border);
  background: var(--orch-card);
  border-radius: var(--orch-radius);
  padding: 14px 15px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dsh-orch-role-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dsh-orch-role-dot {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.dsh-orch-role-dot[data-role="planner"] {
  background: color-mix(in srgb, var(--orch-planner) 13%, transparent);
  color: var(--orch-planner);
}

.dsh-orch-role-dot[data-role="executor"] {
  background: color-mix(in srgb, var(--orch-executor) 13%, transparent);
  color: var(--orch-executor);
}

.dsh-orch-role-dot[data-role="reviewer"] {
  background: color-mix(in srgb, var(--orch-reviewer) 13%, transparent);
  color: var(--orch-reviewer);
}

.dsh-orch-select,
.dsh-orch-input,
.dsh-orch-textarea {
  width: 100%;
  border: 1px solid var(--orch-border-strong);
  background: var(--orch-surface);
  color: var(--orch-text);
  border-radius: 8px;
  font-family: inherit;
  font-size: 12.5px;
  padding: 7px 10px;
  outline: none;
  transition: border-color 140ms ease, background 140ms ease;
}

.dsh-orch-select:focus,
.dsh-orch-input:focus,
.dsh-orch-textarea:focus {
  border-color: var(--orch-brand);
  background: var(--orch-card);
}

.dsh-orch-textarea {
  resize: vertical;
  min-height: 112px;
  font-size: 13.5px;
  line-height: 1.6;
  padding: 12px 14px;
}

.dsh-orch-effort-row {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.dsh-orch-pill-btn {
  border: 1px solid var(--orch-border);
  background: var(--orch-surface);
  color: var(--orch-text-2);
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: all 120ms ease;
}

.dsh-orch-pill-btn:hover {
  border-color: var(--orch-border-strong);
  color: var(--orch-text);
}

.dsh-orch-pill-btn[data-active="true"] {
  border-color: var(--orch-brand);
  background: color-mix(in srgb, var(--orch-brand) 12%, transparent);
  color: var(--orch-brand);
  font-weight: 600;
}

.dsh-orch-policy-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px 20px;
  padding-top: 12px;
  border-top: 1px solid var(--orch-border);
  margin-top: 10px;
}

.dsh-orch-toggle-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  cursor: pointer;
}

.dsh-orch-switch {
  width: 34px;
  height: 19px;
  border-radius: 999px;
  background: var(--orch-border-strong);
  position: relative;
  flex-shrink: 0;
  transition: background 150ms ease;
  border: none;
  cursor: pointer;
  padding: 0;
}

.dsh-orch-switch[data-checked="true"] {
  background: var(--orch-brand);
}

.dsh-orch-switch-thumb {
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #ffffff);
  position: absolute;
  top: 2px;
  left: 2px;
  transition: transform 150ms ease;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
}

.dsh-orch-switch[data-checked="true"] .dsh-orch-switch-thumb {
  transform: translateX(15px);
}

.dsh-orch-stepper {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px;
  border: 1px solid var(--orch-border);
  background: var(--orch-surface);
  border-radius: var(--orch-radius);
  overflow-x: auto;
}

.dsh-orch-step-node {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 11px;
  border-radius: 8px;
  background: var(--orch-card);
  border: 1px solid var(--orch-border);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.dsh-orch-step-node[data-status="running"] {
  border-color: var(--orch-brand);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--orch-brand) 20%, transparent);
}

.dsh-orch-step-arrow {
  color: var(--orch-text-3);
  font-size: 12px;
  flex-shrink: 0;
}

.dsh-orch-pulse-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--orch-brand);
  display: inline-block;
  animation: dshOrchPulse 1.4s ease-in-out infinite;
}

@keyframes dshOrchPulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.82); }
}

.dsh-orch-stage-card {
  border: 1px solid var(--orch-border);
  background: var(--orch-card);
  border-radius: var(--orch-radius);
  overflow: hidden;
}

.dsh-orch-stage-head {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border-bottom: 1px solid var(--orch-border);
  background: var(--orch-surface);
  flex-wrap: wrap;
}

.dsh-orch-stage-body {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.dsh-orch-disclosure {
  border: 1px solid var(--orch-border);
  border-radius: 9px;
  background: var(--orch-surface);
  overflow: hidden;
}

.dsh-orch-disclosure-trigger {
  width: 100%;
  border: none;
  background: transparent;
  color: var(--orch-text-2);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 8px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
}

.dsh-orch-disclosure-trigger:hover {
  background: var(--orch-hover);
  color: var(--orch-text);
}

.dsh-orch-disclosure-body {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--orch-border);
  font-size: 12.5px;
  color: var(--orch-text-2);
  white-space: pre-wrap;
  max-height: 320px;
  overflow-y: auto;
  font-family: var(--orch-mono);
  line-height: 1.55;
}

.dsh-orch-tool-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dsh-orch-tool-row {
  border: 1px solid var(--orch-border);
  border-radius: 8px;
  background: var(--orch-surface);
  font-size: 12px;
}

.dsh-orch-tool-summary {
  width: 100%;
  border: none;
  background: transparent;
  color: var(--orch-text);
  font-family: var(--orch-mono);
  font-size: 11.5px;
  padding: 6px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
  text-align: left;
}

.dsh-orch-tool-detail {
  border-top: 1px solid var(--orch-border);
  padding: 8px 10px;
  font-family: var(--orch-mono);
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
  color: var(--orch-text-2);
}

.dsh-orch-subcard {
  border: 1px solid var(--orch-border);
  background: var(--orch-surface);
  border-radius: 10px;
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dsh-orch-gate-banner {
  border: 1px solid color-mix(in srgb, var(--orch-warn) 45%, transparent);
  background: color-mix(in srgb, var(--orch-warn) 8%, var(--orch-card));
  border-radius: var(--orch-radius);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsh-orch-md {
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--orch-text);
  word-break: break-word;
}

.dsh-orch-md h1, .dsh-orch-md h2, .dsh-orch-md h3, .dsh-orch-md h4 {
  margin: 14px 0 6px;
  font-weight: 600;
  line-height: 1.35;
}

.dsh-orch-md h1 { font-size: 17px; }
.dsh-orch-md h2 { font-size: 15px; }
.dsh-orch-md h3 { font-size: 14px; }
.dsh-orch-md p { margin: 6px 0; }
.dsh-orch-md ul, .dsh-orch-md ol { margin: 6px 0; padding-left: 20px; }
.dsh-orch-md li { margin: 3px 0; }
.dsh-orch-md blockquote {
  margin: 8px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--orch-border-strong);
  color: var(--orch-text-2);
}

.dsh-orch-md code {
  font-family: var(--orch-mono);
  font-size: 12px;
  background: var(--dsw-alias-markdown-inline-code, var(--orch-code-bg));
  padding: 1px 5px;
  border-radius: 5px;
}

.dsh-orch-codeblock {
  border: 1px solid var(--orch-border);
  border-radius: 9px;
  overflow: hidden;
  margin: 8px 0;
  background: var(--orch-code-bg);
}

.dsh-orch-codeblock-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 10px;
  background: var(--orch-code-banner);
  font-family: var(--orch-mono);
  font-size: 11px;
  color: var(--orch-text-2);
}

.dsh-orch-codeblock pre {
  margin: 0;
  padding: 10px 12px;
  overflow-x: auto;
  font-family: var(--orch-mono);
  font-size: 12px;
  line-height: 1.5;
}

.dsh-orch-table-wrap {
  overflow-x: auto;
  margin: 8px 0;
}

.dsh-orch-md table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.dsh-orch-md th, .dsh-orch-md td {
  border: 1px solid var(--orch-border);
  padding: 6px 10px;
  text-align: left;
}

.dsh-orch-md th {
  background: var(--orch-surface);
  font-weight: 600;
}

.dsh-orch-settings-wrap {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 6px 2px 28px;
  max-width: 820px;
  color: var(--orch-text);
  font-family: var(--orch-font);
}

@media (max-width: 820px) {
  .dsh-orch-root {
    flex-direction: column;
  }
  .dsh-orch-rail {
    width: 100%;
    max-height: 210px;
    border-right: none;
    border-bottom: 1px solid var(--orch-border);
  }
  .dsh-orch-container {
    padding: 18px 16px 40px;
  }
  .dsh-orch-mode-grid {
    grid-template-columns: 1fr;
  }
}

.dsh-orch-bridge-banner {
  border: 1px solid color-mix(in srgb, var(--orch-brand) 28%, var(--orch-border));
  background: color-mix(in srgb, var(--orch-brand) 4%, var(--orch-card));
  border-radius: var(--orch-radius);
  padding: 13px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dsh-orch-bridge-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.dsh-orch-bridge-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid var(--orch-border);
  background: var(--orch-surface);
  font-size: 12px;
  color: var(--orch-text-2);
}

.dsh-orch-preset-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}

.dsh-orch-preset-card {
  text-align: left;
  border: 1px solid var(--orch-border);
  background: var(--orch-surface);
  border-radius: var(--orch-radius-md);
  padding: 11px 13px;
  cursor: pointer;
  color: var(--orch-text);
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color 140ms ease, background 140ms ease;
}

.dsh-orch-preset-card:hover {
  background: var(--orch-card-hover);
  border-color: var(--orch-border-strong);
}

.dsh-orch-preset-card[data-selected="true"] {
  border-color: var(--orch-brand);
  background: color-mix(in srgb, var(--orch-brand) 6%, var(--orch-card));
}

.dsh-orch-role-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--orch-border);
  padding-bottom: 10px;
}

.dsh-orch-picker-shortcut {
  box-sizing: border-box;
  width: 100%;
  min-height: 34px;
  padding: 6px 10px;
  margin-top: 4px;
  border: none;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.08));
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary, #0f172a);
  font-family: var(--dsh-font-family-text, system-ui, sans-serif);
  font-size: 12.5px;
  font-weight: 500;
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  text-align: left;
}

.dsh-orch-picker-shortcut:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(15, 23, 42, 0.05));
}

.dsh-orch-nav-tabs {
  display: flex;
  gap: 4px;
  padding: 0 14px 10px;
  border-bottom: 1px solid var(--orch-border);
}

.dsh-orch-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
  gap: 10px;
}

.dsh-orch-kpi-card {
  border: 1px solid var(--orch-border);
  background: var(--orch-card);
  border-radius: var(--orch-radius-md);
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsh-orch-kpi-val {
  font-size: 20px;
  font-weight: 650;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  font-family: var(--orch-mono);
}

.dsh-orch-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}

.dsh-orch-table th,
.dsh-orch-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--orch-border);
  text-align: left;
  white-space: nowrap;
}

.dsh-orch-table th {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--orch-text-3);
}

.dsh-orch-share-bar {
  width: 68px;
  height: 5px;
  border-radius: 99px;
  background: var(--orch-surface-2);
  overflow: hidden;
  display: inline-block;
  vertical-align: middle;
  margin-right: 6px;
}

.dsh-orch-turn-strip {
  margin-top: 6px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.08));
  background: var(--dsw-alias-bg-layer-1, rgba(15, 23, 42, 0.02));
  color: var(--dsw-alias-label-secondary, #475569);
  font-family: var(--dsh-font-family-text, system-ui, sans-serif);
  font-size: 11.5px;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.dsh-orch-turn-strip-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--dsw-alias-bg-layer-2, rgba(15, 23, 42, 0.05));
  font-family: var(--dsh-font-family-code, ui-monospace, monospace);
  font-size: 11px;
  color: var(--dsw-alias-label-primary, #0f172a);
}

.dsh-orch-header-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.1));
  background: var(--dsw-alias-bg-layer-1, rgba(15, 23, 42, 0.03));
  color: var(--dsw-alias-label-primary, #0f172a);
  font-family: var(--dsh-font-family-text, system-ui, sans-serif);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.dsh-orch-header-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(15, 23, 42, 0.06));
}

.dsh-orch-sidebar-pane {
  height: 100%;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--dsw-alias-label-primary, #0f172a);
  font-family: var(--dsh-font-family-text, system-ui, sans-serif);
  font-size: 12.5px;
  box-sizing: border-box;
}

.dsh-orch-picker-panel {
  margin-top: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.08));
  display: flex;
  flex-direction: column;
  gap: 7px;
  font-family: var(--orch-font);
  color: var(--orch-text);
}

.dsh-orch-picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--orch-text-2);
}

.dsh-orch-picker-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 0 4px;
}

.dsh-orch-picker-pill {
  border: 1px solid var(--orch-border);
  background: var(--orch-surface);
  color: var(--orch-text-2);
  border-radius: 6px;
  padding: 3px 8px;
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease, color 120ms ease;
}

.dsh-orch-picker-pill:hover {
  border-color: var(--orch-border-strong);
  color: var(--orch-text);
  background: var(--orch-hover);
}

.dsh-orch-picker-pill[data-active="true"] {
  border-color: var(--orch-brand);
  background: color-mix(in srgb, var(--orch-brand) 12%, transparent);
  color: var(--orch-brand);
  font-weight: 600;
}

.dsh-orch-picker-extra {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 0 4px;
}

.dsh-orch-picker-extra-toggle {
  border: none;
  background: transparent;
  padding: 2px 0;
  font-family: inherit;
  font-size: 11px;
  color: var(--orch-text-3);
  cursor: pointer;
  text-align: left;
}

.dsh-orch-picker-extra-toggle:hover {
  color: var(--orch-text-2);
}

.dsh-orch-override-banner {
  border: 1px solid color-mix(in srgb, var(--orch-warn) 40%, var(--orch-border));
  background: color-mix(in srgb, var(--orch-warn) 8%, var(--orch-card));
  border-radius: var(--orch-radius-md);
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.dsh-orch-pricing-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.dsh-orch-pricing-table th,
.dsh-orch-pricing-table td {
  padding: 6px 6px;
  border-bottom: 1px solid var(--orch-border);
  text-align: left;
  vertical-align: middle;
}

.dsh-orch-pricing-table th {
  font-size: 11px;
  font-weight: 600;
  color: var(--orch-text-3);
  white-space: nowrap;
}

.dsh-orch-pricing-num {
  width: 78px;
  font-family: var(--orch-mono);
  text-align: right;
  padding: 5px 7px;
}
`
