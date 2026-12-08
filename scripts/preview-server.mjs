import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, OrchestratorStore, UsageLedgerStore } from '../lib/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const PORT = Number(process.env.PORT || 4173)

const routes = []
const listeners = new Map()

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function makeMockLlm() {
  const modelsByProvider = {
    qodercn: [
      {
        provider: 'qodercn',
        id: 'dfmodel',
        name: 'DeepSeek Flagship (qodercn)',
        contextWindow: 128000,
        badge: { text: 'DSH', tone: 'brand' },
        reasoning: {
          efforts: [
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
            { id: 'max', name: 'Max' },
          ],
          defaultEffort: 'max',
        },
      },
      {
        provider: 'qodercn',
        id: 'gmodel',
        name: 'General Reasoning (qodercn)',
        contextWindow: 256000,
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      },
    ],
    a123: [
      {
        provider: 'a123',
        id: 'gemini-4-neon',
        name: 'gemini-4-neon',
        contextWindow: 1048576,
        reasoning: {
          efforts: [
            { id: 'low', name: 'low' },
            { id: 'medium', name: 'medium' },
            { id: 'high', name: 'high' },
            { id: 'xhigh', name: 'xhigh' },
          ],
          defaultEffort: 'high',
        },
      },
    ],
    'qwen-token-plan': [
      {
        provider: 'qwen-token-plan',
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        contextWindow: 1000000,
      },
    ],
  }

  const registeredAdapters = new Map()
  return {
    registerAdapter(providers, adapter) {
      for (const p of providers) registeredAdapters.set(p, adapter)
      const handle = () => {
        for (const p of providers) registeredAdapters.delete(p)
      }
      handle.replace = next => {
        for (const p of providers) registeredAdapters.delete(p)
        for (const p of next) registeredAdapters.set(p, adapter)
      }
      return handle
    },
    listProviders() {
      const builtIn = [
        { id: 'qodercn', name: 'Qoder CN Pool' },
        { id: 'a123', name: 'Google' },
        { id: 'qwen-token-plan', name: 'Qwen Token Plan' },
      ]
      for (const [id, ad] of registeredAdapters) {
        builtIn.push(ad.providerInfo(id))
      }
      return builtIn
    },
    async listModels(provider) {
      return (modelsByProvider[provider] || []).map(m => ({
        provider: m.provider,
        id: m.id,
        name: m.name,
        badge: m.badge,
      }))
    },
    async resolveModelInfo(provider, model) {
      const m = (modelsByProvider[provider] || []).find(item => item.id === model)
      if (!m) return { provider, id: model, name: model }
      return {
        provider: m.provider,
        id: m.id,
        name: m.name,
        context: { contextWindow: m.contextWindow },
        reasoning: m.reasoning,
      }
    },
    async prepareCall(config) {
      return {
        config,
        stream: opts => this.stream(opts),
      }
    },
    async *stream(opts) {
      const sys = opts.messages.find(m => m.role === 'system')?.content?.[0]?.text || ''
      const user = opts.messages.find(m => m.role === 'user')?.content?.[0]?.text || ''
      const isFinalCheck = sys.includes('Final Spot-Check')
      const isPlanner = !isFinalCheck && sys.includes('Layer 1: Planner')
      const isReviewer = isFinalCheck || sys.includes('Layer 3: Reviewer')
      const isRound2 = user.includes('Round 2') || user.includes('Revision Request')

      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      const thought = isPlanner
        ? 'Analyzing requirements, checking workspace topology, and breaking down concrete milestones...'
        : isReviewer
          ? 'Independently checking implementation completeness, edge cases, and verification evidence...'
          : 'Executing planned steps cleanly and validating final output...'
      for (const word of thought.split(' ')) {
        await delay(35)
        yield { type: 'reasoning-delta', index: 0, text: `${word} ` }
      }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: thought } }

      yield { type: 'block-start', index: 1, blockType: 'text' }
      let reply = ''
      if (isPlanner) {
        reply = [
          '### 实现规划',
          '',
          '已完成目标分析与模块拆分，建议按以下步骤执行：',
          '',
          '```orchestrator-plan',
          JSON.stringify(
            {
              summary: '按模块化结构拆解任务，依次完成实现与验证。',
              steps: [
                { id: 'S1', title: '梳理核心数据结构与边界条件', detail: '确认接口契约与异常处理策略' },
                { id: 'S2', title: '实施核心功能代码', detail: '保持职责单一与低耦合' },
                { id: 'S3', title: '运行检查与测试', detail: '确认所有用例通过且无回归' },
              ],
              acceptanceCriteria: ['逻辑完整、无未处理边界异常', '输出结构清晰可直接交付'],
              risks: ['需要避免破坏现有接口兼容'],
            },
            null,
            2,
          ),
          '```',
        ].join('\n')
      } else if (isReviewer) {
        const verdict = isRound2 ? 'APPROVE' : 'REQUEST_CHANGES'
        const score = isRound2 ? 94 : 74
        reply = [
          `### 审查报告（${verdict}）`,
          '',
          isRound2 ? '第二轮复核确认问题已全部修复，准予通过。' : '发现一处边界校验待补齐，建议返工修正。',
          '',
          '```orchestrator-review',
          JSON.stringify(
            {
              verdict,
              score,
              summary: isRound2
                ? '实现完备，测试覆盖到位。'
                : '主体功能完整，但缺少边界条件校验说明。',
              dimensions: [
                { name: 'Completeness', score: isRound2 ? 95 : 80 },
                { name: 'Correctness', score: isRound2 ? 93 : 68 },
              ],
              findings: isRound2
                ? []
                : [
                    {
                      severity: 'major',
                      title: '补充空值与超时边界处理',
                      detail: '请在实施报告中明确边界兜底逻辑与验证结果。',
                      suggestion: '增加边界用例说明并复测',
                    },
                  ],
              revisionInstructions: isRound2 ? '' : '补充边界情况处理与复测输出。',
            },
            null,
            2,
          ),
          '```',
        ].join('\n')
      } else {
        reply = [
          '### 执行结果',
          '',
          isRound2
            ? '已根据审查意见补充了边界校验与异常兜底逻辑，并完成复测。'
            : '已按计划完成全部核心步骤与自检。',
          '',
          '- 状态：全部计划步骤已完成',
          '- 结论：结构清晰，可直接用于下一步审查或交付。',
        ].join('\n')
      }

      for (const chunk of reply.match(/.{1,18}/gs) || [reply]) {
        await delay(20)
        yield { type: 'text-delta', index: 1, text: chunk }
      }
      yield { type: 'block-end', index: 1, block: { type: 'text', text: reply } }
      yield {
        type: 'usage',
        usage: { inputTokens: 420, outputTokens: 280, cacheReadTokens: 320, totalTokens: 1020 },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

const previewDataDir = path.join(os.tmpdir(), 'dsh-orchestrator-preview')

// Seed realistic multi-day usage & per-turn attribution records when preview store is empty
const seedLedger = new UsageLedgerStore(previewDataDir)
if (seedLedger.listEntries().length === 0) {
  const now = Date.now()
  const hr = 3600 * 1000
  const samples = [
    {
      timestamp: now - 3 * 24 * hr,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'demo-session-1',
      turn: 1,
      turnPromptPreview: '重构鉴权中间件并补充完整的单元测试',
      round: 1,
      role: 'planner',
      phase: 'planning',
      provider: 'a123',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      inputTokens: 1450,
      outputTokens: 620,
      cacheReadTokens: 800,
      cacheWriteTokens: 400,
      totalTokens: 3270,
      durationMs: 2400,
      status: 'completed',
    },
    {
      timestamp: now - 3 * 24 * hr + 3000,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'demo-session-1',
      turn: 1,
      turnPromptPreview: '重构鉴权中间件并补充完整的单元测试',
      round: 1,
      role: 'executor',
      phase: 'executing',
      provider: 'qwen-token-plan',
      model: 'deepseek-v4.1-flash',
      inputTokens: 3200,
      outputTokens: 1850,
      cacheReadTokens: 2100,
      cacheWriteTokens: 0,
      totalTokens: 7150,
      durationMs: 4100,
      status: 'completed',
    },
    {
      timestamp: now - 3 * 24 * hr + 8000,
      source: 'chat',
      mode: 'three-layer',
      sessionId: 'demo-session-1',
      turn: 1,
      turnPromptPreview: '重构鉴权中间件并补充完整的单元测试',
      round: 1,
      role: 'reviewer',
      phase: 'reviewing',
      provider: 'qodercn',
      model: 'dfmodel',
      reasoningEffort: 'max',
      inputTokens: 2600,
      outputTokens: 540,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      totalTokens: 4640,
      durationMs: 2900,
      status: 'completed',
      verdict: 'APPROVE',
      score: 95,
    },
    {
      timestamp: now - 4 * hr,
      source: 'chat',
      mode: 'two-layer',
      sessionId: 'demo-session-1',
      turn: 2,
      turnPromptPreview: '修复端口冲突时的优雅退出与日志清理逻辑',
      round: 1,
      role: 'planner',
      phase: 'planning',
      provider: 'qodercn',
      model: 'dfmodel',
      inputTokens: 980,
      outputTokens: 340,
      cacheReadTokens: 450,
      cacheWriteTokens: 0,
      totalTokens: 1770,
      durationMs: 1650,
      status: 'completed',
    },
    {
      timestamp: now - 4 * hr + 2000,
      source: 'chat',
      mode: 'two-layer',
      sessionId: 'demo-session-1',
      turn: 2,
      turnPromptPreview: '修复端口冲突时的优雅退出与日志清理逻辑',
      round: 1,
      role: 'executor',
      phase: 'executing',
      provider: 'qwen-token-plan',
      model: 'deepseek-v4.1-flash',
      inputTokens: 2100,
      outputTokens: 920,
      cacheReadTokens: 1200,
      cacheWriteTokens: 0,
      totalTokens: 4220,
      durationMs: 2800,
      status: 'completed',
    },
  ]
  for (const s of samples) seedLedger.record(s)
}

const seedStore = new OrchestratorStore(previewDataDir)
const curSettings = seedStore.getSettings()
if (!curSettings.pricing || curSettings.pricing.rules.length === 0) {
  seedStore.saveSettings({
    ...curSettings,
    pricing: {
      displayCurrency: 'CNY',
      usdToCnyRate: 7.2,
      rules: [
        {
          id: 'seed-gemini',
          provider: 'a123',
          model: 'gemini-4-neon',
          currency: 'USD',
          inputPerMillion: 1.25,
          outputPerMillion: 10,
          cacheReadPerMillion: 0.31,
          label: 'Google Gemini Ref',
        },
        {
          id: 'seed-deepseek-flash',
          provider: 'qwen-token-plan',
          model: 'deepseek-v4.1-flash',
          currency: 'CNY',
          inputPerMillion: 1.5,
          outputPerMillion: 6,
          cacheReadPerMillion: 0.15,
          label: 'Qwen DeepSeek Flash',
        },
        {
          id: 'seed-dfmodel',
          provider: 'qodercn',
          model: 'dfmodel',
          currency: 'CNY',
          inputPerMillion: 2,
          outputPerMillion: 8,
          cacheReadPerMillion: 0.2,
          label: 'Qoder DFModel',
        },
      ],
    },
  })
}

const mockCtx = {
  llm: makeMockLlm(),
  logger: console,
  effect(cb) {
    const dispose = cb()
    return () => {
      if (typeof dispose === 'function') void dispose()
    }
  },
  on(event, fn) {
    const set = listeners.get(event) || new Set()
    set.add(fn)
    listeners.set(event, set)
    return () => set.delete(fn)
  },
  inject(deps, cb) {
    if (deps.includes('webServer')) {
      cb({
        ...mockCtx,
        webServer: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        },
      })
    }
      if (deps.includes('tools')) {
        cb({
          ...mockCtx,
          tools: {
            register() {
              return () => {}
            },
          },
        })
      }
      return () => {}
    },
  get(key) {
    if (key === 'agentDefaultModel') {
      return {
        currentSelection: () => ({
          provider: 'qodercn',
          model: 'dfmodel',
          reasoningEffort: 'max',
        }),
      }
    }
    if (key === 'workspaceRegistry') {
      return {
        list: () => [{ id: 'ws-1', title: 'dsh-orchestrator', path: rootDir }],
      }
    }
    if (key === 'workingDirectory') {
      return { defaultDirectory: rootDir }
    }
    return undefined
  },
}

apply(mockCtx, { dataDir: previewDataDir })

const previewHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DSH Orchestrator · Preview</title>
  <style>
    html, body, #app { margin: 0; padding: 0; height: 100%; width: 100%; }
    :root {
      --dsw-alias-bg-base: #ffffff;
      --dsw-alias-bg-layer-1: #f8fafc;
      --dsw-alias-bg-layer-2: #f1f5f9;
      --dsw-alias-card-fill: #ffffff;
      --dsw-alias-card-fill-hover: #f8fafc;
      --dsw-alias-border-l2: rgba(15, 23, 42, 0.09);
      --dsw-alias-border-l3: rgba(15, 23, 42, 0.16);
      --dsw-alias-label-primary: #0f172a;
      --dsw-alias-label-secondary: #475569;
      --dsw-alias-label-tertiary: #94a3b8;
      --dsw-alias-brand-primary: #3b6ff5;
      --dsw-alias-button-primary-fill: #3b6ff5;
      --dsw-alias-button-primary-hover: #2b5ce0;
      --dsw-alias-label-on-color: #ffffff;
      --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.045);
      --dsw-alias-interactive-bg-active: rgba(59, 111, 245, 0.1);
      --dsw-alias-markdown-code-block: rgba(15, 23, 42, 0.04);
      --dsw-alias-markdown-code-block-banner: rgba(15, 23, 42, 0.06);
      --dsw-alias-switch-thumb: #ffffff;
      --dsw-alias-state-success-primary: #10b981;
      --dsw-alias-state-warn-primary: #f59e0b;
      --dsw-alias-state-error-primary: #ef4444;
    }
    html[data-theme="dark"] {
      --dsw-alias-bg-base: #111318;
      --dsw-alias-bg-layer-1: #171a21;
      --dsw-alias-bg-layer-2: #1e222b;
      --dsw-alias-card-fill: #181b22;
      --dsw-alias-card-fill-hover: #1f232c;
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.09);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
      --dsw-alias-label-primary: #f1f5f9;
      --dsw-alias-label-secondary: #94a3b8;
      --dsw-alias-label-tertiary: #64748b;
      --dsw-alias-brand-primary: #638bff;
      --dsw-alias-button-primary-fill: #4f7cff;
      --dsw-alias-button-primary-hover: #3b69f0;
      --dsw-alias-label-on-color: #ffffff;
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.06);
      --dsw-alias-interactive-bg-active: rgba(99, 139, 255, 0.16);
      --dsw-alias-markdown-code-block: rgba(255, 255, 255, 0.05);
      --dsw-alias-markdown-code-block-banner: rgba(255, 255, 255, 0.08);
    }
    .preview-bar {
      height: 36px; display: flex; align-items: center; justify-content: space-between;
      padding: 0 14px; font-family: system-ui, sans-serif; font-size: 12px;
      background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
      border-bottom: 1px solid var(--dsw-alias-border-l2); box-sizing: border-box;
    }
    .preview-btn {
      border: 1px solid var(--dsw-alias-border-l3);
      background: var(--dsw-alias-card-fill);
      color: var(--dsw-alias-label-primary);
      border-radius: 6px; padding: 3px 9px; font-size: 11.5px; cursor: pointer;
    }
    .preview-btn[data-active="true"] {
      border-color: var(--dsw-alias-brand-primary);
      color: var(--dsw-alias-brand-primary);
      font-weight: 600;
    }
    .preview-shell { height: calc(100vh - 36px); width: 100%; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: system-ui, sans-serif; }
    .chat-demo { display: grid; grid-template-columns: minmax(0, 1fr) 360px; height: 100%; background: var(--dsw-alias-bg-base); }
    .chat-main { display: flex; flex-direction: column; min-width: 0; border-right: 1px solid var(--dsw-alias-border-l2); position: relative; }
    .chat-header { height: 48px; padding: 0 20px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
    .chat-scroll { flex: 1; overflow-y: auto; padding: 20px 26px 24px; display: flex; flex-direction: column; gap: 18px; }
    .chat-turn { display: flex; flex-direction: column; gap: 10px; }
    .chat-user { align-self: flex-end; max-width: 78%; padding: 9px 14px; border-radius: 12px; background: var(--dsw-alias-brand-primary); color: #fff; font-size: 13px; }
    .chat-assistant { align-self: stretch; padding: 13px 16px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-card-fill); font-size: 13px; line-height: 1.6; }
    .chat-composer-zone { padding: 12px 24px 16px; border-top: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); position: relative; }
    .chat-input-box { border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-card-fill); border-radius: 12px; padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; }
    .chat-popover { position: absolute; bottom: 86px; left: 24px; width: 320px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-card-fill); box-shadow: 0 14px 36px rgba(15, 23, 42, 0.16); padding: 10px; z-index: 20; }
    .chat-model-row { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px; border-radius: 8px; font-size: 12.5px; }
    .chat-model-row[data-active="true"] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-brand-primary); font-weight: 600; }
  </style>
</head>
<body>
  <div class="preview-bar">
    <span>DSH Orchestrator · Native Client Preview</span>
    <div style="display:flex;gap:6px;align-items:center;">
      <button id="btn-view-workbench" class="preview-btn" data-active="true" onclick="setPreviewView('workbench')">工作台</button>
      <button id="btn-view-chat" class="preview-btn" data-active="false" onclick="setPreviewView('chat')">对话内组件预览</button>
      <span style="width:1px;height:14px;background:var(--dsw-alias-border-l3);margin:0 2px;"></span>
      <button class="preview-btn" onclick="setLang('zh')">中文</button>
      <button class="preview-btn" onclick="setLang('en')">EN</button>
      <button class="preview-btn" onclick="toggleTheme()">Light / Dark</button>
    </div>
  </div>
  <div id="app" class="preview-shell"></div>
  <script src="/vendor/react.production.min.js"></script>
  <script src="/vendor/react-dom.production.min.js"></script>
  <script>
    const loadedModules = {};
    window.__ModuleLoader__ = {
      load({ id, factory }) {
        const modTable = {
          react: window.React,
          'react-dom': window.ReactDOM,
          'react/jsx-runtime': {
            Fragment: window.React.Fragment,
            jsx(type, props, key) {
              return window.React.createElement(type, key !== undefined ? { ...props, key } : props);
            },
            jsxs(type, props, key) {
              return window.React.createElement(type, key !== undefined ? { ...props, key } : props);
            },
          },
        };
        loadedModules[id] = factory((name) => {
          if (!(name in modTable)) throw new Error('Unknown module ' + name);
          return modTable[name];
        });
      },
    };
  </script>
  <script src="/client.js"></script>
  <script>
    let activeLang = 'zh';
    let activeView = 'workbench';
    const dicts = {};
    const localeListeners = new Set();
    const slotMap = new Map();
    const sidebarTabs = new Map();

    const mockClientCtx = {
      effect(cb) { const r = cb(); return typeof r === 'function' ? r : () => {}; },
      inject(deps, cb) {
        if (Array.isArray(deps) && deps.includes('sidebarRightTabs')) {
          cb({
            sidebarRightTabs: {
              register(spec) { sidebarTabs.set(spec.id, spec); return () => sidebarTabs.delete(spec.id); },
            },
            slots: mockClientCtx.slots,
          });
        }
        return () => {};
      },
      get(key) {
        if (key === 'layout') {
          return { selectPanel() { setPreviewView('workbench'); } };
        }
        if (key === 'sidebarRight') {
          return { openTab() { setPreviewView('chat'); } };
        }
        return undefined;
      },
      locale: {
        register(ns, d) { dicts[ns] = d; return () => {}; },
        bind(ns) {
          return (key, params) => {
            const d = dicts[ns]?.[activeLang] || {};
            let text = d[key] || key;
            if (params) {
              for (const [k, v] of Object.entries(params)) {
                text = text.replace(new RegExp('\\\\{' + k + '\\\\}', 'g'), String(v));
              }
            }
            return text;
          };
        },
        subscribe(fn) { localeListeners.add(fn); return () => localeListeners.delete(fn); },
        getSnapshot() { return { active: activeLang }; },
      },
      slots: {
        inject(slot, fn) { fn(); return () => {}; },
        register(meta, comp) { slotMap.set(meta.name + ':' + (meta.key || meta.id), { meta, comp }); return () => {}; },
      },
    };
    loadedModules['dsh-multi-orchestrator'].apply(mockClientCtx);

    const h = window.React.createElement;
    const root = window.ReactDOM.createRoot(document.getElementById('app'));

    function renderSlot(slotKey, extraProps) {
      const entry = slotMap.get(slotKey);
      if (!entry) return null;
      const injected = entry.meta.inject ? entry.meta.inject(extraProps?.sessionId) : {};
      return h(entry.comp, { ...injected, ...extraProps });
    }

    function ChatWidgetsShowcase() {
      const sessionId = 'demo-session-1';
      return h('div', { className: 'chat-demo' },
        h('div', { className: 'chat-main' },
          h('div', { className: 'chat-header' },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
              h('strong', { style: { fontSize: 13.5 } }, 'DSH Chat · Auth Middleware & Graceful Shutdown'),
              h('span', { style: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)' } }, 'Session: demo-session-1')
            ),
            renderSlot('conversation.session.header.utilities:dsh-orchestrator-header-pill', { sessionId })
          ),
          h('div', { className: 'chat-scroll' },
            h('div', { className: 'chat-turn' },
              h('div', { className: 'chat-user' }, '重构鉴权中间件并补充完整的单元测试'),
              h('div', { className: 'chat-assistant' },
                h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '已完成鉴权中间件分层重构，并补充边界与签名过期单测'),
                h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5 } },
                  'Planner (gemini-4-neon) 拆解路由契约 → Executor (deepseek-v4.1-flash) 完成代码改写与 Vitest 验证 → Reviewer (dfmodel) 独立审计通过（95 分）。'),
                renderSlot('conversation.chat.turnTail:dsh-orchestrator-turn-attribution', { sessionId, turn: 1 })
              )
            ),
            h('div', { className: 'chat-turn' },
              h('div', { className: 'chat-user' }, '修复端口冲突时的优雅退出与日志清理逻辑'),
              h('div', { className: 'chat-assistant' },
                h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '已修复 EADDRINUSE 退出码与日志句柄回收逻辑'),
                h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5 } },
                  '两层快速路径：dfmodel 定位异常栈与回收顺序，deepseek-v4.1-flash 补齐监听器清理与回归冒烟测试。'),
                renderSlot('conversation.chat.turnTail:dsh-orchestrator-turn-attribution', { sessionId, turn: 2 })
              )
            )
          ),
          h('div', { className: 'chat-popover' },
            h('div', { style: { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-tertiary)', padding: '2px 6px 6px' } }, 'Orchestrator · Native Model Picker'),
            h('div', { className: 'chat-model-row', 'data-active': 'false' },
              h('span', null, 'Orchestrator · 思考 + 执行'),
              h('span', { style: { fontSize: 11, opacity: 0.7 } }, '2层')
            ),
            h('div', { className: 'chat-model-row', 'data-active': 'true' },
              h('span', null, 'Orchestrator · 思考 + 执行 + 审查'),
              h('span', { style: { fontSize: 11 } }, '3层')
            ),
            renderSlot('conversation.input.model.options:dsh-orchestrator-config', {
              sessionId,
              locked: false,
              dismiss() {},
              reportFailure() {},
            })
          ),
          h('div', { className: 'chat-composer-zone' },
            h('div', { className: 'chat-input-box' },
              h('div', { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' } }, '继续输入研发任务或临时切换本对话提示词模版…'),
              h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12 } },
                h('span', { style: { fontWeight: 550, color: 'var(--dsw-alias-brand-primary)' } }, 'Orchestrator · 思考 + 执行 + 审查 ▾'),
                h('span', { className: 'preview-btn', 'data-active': 'true' }, 'Send')
              )
            )
          )
        ),
        h('aside', { style: { height: '100%', overflow: 'hidden', background: 'var(--dsw-alias-bg-layer-1)' } },
          renderSlot('sidebar.right.pane.tab:dsh-orchestrator', { sessionId })
        )
      );
    }

    function renderApp() {
      document.getElementById('btn-view-workbench').setAttribute('data-active', String(activeView === 'workbench'));
      document.getElementById('btn-view-chat').setAttribute('data-active', String(activeView === 'chat'));
      if (activeView === 'chat') {
        root.render(h(ChatWidgetsShowcase));
      } else {
        root.render(renderSlot('main:dsh-orchestrator', {}));
      }
    }

    renderApp();
    window.setPreviewView = (view) => {
      activeView = view;
      renderApp();
    };
    window.setLang = (lang) => {
      activeLang = lang;
      for (const fn of localeListeners) fn();
      if (activeView === 'chat') renderApp();
    };
    window.toggleTheme = () => {
      const cur = document.documentElement.getAttribute('data-theme');
      if (cur === 'dark') document.documentElement.removeAttribute('data-theme');
      else document.documentElement.setAttribute('data-theme', 'dark');
    };
  </script>
</body>
</html>`

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  const matched = routes.find(
    r => url.pathname === r.path || url.pathname.startsWith(`${r.path}/`),
  )
  if (matched) {
    await matched.handler(req, res)
    return
  }
  if (url.pathname === '/client.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    res.end(readFileSync(path.join(rootDir, 'client/client.js'), 'utf8'))
    return
  }
  if (url.pathname === '/vendor/react.production.min.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    res.end(readFileSync(path.join(rootDir, 'node_modules/react/umd/react.production.min.js'), 'utf8'))
    return
  }
  if (url.pathname === '/vendor/react-dom.production.min.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    res.end(readFileSync(path.join(rootDir, 'node_modules/react-dom/umd/react-dom.production.min.js'), 'utf8'))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(previewHtml)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[dsh-orchestrator preview] http://127.0.0.1:${PORT}`)
})
