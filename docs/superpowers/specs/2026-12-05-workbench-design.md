# 个人 Workflow 工作台设计文档(capstan)

日期:2026-12-05
状态:已评审(grill-with-docs 四轮共 21 项决定,2026-12-05;术语见 `GLOSSARY.md`,架构决定见 `docs/adr/`)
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
│    └ SQLite ~/.capstan/state.db(唯一权威)          │
│  ▼                                               │
│  包(packs):学习(v1 验证包)/ 作家(v2 通用性测试)   │
│    = flow.yml + 资产 schema + skills              │
└──────────────────────────────────────────────────┘
```

- **daemon**:唯一入口与单写者。HTTP API 消费者 = Web 控制台(全功能)+ CLI status(只读)。人发起 Run 的唯一面是控制台。
- **SQLite 全局单库**:`~/.capstan/state.db`,daemon 单写者,多包/多工作区共用一库(带 workspace 维度)。**Workspace = 包的一次实例化**(包定义 + 资产根目录);v1 每包仅一个实例,数据模型带 `workspace_id`(ADR-0002)。
- **资产**:内容在文件系统(包声明的 workspace 路径,如学习包 wiki 在 `~/brain/entries/`),库里只存路径、哈希、schema 校验状态、出处指纹。「资产是用户的,状态是工作台的」。
- **pi 集成**:vendored 进 monorepo;每个 Stage 起独立 Pi 会话(`createAgentSession`),只注册该 Stage 白名单内的工具;下一 Stage 的会话注入上游产物与过门答案,超预算才截断。

## 6. Workflow 定义(YML,权威面)

见草样(packs/learning/workflows/ingest.flow.yml):`name/title/triggers/stages[]`,Stage = `agent(skill+model)` + `tools` 白名单 + `gate`。`manual` trigger 可声明 **inputs schema**(如 research: topic 文本框;ingest: workspace 文件多选;review: 无),控制台按 schema 渲染发起表单——入口也是数据。

**Gate 三型**
- `artifacts`:机器门。产物存在性 + schema 校验(如 knowledge-entry 必须含出处字段)。
- `ask`:人在环门。控制台弹题(recommended 必填;给不出推荐 = 显式 needs-human),到问时 Run → Parked。答案结构化:**approve**(可带修改备注,注入下一 Stage)/ **reject**(见第 11 节)。
- `command`:TS 命令门(唯一逃生门),如学习包的 `learning/commit`(校验来源指纹,过门才落库)。

**无出处条目物理进不了库**:commit gate 拒收即不存在,不是警告。

## 7. 调度与无人值守

- triggers:`manual`(控制台点)/ `schedule`(cron 式,如复习)/ `watch`(目录落文件,如 inbox)。watch 触发带防抖窗口(默认 30 秒),窗口内落下的文件**聚合为一个 Run**、整批处理;批内单文件失败只标记该文件,不废整批(否则「每日 10 次 Run 上限」会在批量喂文档当天熔断)。**watch 只认新增事件**(创建/移入),编辑不触发、不扫存量;ingest 成功后源文件移入包配置的归档目录(如 `processed/`),reject/失败留在 inbox 由人处置——留在 inbox 的文件因此不会自动重跑,想重走流程 = 控制台手动触发。
- 定时 Run 自主执行:机器门自动过;ask 门 → Parked,人上线后控制台作答续跑。
- **全局串行的排队**:单队列 FIFO;manual 触发插到**队首**(人在等,优先级最高),每日上限在触发时点检查、插队不免检。
- 缰绳(v1 就有):每 workflow 每日 Run 上限;单 Run token 预算;超限/超支 → 自动 Parked。两档恢复语义不同:**每日上限超限** = 当日不再自动触发,次日调度器自然恢复(无需人);**单 Run token 超支** = Parked 标红待人处理,不自动续跑(超支大概率是配置错误或死循环,自动续只会烧钱)。人手动**续跑** = 发放一次**全新的单 Run 预算**,从挂起的 Stage 重跑;Run 记录累计消耗与续跑次数,续跑的缰绳就是人自己——每一点都是人点的。
- 失败重试:Stage 级有限重试,重试也耗预算;连续失败 → Parked 并在控制台标红。
- **daemon 重启恢复**:启动时扫描 DB,`running` 的 Stage 标为 `interrupted`,其 Run → Parked 标红,由人在控制台手动续跑(从被中断的 Stage 重跑);不做自动重试,避免重启风暴放大预算消耗。
- **外部编辑冲突**:Run 执行期间用户可能用编辑器直接改 workspace 文件。commit gate 指纹不匹配 → 该条目过门失败,Run → Parked 标红;**绝不静默覆盖**。git 里两边历史都在,由人裁决后重跑。
- **批内门聚合**:聚合 **Run** 的 ask 门逐文件推进(相互独立),**收集全部待答题后 Parked 一次**,控制台一个收件箱列表逐条作答、答完批量续跑;单文件触发退化为一次一答。批内 reject 只标记该文件;全部文件到齐终态后,Run 终态按聚合判定(全部被拒 → rejected;否则 completed,带 per-file 标记)。
- **无人值守通知**:v1 不做主动推送(ntfy/webhook 等);控制台首页角标 + Parked 待办列表(手机浏览器可达已够),通知渠道留 v2。
- **执行中改包**:Run 启动时把解析后的 flow 定义**快照进 DB**,执行、续跑、重试一律以快照为准;改包只影响之后新启动的 Run(含 reject 重跑)(ADR-0004)。
- **取消**:任何非终态 Run 均可从控制台取消,Run → **cancelled** 终态;不触发重试、不计入失败。排队中取消 = 出队;Parked 取消 = 终止挂起;执行中取消 = 中止当前 Stage 的 Pi 会话并标 `cancelled`。
- **Parked 生命周期**:**不过期**(无隐式超时,挂多久都行);全局串行队列只排「就绪」的 Run,Parked 不占队列位——挂着的 Run 不堵死任何后续触发;每日上限只计实际执行的 Run。
- **Run 记录的产物与保留**:Stage 中间产物(草稿、ask 问答)作为 Run 记录存 DB,供 Run 详情页回放;文件系统里被拒的草稿文件归用户所有、可随意删。Run 记录 v1 不可删(SQLite 留存,量小),「清理历史 Run」留 v2。

## 8. v1 范围

**引擎全量**:Flow 解释器、Stage/Gate 执行、SQLite 状态权威、通用资产抽象、调度器、Pi 会话托管、Web 控制台(包/Run/待审/定时四视图)、CLI(`serve`/`status`)。

**学习包(验证包)**:三个 workflow——ingest(喂文档→提炼→出处审查→入库)、research(拓展→草稿→同门入库)、review(定时复习)。资产:wiki 式双链 markdown 知识库,frontmatter 带出处与复习间隔。唯一严格门禁在入库(出处指纹);检索/research/复习 v1 放松。

**作家包不做进 v1**,作为 v2 首个任务,专门测试「换包不改引擎」的通用性主张。编程场景不做(gsd-pi 已覆盖同类需求)。

## 9. 严格性的诚实边界(写进文档而非隐瞒)

严格性只覆盖**可观测的行动与产物**:工具调用、文件、命令、artifacts。模型内部「有没有想清楚」不可直接观测,只能靠产出物与门禁间接验证。这是所有方案的物理极限,本设计不夸口。

## 10. 留给实现者的决定

- SQLite 具体表结构;SSE 事件粒度;Flow YML 的完整 schema 与校验器实现;zod/TypeBox 之类 schema 库选型;包发现机制(目录约定 vs 注册表)。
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
- **ask 门否决分支**:ask 门答案结构化为 approve(可带修改备注,注入下一 Stage)/ reject。reject → 该产物标记「被拒」,Run 以 **rejected** 终态结束(不是 failed,不耗重试);草稿留在 workspace 不落库;该文件可再次手动触发 ingest 重走流程。
- **复习评判**:人自评三档(记得/模糊/忘了),SM-2 由自评档位驱动;零模型成本、判定确定性强。模型判卷留给 v2。
- **复习记录归属**:复习题、作答与自评记录**不是资产**——作为 Run 记录持久化在 SQLite(复习历史用于统计),不进 git、不过出处门禁;条目 frontmatter 只存下次到期时间与当前间隔,随 commit gate 进 git(ADR-0003)。
- **复习作答粒度**:每题作答即时落库、SM-2 立即按该条更新;全部答完 → Run 完成;中途离开 → Run 保持 Parked,回来接着答;剩余题可显式「放弃」→ Run 完成(带 skipped 标记)。

## 12. 遗留开放问题

- ~~项目定名~~ **已定**:沿用 capstan,二进制 `capstan`,状态目录 `~/.capstan/`(ADR-0001)。
