/**
 * 真模型冒烟:RealPiRunner 按 Stage provider/model 接线 LAN 网关(magpie,
 * OpenAI 兼容,后面是 zhipu/glm-5.3-flash)。自定义网关走 pi 官方 models.json
 * 约定($ENV 插值,明文不落盘);内置 provider(zai 等)走目录 + AuthStorage。
 * 用法: MAGPIE_API_KEY=... npx tsx scripts/smoke-real-model.ts
 * (不经代理:LAN 地址;shell 的 HTTP_PROXY 会劫持)
 */
import { RealPiRunner } from "../packages/daemon/src/pi-runner-real.ts";
import { loadProviderKeys } from "../packages/daemon/src/provider-keys.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const key = process.env.MAGPIE_API_KEY;
if (!key) {
  console.error("需要 MAGPIE_API_KEY 环境变量");
  process.exit(1);
}

// 临时 stateRoot:providers.json 只为 loadProviderKeys 的文件优先路径服务。
const stateRoot = mkdtempSync(join(tmpdir(), "capstan-smoke-"));
writeFileSync(join(stateRoot, "providers.json"), JSON.stringify({ magpie: key }));

const gateway = process.env.MAGPIE_GATEWAY;
if (!gateway) {
  console.error("需要 MAGPIE_GATEWAY 环境变量(如 http://192.168.x.x:3425/v1)");
  process.exit(1);
}

const runner = new RealPiRunner({
  providerKeys: loadProviderKeys(stateRoot),
  customGateways: { magpie: gateway },
});
const workspaceRoot = mkdtempSync(join(tmpdir(), "capstan-smoke-ws-"));

console.log("== 冒烟 1:真模型 draft(writer 包 Stage 语义,write 工具 + 系统 prompt)...");
const result = await runner.runSession({
  systemPrompt: "作家包·起稿:围绕主题写一篇极短文章草稿(markdown,frontmatter 带 title),用 write 工具写入 drafts/ 下。全文不超过 120 字。",
  userMessage: "主题:严格工作流的缰绳",
  allowedTools: ["write"],
  maxOutputTokens: 2048,
  workspaceRoot,
  provider: "magpie",
  model: "glm-5.3-flash",
});
console.log("finalText:", JSON.stringify(result.finalText.slice(0, 200)));
console.log("tokens:", { input: result.inputTokens, output: result.outputTokens });
console.log("artifacts:", result.artifacts.map((a) => a.path));

if (result.artifacts.length === 0) {
  console.error("✗ 真模型未产出 artifact(write 工具未被调用)");
  process.exit(1);
}
const content = result.artifacts[0]!.content;
console.log("--- 产出 ---");
console.log(content.slice(0, 500));
if (!content.includes("title:") || content.length < 40) {
  console.error("✗ 产出不像 frontmatter 文章");
  process.exit(1);
}
console.log("✓ 冒烟 1 通过:真模型接 runner 缝,write 产物被提取");
