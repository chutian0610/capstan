/**
 * 票 #17 真模型验收:ask 门显示**模型自己的问题**而不是 YML 模板。
 * 直连 RealPiRunner(不起 daemon);网关与 key 走 ~/.capstan 配置。
 * 用法:npx tsx scripts/smoke-ask-tool.ts
 */
import { RealPiRunner } from "../packages/daemon/src/pi-runner-real.ts";
import { loadProviderKeys } from "../packages/daemon/src/provider-keys.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const home = process.env.HOME ?? "~";
const keys = loadProviderKeys(join(home, ".capstan"));
const gateways = JSON.parse(readFileSync(join(home, ".capstan", "gateways.json"), "utf8")) as Record<string, string>;
const packModels = JSON.parse(readFileSync(join(home, ".capstan", "pack-models.json"), "utf8")) as Record<string, { provider: string; model: string }>;
const { provider, model } = packModels.writer;

const runner = new RealPiRunner({ providerKeys: keys, customGateways: gateways });
const ws = mkdtempSync(join(tmpdir(), "capstan-ask-ws-"));

console.log(`== 真模型 ask 验收 (${provider}/${model}) ==`);
const result = await runner.runSession({
  systemPrompt:
    "你是一个编辑审查 agent。审查用户给出的文章草稿。若文章可以发布,直接回复'可发布'并结束;若有需要人判断的问题,调用 ask 工具提出一个问题并给出你的推荐。",
  userMessage: "文章草稿如下:\n\n# 严格工作流\n\n模型说完成了就算完成吗?显然不是——文件的门说了才算。",
  allowedTools: [],
  maxOutputTokens: 2048,
  workspaceRoot: ws,
  askTool: true,
  provider,
  model,
});
console.log("askQuestion:", JSON.stringify(result.askQuestion));
console.log("finalText:", JSON.stringify(result.finalText.slice(0, 150)));

if (!result.askQuestion) {
  console.error("✗ 模型没有调用 ask 工具(可能它认为可发布——重跑或换一个更需要判断的草稿)");
  process.exit(1);
}
if (!result.askQuestion.recommended) {
  console.error("✗ recommended 缺失(应为模型给的推荐)");
  process.exit(1);
}
console.log("✓ 验收通过:ask 门将显示模型自己的问题与推荐,而不是 YML 模板");
