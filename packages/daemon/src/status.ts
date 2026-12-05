import { request } from "node:http";

/** `capstan status` — read-only daemon probe (spec user story 50). */
export async function status(port = 7777, host = "127.0.0.1"): Promise<string> {
  const body = await new Promise<string>((resolve, reject) => {
    const req = request({ host, port, path: "/healthz", method: "GET", timeout: 2000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          reject(new Error(`daemon responded ${res.statusCode}`));
          return;
        }
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    req.on("error", reject);
    req.end();
  });
  return body;
}
