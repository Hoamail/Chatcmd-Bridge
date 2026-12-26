import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import worker from "./src/index.js";

const token = fs
  .readFileSync(path.join(os.homedir(), "chatcmd-bridge/server/.token"), "utf8")
  .trim();

const env = {
  LINUX_ORIGIN: "https://laptop-linux.tail535032.ts.net",
  WINDOWS_ORIGIN: "https://laptop-38lf800m.tail535032.ts.net",
  PROBE_TIMEOUT_MS: "2500",
  CONNECT_TIMEOUT_MS: "4000",
};

async function run() {
  console.log("=== 1. /_router/health ===");
  const r1 = await worker.fetch(new Request("https://router.local/_router/health"), env);
  console.log("status:", r1.status);
  console.log(await r1.text());

  console.log("\n=== 2. POST /mcp/<token> initialize (routed via Linux) ===");
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "cf-router-test", version: "1.0.0" },
    },
  });
  const r2 = await worker.fetch(
    new Request(`https://router.local/mcp/${token}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initBody,
    }),
    env
  );
  console.log("status:", r2.status, "upstream:", r2.headers.get("x-chatcmd-upstream"), "session:", Boolean(r2.headers.get("mcp-session-id")));
  const t2 = await r2.text();
  console.log("body preview:", t2.slice(0, 220));

  console.log("\n=== 3. Non-MCP path -> 404 ===");
  const r3 = await worker.fetch(new Request("https://router.local/random"), env);
  console.log("status:", r3.status);

  console.log("\n=== 4. Failover test (Windows first offline -> Linux) ===");
  const r4 = await worker.fetch(
    new Request(`https://router.local/mcp/${token}`, { method: "GET" }),
    {
      ...env,
      LINUX_ORIGIN: "https://laptop-38lf800m.tail535032.ts.net",
      WINDOWS_ORIGIN: "https://laptop-linux.tail535032.ts.net",
    }
  );
  console.log("status:", r4.status, "upstream:", r4.headers.get("x-chatcmd-upstream"));
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
