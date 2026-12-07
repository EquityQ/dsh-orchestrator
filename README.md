# dsh-orchestrator

给 **DeepSeek Harness (DSH)** 做的原生多模型分层编排插件。不用重复填 Key，后台直接复用你已在 DSH 里配好的所有模型渠道。原本单模型一竿子捅到底的对话，会被拆成**思考规划、动手执行、独立审查**几棒接力跑。

零第三方运行时依赖。整包遵守 DSH 的 Cordis 宿主插件规范和 `__ModuleLoader__` 前端加载方式，UI、主题变量和模型网关全借宿主现成的。

---

## 对话里直接切换 Orchestrator

启用之后，插件会向 `ctx.llm` 注册一个名为 `orchestrator` 的原生提供商。打开任何对话左下角的模型选择器，都能看到两档入口：`Orchestrator · 思考 + 执行`（`orchestrator/two-layer`）与 `Orchestrator · 思考 + 执行 + 审查`（`orchestrator/three-layer`）。

![对话内模型选择器、临时模版覆写与右侧编排归因](docs/screenshots/04-chat-override.png)

接管对话后，系统按阶段把请求路由到不同真实模型。第一层规划期通过 `tools/pre-execute` 锁死文件写入与变更终端命令，防止还没勘察完代码就贸然动手。要是你只是问个概念问题，规划模型当场答完就结束，不会白跑一趟执行层。

真要改代码时才进正戏。第一层调起 `orchestrator_exit_plan_mode` 交棒，第二层随即拿回完整工作区权限动手实施。

跑两层模式时，改完不是一刀切结束，也不是写死固定阈值卡人。默认开启的**执行模型自检（`auto`）**让第二层在交差前先自己核一遍：小改动校验绿了直接回复；遇到跨模块修改、心里没底或者没跑完测试，它会调用 `orchestrator_request_final_review`（工作台为 `[REQUEST_FINAL_REVIEW:]`），把接力棒交回第一层规划模型做一轮只读终审抽检。想要每次必检或干脆免检，也能直接切成 `always` 或 `off`。

三层模式则默认启用**自适应直通（`adaptive`）**。执行层收尾通常会经由 `agent/turn-stopping` 自动送进第三层独立审查，由审查官调 `orchestrator_submit_review` 给出通过、返工或重规划裁决。要是只顺手改了一处文案或单文件错别字、验证完全通过，执行层可以直接调 `orchestrator_complete_without_review`（或输出 `[SKIP_REVIEW:]`）跳过外审秒交；不过插件带了硬护栏：改动达到 3 个文件及以上、中途触发过重规划，或者勾选了深度严谨思考强度，直通请求会被当场拦下，老老实实进独立审查。

跨模型审查最费钱也最容易被噪音带偏的，是把执行层前面几十轮搜文件、读长代码的聊天流水全喂给审查官。插件现在默认走 **Diff 优先压缩（`diff-first`）**——进入终审或独立审查前，会自动把中间的试错杂音收拢成一张浓缩摘要，只保留需求、核准计划、改了哪些文件、跑过的测试命令结果，外加现场抓取的实时 `git diff`，再把后续需要深度核查的只读工具留给审查层按需取用。

多模型混用最怕上下文打架。每次转发前，`prepareForwardedMessages` 会把上一层留下的思考块和其他厂家的私有状态剔掉，只把目标模型自己认得的 `replayState` 原样还原回去。

有时手头改个鉴权或支付逻辑，只想在这一个对话里严苛一点，没必要去翻全局设置。点开对话框模型选择面板底部的**本对话临时模版**，随手切到 `高可靠严格审计` 或塞一句临时提醒即可。改动只留在当前会话内存里。顶部状态胶囊与右侧「编排归因」抽屉会同步挂出提醒，想还原时点一下就撤回，关掉对话自动清零。

---

## 两层与三层模型分开配，内置四套提示词

顺手改个小脚本，跟大动干戈做架构重构，该花的算力完全不是一个量级。设置项 `modelsByMode` 把两层和三层拆开单独存。两层里放轻量快捷的模型，三层再把规划官配给长上下文强推理模型；三层里的独立审查层默认勾选 **跟随规划层模型**，既保住独立的只读权限和挑错立场，又更容易吃满上游提示词的前缀缓存，少花一份跨模型重新预热的 Token。想换成第三家模型交叉审查也随时能单选，界面右上角还留了一键互拷按钮省得手选两遍。

![Orchestrator 独立工作台与分层模型组合](docs/screenshots/01-workbench.png)

预设菜单里提前装了四套现成模版，点选就能用，也能按层微调正文或贴额外工程规范：

| 预设 ID | 中文名称 | 适用场景与侧重 |
| :--- | :--- | :--- |
| `antigravity-engineering` | Antigravity 研发标准（默认） | 先查证事实再出方案，按步落码，审查端核验更改与测试结果；纯问答直接回复 |
| `rapid-iteration` | 轻量敏捷迭代 | 压缩规划篇幅、控制改动面，审查仅盯实打实的 Bug 和回归风险 |
| `strict-audit` | 高可靠严格审计 | 规划补齐兼容性与风控分析，执行强制带单测，审查走对抗式把关 |
| `research-writing` | 深度研究与方案写作 | 面向 RFC、技术调研与长篇方案，先立论纲与证据边界再审校 |

内置状态机契约标签由引擎单独守护。放开手写提示词就行，不用担心把阶段交接工具写崩。

![提示词模版编辑与渠道单价配置界面](docs/screenshots/03-settings-pricing.png)

---

## 用量时间轴、每句归因与单价成本估算

混用好几家模型久了，月底经常分不清钱花在哪一刀。哪句回复拖慢了节奏，也常常说不上来。本地流水账本 `usage-ledger.jsonl`（滚动留存近 10,000 条）把每一步拆得清清楚楚：哪天哪分钟、哪个模式、哪个渠道的哪个模型跑了多少输入输出、缓存命中多少、耗时几秒、审查得分几何，全部落盘记好。

![用量统计、分时段趋势与单价费用折算面板](docs/screenshots/02-usage-cost.png)

用量统计不止待在管理后台。工作台支持按「今天 / 近 24 小时 / 近 7 天 / 近 30 天 / 全部 / 自定义日期」切窗过滤，对话里每条回答末尾（`conversation.chat.turnTail`）以及右侧「编排归因」抽屉也会同步挂出当句分摊详情。模型分布图与回合明细还支持直接导出成 JSON 或 CSV。

混合计费也能算清楚。比方说 Google 通道往往按美元结账，DeepSeek 走人民币，自建中转或者月度额度包直接算成零成本，混在一起极难对账。进设置底部的**渠道与模型单价配置**，按每百万输入、输出和缓存读取分别填好单价就行。系统会自动按规则精确度落档：先找全名的 `渠道/模型`，没找到就退回模型通配符（例如 `google/gemini-*`）或整个渠道兜底规则（`deepseek/*`），最后由 `*/*` 接住漏网调用。上面还挂了一键切换 `¥ CNY` 和 `$ USD` 汇总显示的工具条，默认按 `7.2` 换算（手改汇率即刻生效）。

单价改完即刻重算历史账本，不用把旧对话重跑一遍就能看到最新花销，导出 CSV 也会带上明细金额。

主题色全数接入了 DSH 的 `--dsw-alias-*` 令牌。夜间切到暗色模式，边框、柱状图与代码卡片不会刺眼失焦：

![暗色主题下的用量与归因面板](docs/screenshots/05-dark-mode.png)

---

## 独立工作台、斜杠命令与 Agent 工具

长任务跑起来有时得中途拍板。左侧主栏里常驻着完整的 **Orchestrator** 工作台：每层输出经过 SSE 流式铺开，带可折叠思考过程、工具出入参抽屉和结构化 Plan / 评分卡。勾上「执行前人工确认方案」或者关掉「审查未通过自动返工」，进度会停在横幅上等你选继续、返工、重规划或当场中止。

懒得切页面也能直接喊它干活，斜杠命令和 Agent 工具 `orchestrate_task` 都接入好了：

```text
/orchestrate --3 重构鉴权中间件并补充单元测试
/orchestrate --2 修复端口占用退出时的日志句柄泄漏
/orchestrate status
```

---

## 安装与本地开发

插件已在 npm 以 `dsh-multi-orchestrator` 发布，直接安装最省事。Web 或 Headless 环境一条命令即可装好：

```bash
dsh plugin --profile web add dsh-multi-orchestrator
```

桌面端（配置目录通常在 `~/.dsh/profiles/desktop`）装完包名之后，记得把 `"dsh-multi-orchestrator"` 补进同目录下 `package.json` 的 `"bundles"` 数组，重启桌面端就能在模型列表和侧栏看到入口：

```powershell
pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" add dsh-multi-orchestrator
```

如果想从源码改着玩，拉仓库跑一遍检查并编译即可。本地开发构建出来同样可以直接挂进 DSH：

```bash
git clone https://github.com/EquityQ/dsh-orchestrator.git
cd dsh-orchestrator
pnpm install
pnpm run typecheck
pnpm run build

# 挂本地构建产物（Web / Desktop 任选其一）
dsh plugin --profile web add ./
pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" add "<你的本地仓库目录>"
```

手头没填真实 API Key 也没关系。内置预览脚本会在系统临时目录塞入模拟流水和示例单价，跑起来就能逐个页面点着试：

```bash
pnpm run preview     # 启动预览：http://127.0.0.1:4173
pnpm test            # 执行全部 Vitest 单元测试
```

---

## 运行目录与源码布局

运行时设置、历史运行记录与用量账本统一落在 `$DSH_HOME/dsh-orchestrator`（未配置时取 `~/.dsh/dsh-orchestrator`），里面分别存着 `settings.json`、`runs/*.json` 和 `usage-ledger.jsonl`。源码结构很简单，一共三大块：

- `src/shared/`（共享配置结构、四套提示词模版、单价通配匹配与币种折算逻辑）
- `src/host/`（Cordis 服务挂载、模型目录隔离、对话桥接器、三层引擎与 HTTP/SSE 接口）
- `src/client/`（前端槽位注册、双栏工作台、单价配置器、会话级归因控件与中英词典）

代码以 [MIT](LICENSE) 协议开源。
