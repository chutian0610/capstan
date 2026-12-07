import { request } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 主动通知(spec §无人值守通知留 v2):Run 到达需要人知道的终态/卡点时,
 * 推送到 ntfy 或任意 webhook 端点。设计约束:
 * - 通知失败绝不影响引擎:发送是 fire-and-forget,错误只落 stderr。
 * - 配置是声明数据:<stateRoot>/notify.json(不入 git,与 providers.json 同级)。
 * - 只推状态转变,不推过程(queued/running 是控制台的活,不是手机的)。
 */
export interface NotifyConfig {
  /** ntfy topic URL(s), e.g. https://ntfy.sh/capstan-victor. */
  ntfy?: string[];
  /** Generic webhook endpoint(s); POST the JSON payload. */
  webhook?: string[];
  /** Which transitions notify (default: parked + terminal failures). */
  events?: Array<"parked" | "completed" | "failed" | "rejected" | "cancelled">;
}

export interface RunNotification {
  runId: number;
  flowName: string;
  status: string;
  /** Parked reason / terminal detail — the human-facing one-liner. */
  reason: string | null;
}

export function loadNotifyConfig(stateRoot: string): NotifyConfig {
  const path = join(stateRoot, "notify.json");
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as NotifyConfig;
    return {
      ntfy: Array.isArray(parsed.ntfy) ? parsed.ntfy.filter((u) => typeof u === "string") : undefined,
      webhook: Array.isArray(parsed.webhook) ? parsed.webhook.filter((u) => typeof u === "string") : undefined,
      events: Array.isArray(parsed.events) ? parsed.events : undefined,
    };
  } catch {
    return {};
  }
}

const DEFAULT_EVENTS: Array<NonNullable<NotifyConfig["events"]>[number]> = ["parked", "failed", "rejected"];
const STATUS_TITLE: Record<string, string> = {
  parked: "⏸ 需要你",
  completed: "✓ 完成",
  failed: "✗ 失败",
  rejected: "✗ 被驳回",
  cancelled: "⊕ 已取消",
};

/**
 * Fire-and-forget notification fan-out. Never throws; never blocks the engine
 * (socket errors surface on stderr only). Returns the number of delivery
 * attempts started (for tests: await the returned promise to observe them).
 */
export function dispatchNotify(config: NotifyConfig, notification: RunNotification): Promise<number> {
  const events: string[] = config.events ?? DEFAULT_EVENTS;
  if (!events.includes(notification.status)) return Promise.resolve(0);
  const targets = [...(config.ntfy ?? []), ...(config.webhook ?? [])];
  if (targets.length === 0) return Promise.resolve(0);
  const title = STATUS_TITLE[notification.status] ?? notification.status;
  const body = `Run #${notification.runId} · ${notification.flowName}${notification.reason ? `\n${notification.reason}` : ""}`;
  return Promise.all(
    targets.map(
      (target) =>
        new Promise<void>((resolve) => {
          try {
            const url = new URL(target);
            const payload = JSON.stringify({ title, body, runId: notification.runId, status: notification.status, flow: notification.flowName, reason: notification.reason });
            const req = request(
              {
                hostname: url.hostname,
                port: url.port || (url.protocol === "https:" ? 443 : 80),
                path: url.pathname + url.search,
                method: "POST",
                headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
                timeout: 5000,
              },
              (res) => {
                res.resume();
                res.on("end", () => resolve());
              },
            );
            req.on("timeout", () => {
              req.destroy();
              resolve();
            });
            req.on("error", (error) => {
              console.error(`capstan: notify ${target} failed: ${error.message}`);
              resolve();
            });
            req.write(payload);
            req.end();
          } catch (error) {
            console.error(`capstan: notify ${target} failed: ${error instanceof Error ? error.message : String(error)}`);
            resolve();
          }
        }),
    ),
  ).then(() => targets.length);
}
