# capstan

个人 agent 工作台:包(pack)声明工作流,引擎按 SQLite 状态严格推进——模型不自觉、人事后不兜底,推进由引擎裁决。

## Development

pnpm workspace monorepo. Node >= 22.

```sh
pnpm install
pnpm test        # all packages
```

Run the daemon (dev): `node packages/daemon/src/cli.ts serve --port 7777`
Probe it: `node packages/daemon/src/cli.ts status --port 7777`

Console: daemon 启动时打印 `console: http://…/?token=…`(共享 token 嵌 URL,局域网手机可达)。

控制台的视觉语言是「航海夜航」:墨蓝夜底 + 羊皮纸 + 黄铜/信号灯。一条 Run 是一根缆绳(左端桩上的色块 = 状态),stage 链是串珠,待审卡点是一张亮着的待签文书。理由:capstan 是绞盘——引擎把流程往前绞紧,人只在缆绳绷到需要人时才介入。

## Daemon 配置(`~/.capstan/`)

| 文件 | 作用 |
| --- | --- |
| `providers.json` | provider API key(`{"zai": "…"}`);env 兜底(`ZAI_API_KEY` 等)。Stage 声明 `provider/model` 且有 key 时走真模型,否则 faux 兜底 |
| `gateways.json` | 自定义 OpenAI 兼容网关(`{"magpie": "http://…/v1"}`);env 兜底 `CAPSTAN_GATEWAYS="name=url,…"`,key 走 `providers.json` |
| `notify.json` | 主动通知:`{"ntfy": ["https://ntfy.sh/topic"], "webhook": ["http://…"], "events": ["parked","failed","rejected"]}`(events 缺省推 parked/failed/rejected;投递 fire-and-forget,失败不影响引擎) |

See `GLOSSARY.md` for domain language, `docs/adr/` for decisions, and
`docs/superpowers/specs/2026-12-05-workbench-design.md` for the reviewed design.
