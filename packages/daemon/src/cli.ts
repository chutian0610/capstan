import { serve } from "./serve.ts";
import { status } from "./status.ts";

interface ParsedArgs {
  command: "serve" | "status";
  port?: number;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (command !== "serve" && command !== "status") {
    console.error("usage: capstan serve [--port N] | capstan status [--port N]");
    process.exit(2);
  }
  let port: number | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--port") {
      port = Number(rest[i + 1]);
      i++;
    }
  }
  return { command, port };
}

const args = parseArgs(process.argv.slice(2));

if (args.command === "serve") {
  serve({ port: args.port }).catch((error: unknown) => {
    console.error("daemon failed:", error);
    process.exit(1);
  });
} else {
  status(args.port)
    .then((body) => {
      console.log("daemon: up");
      console.log(body);
    })
    .catch(() => {
      console.log("daemon: unreachable");
      process.exit(1);
    });
}
