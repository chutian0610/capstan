# vendor/ — vendored @earendil-works/pi packages

从上游 [earendil-works/pi](https://github.com/earendil-works/pi)(旧名 badlogic/pi-mono)vendored 而来。

- 上游 tag: **v1.8.0**(commit `867444aa64f64a5dd69efe74a620530fa5fd37ea`,即 Release v1.8.0)
- 许可: **MIT**(见 `vendor/LICENSE`,拷贝自上游根;上游各包目录没有单独 LICENSE 文件)
- 来源目录: 上游 monorepo 的 `packages/*`,镜像上游层级放在 `vendor/packages/`(各包 `tsconfig.build.json` 通过 `../../tsconfig.base.json`、构建脚本通过 `../../scripts/package-files.mjs` 引用 monorepo 根,`vendor/` 即扮演上游 monorepo 根)

## 内容

只 vendor 了以下 8 个包,**未改动任何源码**:

| vendor/ 目录 | npm 包名 | 上游路径 |
|---|---|---|
| `packages/schema/` | `@earendil-works/pi-schema` | `packages/schema` |
| `packages/telemetry/` | `@earendil-works/pi-telemetry` | `packages/telemetry` |
| `packages/ai/` | `@earendil-works/pi-ai` | `packages/ai` |
| `packages/agent/` | `@earendil-works/pi-agent-core` | `packages/agent` |
| `packages/tui/` | `@earendil-works/pi-tui` | `packages/tui` |
| `packages/mcp/` | `@earendil-works/pi-mcp` | `packages/mcp` |
| `packages/codemode/` | `@earendil-works/pi-codemode` | `packages/codemode` |
| `packages/coding-agent/` | `@earendil-works/pi-coding-agent` | `packages/coding-agent` |

各包保留上游的 `README.md` / `CHANGELOG.md` / `THIRD_PARTY_NOTICES`(如有)。

## vendor 特有的辅助文件(非上游原样文件)

- `vendor/package.json` — 本目录聚合用的 workspace 根(上游没有对应物;`typescript` 7.0.2 与 `@types/node` 在上游是 monorepo 根 devDeps,这里放在此处供所有包共用)。**不是**上游 `package.json` 的拷贝。
- `vendor/tsconfig.base.json` — 上游 `tsconfig.base.json` 原样拷贝(各包 `tsconfig.build.json` extends 它)。
- `vendor/scripts/package-files.mjs` — 上游 `scripts/package-files.mjs` 原样拷贝(各包 build/clean 脚本引用)。

## 与上游的差异(仅结构性,无源码改动)

1. 只拷贝了 8 个包(上游还有 chord、durable、env、evals 等包与 apps/*,未 vendor)。
2. 上游用 npm workspaces;capstan 用 pnpm workspace(`pnpm-workspace.yaml` 含 `vendor`、`vendor/packages/*`)。各包之间的 `@earendil-works/*` 依赖为精确版本 `1.8.0`,由 pnpm-workspace.yaml 的 `linkWorkspacePackages: true` 解析为本地 workspace 链接。
3. 上游根 devDeps 中 `typescript` 7.0.2 同时装在 capstan 根 devDependencies 与 `vendor/package.json`(pnpm 运行包脚本时只把包级与 capstan 根级 `.bin` 放进 PATH,不含 `vendor/node_modules/.bin`);CLI esbuild bundle 所需的 esbuild 未安装,coding-agent 的完整 `build` 不可用,SDK 构建用 `build:unbundled`。
4. `vendor/packages/ai/package.json` 的 devDependencies 相比上游多一条 `"@smithy/types": "4.21.0"`:pi-ai 源码(`src/api/bedrock-converse-stream.ts`)直接 import 了 `@smithy/types`,上游 npm workspaces 靠依赖提升隐式可见,pnpm 严格 node_modules 下必须显式声明。这是对 vendor 文件唯一的改动,仅影响开发期类型解析,不影响运行时依赖图。
5. capstan 根 `pnpm-workspace.yaml` 另有 `allowBuilds`(跳过 canvas/esbuild/protobufjs 的安装脚本,均为测试或 CLI-bundle 用途,不影响 SDK 构建运行)。
6. 上游部分包的 vitest 配置 extends 上游根 `vitest.base.ts`(未 vendor,因 chord 未 vendor);vendor 内只做构建,测试仍在上游跑。

## 构建

在仓库根执行:

```sh
pnpm install
```

逐个构建(顺序即依赖顺序):

```sh
pnpm --filter @earendil-works/pi-telemetry run build
pnpm --filter @earendil-works/pi-schema run build
pnpm --filter @earendil-works/pi-tui run build        # 纯 JS 构建;原生终端集成可选(native/)
pnpm --filter @earendil-works/pi-codemode run build
pnpm --filter @earendil-works/pi-mcp run build
pnpm --filter @earendil-works/pi-ai run build         # 先跑 generate-models(需网络,拉 models.dev);离线重构建用 build:offline
pnpm --filter @earendil-works/pi-agent-core run build
pnpm --filter @earendil-works/pi-coding-agent run build:unbundled   # SDK 构建;完整 build 还会 esbuild CLI bundle(需 esbuild,未安装)
```

`typescript` 装在 capstan 根 devDependencies(根 `.bin` 在 pnpm 包脚本 PATH 内),各包的 `tsc` 因此可直接运行。

### pi-ai 模型目录

`pi-ai` 的 build 会先执行 `generate-models`(从 models.dev 等上游拉取模型目录,生成 `src/providers/data/` 下的 JSON,该目录不在 git 里)。之后离线重构建用 `build:offline`(校验已存在的 data 后再跑 tsc)。

### 冒烟验证

验收方式(临时脚本,不入库):在 `vendor/packages/coding-agent/` 下用 Node 直接 import 构建产物,`registerFauxProvider`(来自 `@earendil-works/pi-ai/compat`)注册脚本化 provider + `AuthStorage.inMemory` 写入 faux key + `modelRuntime.registerProvider` 注册 faux 模型,然后 `createAgentSession({ sessionManager: SessionManager.inMemory(), noTools: "all", modelRuntime, model })`,`session.prompt("ping")` 收到 faux 回复即通过。注意 `AuthStorage` 未从包入口导出,需从 `./dist/core/auth-storage.js` 相对导入(与上游测试一致,测试用源码深路径)。

### 构建产物(不入 git)

- `vendor/packages/*/dist/` — tsc 输出
- `vendor/packages/ai/src/providers/data/` — 生成的模型数据 JSON
- 其余生成物见 capstan 根 `.gitignore` 的 "Vendored pi" 一节

## 再 vendor(升级版本)步骤

1. `git clone --depth 1 --branch v<新版本> https://github.com/earendil-works/pi /tmp/pi-vendor-src`
2. 删除 `vendor/packages/{schema,telemetry,ai,agent,tui,mcp,codemode,coding-agent}`,从 `/tmp/pi-vendor-src/packages/` 重新拷贝这 8 个目录
3. 同步对比拷贝上游根 `LICENSE`、`tsconfig.base.json`、`scripts/package-files.mjs`(如有变化)
4. `pnpm install`,然后按上面顺序构建(pi-ai 联网生成模型数据)
5. 跑冒烟脚本(import `@earendil-works/pi-coding-agent` 的 `createAgentSession` + faux provider)
