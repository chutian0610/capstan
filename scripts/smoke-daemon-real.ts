/**
 * 冒烟 2:daemon 全链路 —— writer 包 write flow,同一 Run 内真假 provider 混跑:
 * draft(magpie/glm-5.3-flash 真模型,write 工具)→ edit(faux,ask 门)→
 * 人工 approve → publish 门落库。缰绳对两者一视同仁。
 * 用法: MAGPIE_API_KEY=... npx tsx scripts/smoke-daemon-real.ts
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { serve } from "../packages/daemon/src/serve.ts";

const key = process.env.MAGPIE_API_KEY;
if (!key) {
  console.error("需要 MAGPIE_API_KEY 环境变量");
  process.exit(1);
}

const stateRoot = mkdtempSync(join(tmpdir(), "capstan-smoke2-"));
writeFileSync(join(stateRoot, "providers.json"), JSON.stringify({ magpie: key }));
const gateway = process.env.MAGPIE_GATEWAY;
if (!gateway) {
  console.error("需要 MAGPIE_GATEWAY 环境变量(如 http://192.168.x.x:3425/v1)");
  process.exit(1);
}
writeFileSync(join(stateRoot, "gateways.json"), JSON.stringify({ magpie: gateway }));

const repoRoot = join(new URL("..", import.meta.url).pathname);
const daemon = await serve({ stateRoot, packsRoot: join(repoRoot, "packages", "packs") });

function httpJson(method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port: daemon.port,
        path,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          authorization: `Bearer ${daemon.authToken}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForRunStatus(runId: number, statuses: string[], timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson("GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} 未到达 ${statuses};最后=${res.json.status}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

try {
  console.log("== 安装 writer 包...");
  const install = await httpJson("POST", "/packs/writer/install");
  if (install.status !== 201) throw new Error(`install 失败: ${install.status} ${JSON.stringify(install.json)}`);
  const ws = install.json.workspace;
  console.log("✓ workspace:", ws.root);

  console.log("== 起 write flow(draft=真模型 magpie/glm-5.3-flash)...");
  const started = await httpJson("POST", "/packs/writer/flows/write/runs", {
    workspaceId: ws.id,
    inputs: { topic: "SQLite 严格工作流:为什么推进要靠引擎裁决" },
  });
  if (started.status !== 202) throw new Error(`start 失败: ${started.status} ${JSON.stringify(started.json)}`);
  const runId = started.json.runId;
  console.log("✓ run:", runId);

  console.log("== 等待 ask 门 park(draft 真模型写稿 → edit faux 提问)...");
  const parked = await waitForRunStatus(runId, ["parked"]);
  console.log("✓ parked:", parked.parkedReason);

  console.log("== 人工审查:approve...");
  await httpJson("POST", `/runs/${runId}/ask`, { decision: "approve", note: "冒烟通过" });

  const done = await waitForRunStatus(runId, ["completed"]);
  console.log("✓ 终态:", done.status);

  const assets = await httpJson("GET", `/workspaces/${ws.id}/assets`);
  console.log("✓ 资产索引:", assets.json.assets.map((a: any) => `${a.path} (${a.fingerprint.slice(0, 24)}...)`));
  const draftPath = join(ws.root, "published");
  console.log("published/ 内容:", existsSync(draftPath) ? "存在" : "缺失");

  const draftFile = assets.json.assets[0]?.path;
  if (assets.json.assets.length !== 1 || !draftFile) throw new Error("资产数量不为 1");
  console.log("--- 文章落盘(节选)---");
  const { readFileSync } = await import("node:fs");
  console.log(readFileSync(join(ws.root, draftFile), "utf8").slice(0, 300));

  console.log("✓✓ 冒烟 2 通过:daemon 全链路真模型写作 → 门 → 落库");
} finally {
  await daemon.close();
  rmSync(stateRoot, { recursive: true, force: true });
}
