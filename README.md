# capstan

个人 agent 工作台:包(pack)声明工作流,引擎按 SQLite 状态严格推进——模型不自觉、人事后不兜底,推进由引擎裁决。

## 快速上手(5 分钟)

```sh
# 1) 起 daemon(它会打印带 token 的控制台 URL)
node packages/daemon/src/cli.ts serve --port 7777
```

打开打印出来的 `console: http://127.0.0.1:7777/?token=…`(同一局域网的手机也能开)。

2. **装包** —「包」视图 → 装「学习包」或「作家包」。装包会在 `~/.capstan/workspaces/<包名>/` 实例化一个 workspace。
3. **喂文档**(学习包)—— 把 `.md` / `.txt` 丢进 `~/.capstan/workspaces/learning/inbox/`。watch 触发器在 30 秒防抖窗口内把落下的文件**聚合成一个 Run**。
4. **看引擎推进** —「Run」视图实时显示每个 Run 的 stage 链、token 消耗、卡在哪一步。
5. **回答卡点** —「待审」视图:引擎的机器门自动过,只在**需要人判断**时停下来问你。批准 / 驳回,Run 继续跑。
6. **看产出** — 落库的知识条目在 `~/.capstan/workspaces/learning/wiki/`,资产索引里能看到每个条目的出处指纹。

作家包走另一条路:「包」视图里填主题 → 发起 Run → 真模型写稿 → 编辑审查 → 发布落库。

## Development

pnpm workspace monorepo. Node >= 22.

```sh
pnpm install
pnpm test        # all packages
```

Probe it: `node packages/daemon/src/cli.ts status --port 7777`

控制台的视觉语言是「航海夜航」:墨蓝夜底 + 羊皮纸 + 黄铜/信号灯。一条 Run 是一根缆绳(左端桩上的色块 = 状态),stage 链是串珠,待审卡点是一张亮着的待签文书。理由:capstan 是绞盘——引擎把流程往前绞紧,人只在缆绳绷到需要人时才介入。

## Daemon 配置(`~/.capstan/`)

| 文件 | 作用 |
| --- | --- |
| `providers.json` | provider API key(`{"zai": "…"}`);env 兜底(`ZAI_API_KEY` 等)。Stage 声明 `provider/model` 且有 key 时走真模型,否则 faux 兜底(零真实 token) |
| `gateways.json` | 自定义 OpenAI 兼容网关(`{"magpie": "http://…/v1"}`);env 兜底 `CAPSTAN_GATEWAYS="name=url,…"`,key 走 `providers.json` |
| `pack-models.json` | 本机覆盖某个包跑在什么模型上(`{"learning": {"provider": "magpie", "model": "zcode/GLM-5.3-Flash"}}`)。包声明的是默认(公共 provider),这台机器的端点不同就覆盖它,不用改包 |
| `notify.json` | 主动通知:`{"ntfy": ["https://ntfy.sh/topic"], "webhook": ["http://…"], "events": ["parked","failed","rejected"]}`(events 缺省推 parked/failed/rejected;投递 fire-and-forget,失败不影响引擎) |

**模型选择的分层**:包在 `pack.yml` 里声明 `provider` / `model` / `thinkingLevel`(Stage 可覆盖),本机在 `pack-models.json` 里覆盖包的声明,密钥在 `providers.json` 里。三层各管一件事,机器的差异不写进产品包。

**在控制台里改**:「包」视图每个包下面有一行「模型 [通道] [模型 id] [思考强度] [保存]」。通道是找模型的路径(内置 provider 如 zai,或本机网关如 magpie),模型 id 填完整 id(网关按裸名路由会落到第一个匹配项)。保存写进 `pack-models.json`,**下一个 Run 立刻生效**(正在跑的 Run 保持它的快照)。`GET /models` 会列出内置目录和本机网关自报的模型清单。

**三层门各管一件事**:机器门(artifacts)查客观事实——文件在不在;问门(ask)要人判断;命令门(command)执行代码才知道结果。三道门都不采信模型的自述,所以工作流的正确性不依赖模型的可靠性。批内每文件的门只审**属于自己那个输入文件**的条目(归属由条目 frontmatter 里的 `source` 决定)。

See `GLOSSARY.md` for domain language, `docs/adr/` for decisions, and
`docs/superpowers/specs/2026-12-05-workbench-design.md` for the reviewed design.
