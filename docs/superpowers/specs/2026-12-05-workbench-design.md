# 个人 Workflow 工作台设计文档(项目名待定,工作名 capstan)

日期:2026-12-05
状态:待用户审批
前置讨论:用户删除旧 capstan 远端仓库后推倒重来;本设计不继承旧 ADR,仅沿用其中被重新确认的结论。

## 1. 意图与动机

用户观察:大家都在用对话式 coding agent,但个人助理/工作台是对话 agent 的**上一层**——让 agent 按固定 workflow 干活。Multica、Paseo 这类框架在 codex/claude **外面**套一层编排,agent 进程内部是黑盒,保证不了 workflow 实际落地,兜底只能靠人。

本项目的核心命题:**基于开源 agent(pi)从里面开发(非 hook、非外封装),用 SQLite 做严格 workflow 能力**——workflow 的推进由引擎裁决,不靠模型自觉,不靠人事后兜底。

目标用户:用户本人(单机、单用户、局域网可达)。

## 2. 目标 / 非目标 / 反目标

**目标**
- 通用 workflow 工作台:引擎与领域无关,场景以「包」形式插件化。
- 严格性:Stage 推进、门禁、证据由引擎单写者裁决;工具白名单是物理边界(没注册 = 用不了),不是 prompt 约束。
- 无人值守:定时触发的 Run 自主执行,机器门自动过,人在环门 Parked 挂起。
- 资产归用户:工作产物是普通文件(如 markdown),任何编辑器可直读。

**非目标(v1)**
- 多用户、鉴权、云同步。
- 移动端原生应用(手机经局域网浏览器访问控制台即可)。
- 分布式/多机执行。
- 并行 Run(引擎预留状态字段,v1 全局串行)。

**反目标(做了就算失败)**
- workflow 逻辑散落到 prompt 里,由模型「自觉遵守」。
- 状态可被模型直写。
- 外层封装式集成(把 pi 当黑盒子进程,编排靠解析 stdout)。

## 3. 约束

- 宿主:用户 Linux 单机;pi 无全局安装,须 vendored 进 monorepo。
- 模型预算:无人值守必须带硬预算上限。
- 网络环境偶发 DNS 故障,不阻塞本地功能。

## 4. 方案取舍(Approaches)

**A. 声明式 YML(权威)+ 薄 TS API(仅命令型 gate)——已选**
workflow 是数据,引擎解释执行;控制台可直接渲染流程图、diff、卡点;包作者不必写代码;严格性来自引擎对数据的解释而非作者自律。TS 只作 gate 层逃生门。代价:引擎要写解释器,复杂逻辑必须落到 command gate。

**B. 纯 TypeScript API**——否决
表达力最强,但 workflow 变成程序:严格性降级为作者自律(代码里随手一个 if 就绕过 gate 模型);流程不可渲染、不可 diff。

**C. 声明式 + 表达式 DSL**——否决
表达式语言本身是要设计维护的语言,复杂度上去了仍要加 TS 逃生门,等于绕回 A 还多付一层成本。

**交互面取舍**:Web 控制台(选)vs TUI(双链浏览和复习收件箱体验受限)vs 纯 CLI+cron(「助理」感最弱,问答退化回答案文件)。依据用户既有表态「工作台就该有 web 页面」。

**定时执行取舍**:自主执行(选,带预算缰绳)vs 只提醒(复习退化成日历提醒,预算熔断早晚躲不掉)。自主执行正是「严格门禁」价值的兑现场景:敢让它半夜自己跑,是因为门禁与预算由引擎握着。

## 5. 架构

```
┌────────────────────── 单机 ──────────────────────┐
│                                                  │
│  Web 控制台(SPA)                                 │
│    │ HTTP + SSE(localhost,无鉴权)                │
│  ▼                                               │
│  daemon(单进程,唯一写入者)                        │
│    ├ 引擎:Flow 解释器 / Stage 调度 / Gate 裁决     │
│    ├ 调度器:triggers(schedule/watch/manual)      │
│    ├ Pi 会话托管:vendored pi,per-Stage 会话,      │
│    │   工具白名单=按 Stage 注册子集                 │
│    ├ 资产库:类型化集合,文件为本体,索引/指纹在 DB    │
│    └ SQLite ~/.<name>/state.db(唯一权威)          │
│  ▼                                               │
│  包(packs):学习(v1 验证包)/ 作家(v2 通用性测试)   │
│    = flow.yml + 资产 schema + skills              │
└──────────────────────────────────────────────────┘
```

- **daemon**:唯一入口与单写者。HTTP API 消费者 = Web 控制台(全功能)+ CLI status(只读)。人发起 Run 的唯一面是控制台。
- **SQLite 全局单库**:`~/.<name>/state.db`,daemon 单写者,多包/多工作区共用一库(带 workspace 维度)。
- **资产**:内容在文件系统(包声明的 workspace 路径,如学习包 wiki 在 `~/brain/entries/`),库里只存路径、哈希、schema 校验状态、出处指纹。「资产是用户的,状态是工作台的」。
- **pi 集成**:vendored 进 monorepo;每个 Stage 起独立 Pi 会话(`createAgentSession`),只注册该 Stage 白名单内的工具;下一 Stage 的会话注入上游产物与过门答案,超预算才截断。

## 6. Workflow 定义(YML,权威面)

见草样(packs/learning/workflows/ingest.flow.yml):`name/title/triggers/stages[]`,Stage = `agent(skill+model)` + `tools` 白名单 + `gate`。

**Gate 三型**
- `artifacts`:机器门。产物存在性 + schema 校验(如 knowledge-entry 必须含出处字段)。
- `ask`:人在环门。控制台弹题(recommended 必填;给不出推荐 = 显式 needs-human),到问时 Run → Parked。
- `command`:TS 命令门(唯一逃生门),如学习包的 `learning/commit`(校验来源指纹,过门才落库)。

**无出处条目物理进不了库**:commit gate 拒收即不存在,不是警告。

## 7. 调度与无人值守

- triggers:`manual`(控制台点)/ `schedule`(cron 式,如复习)/ `watch`(目录落文件,如 inbox)。
- 定时 Run 自主执行:机器门自动过;ask 门 → Parked,人上线后控制台作答续跑。
- 缰绳(v1 就有):每 workflow 每日 Run 上限;单 Run token 预算;超限/超支 → 自动 Parked。
- 失败重试:Stage 级有限重试,重试也耗预算;连续失败 → Parked 并在控制台标红。

## 8. v1 范围

**引擎全量**:Flow 解释器、Stage/Gate 执行、SQLite 状态权威、通用资产抽象、调度器、Pi 会话托管、Web 控制台(包/Run/待审/定时四视图)、CLI(`serve`/`status`)。

**学习包(验证包)**:三个 workflow——ingest(喂文档→提炼→出处审查→入库)、research(拓展→草稿→同门入库)、review(定时复习)。资产:wiki 式双链 markdown 知识库,frontmatter 带出处与复习间隔。唯一严格门禁在入库(出处指纹);检索/research/复习 v1 放松。

**作家包不做进 v1**,作为 v2 首个任务,专门测试「换包不改引擎」的通用性主张。编程场景不做(gsd-pi 已覆盖同类需求)。

## 9. 严格性的诚实边界(写进文档而非隐瞒)

严格性只覆盖**可观测的行动与产物**:工具调用、文件、命令、artifacts。模型内部「有没有想清楚」不可直接观测,只能靠产出物与门禁间接验证。这是所有方案的物理极限,本设计不夸口。

## 10. 留给实现者的决定

- SQLite 具体表结构;SSE 事件粒度;Flow YML 的完整 schema 与校验器实现;zod/TypeBox 之类 schema 库选型;包发现机制(目录约定 vs 注册表);`~/.<name>/` 最终目录名(随项目定名)。
- 前端框架建议 Vite+React(与用户既有技术栈一致),但实现者可依证据调整。
- 测试接缝:daemon HTTP API + fake Pi runner(脚本化 JSONL 会话,省真模型 token);gate 策略纯函数表驱动单测。

## 11. 已决事项(builder check 后用户拍板,2026-12-05)

- **模型接入**:智谱 GLM(主力)、MiniMax、本地模型(ollama/vLLM,低成本复习类任务);daemon 须支持多 provider key 引入,per-Stage 模型可选不同 provider。
- **来源范围 v1**:本地文件(md/txt inbox)+ web(research 用白名单 fetch 工具);不做 PDF 提取(v2)。指纹:本地=路径+内容哈希,web=URL+抓取快照哈希。
- **复习形态**:主动回忆——到期条目生成复习题,人在控制台作答,按答况更新复习间隔(SM-2 式)。复习 Run 产题后必然 Parked 等人作答,这是设计内的,不算「放松」条款的例外(放松指的是不做机器校验门)。
- **网络绑定**:绑 0.0.0.0(局域网手机可达),首次启动生成共享 token 嵌入控制台 URL,无 token 请求拒绝。
- **ask 门保留**:ingest 保留「出处审查」ask 门(builder check 指出:若去掉,v1 三 workflow 中 ask/Parked/续跑招牌路径零覆盖)。此前的「先只做机器门」建议作废。
- **vendor 上游 pi**(非 gsd fork),固定版本号;避免继承 gsd 品牌与 `.gsd` config 目录约定。
- **wiki 用 git 管理**:commit gate = 出处指纹校验 + git commit,版本历史免费获得。
- **预算默认值**:单 Run 50 万 token、每 workflow 每日 10 次 Run 上限,YML/配置可改。
- **ask 门机制**(实现者拍板,记录在案):ask 门的问题与推荐由前一 Stage 的 agent 以结构化产出给出(产题是 Stage 工作的一部分,引擎不额外调模型);YML 里的 question 文本作为 fallback 模板。用户作答后,答案注入**下一 Stage** 的新会话;被门住的 Stage 不重跑,它的产出(草稿)已过 artifacts 门。

## 12. 遗留开放问题

- 项目定名:候选沿用 capstan(此前查重 agent/workflow 领域零撞名);定名后确定 `~/.<name>/` 目录与二进制名。
