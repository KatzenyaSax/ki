/**
 * MCP 冒烟脚本 (v2-② Part2): 用真实 MCP 服务器验证握手 → tools/list → tools/call。
 * 用法: npm run mcp:smoke -w @ki/core -- <command> [args...]
 * 例:   npm run mcp:smoke -w @ki/core -- npx -y @modelcontextprotocol/server-everything
 */
import { McpClient } from "../src/mcp/client.js";

const [command, ...args] = process.argv.slice(2);
if (!command) {
  process.stderr.write("用法: npm run mcp:smoke -w @ki/core -- <command> [args...]\n");
  process.exit(1);
}

const client = new McpClient(
  { id: "smoke", name: "Smoke", transport: "stdio", command, args, enabled: true },
  (line) => process.stderr.write(`[server] ${line}\n`),
);

const timeout = setTimeout(() => {
  process.stderr.write("冒烟超时 (60s)\n");
  client.close();
  process.exit(1);
}, 60_000);

try {
  const t0 = Date.now();
  await client.connect();
  const tools = client.toolDefs;
  process.stdout.write(`✅ 连接成功 (${Date.now() - t0}ms): ${tools.length} 个工具\n`);
  for (const t of tools.slice(0, 30)) {
    process.stdout.write(`   - ${t.name}${t.annotations?.readOnlyHint ? " [只读]" : ""}: ${(t.description ?? "").split("\n")[0]?.slice(0, 80)}\n`);
  }

  const echo = tools.find((t) => t.name === "echo");
  if (echo) {
    const res = await client.call("echo", { message: "hi from ki" });
    process.stdout.write(`✅ echo 调用: isError=${res.isError === true} content=${res.content.slice(0, 120)}\n`);
  } else {
    process.stdout.write("(无 echo 工具, 跳过调用)\n");
  }
  clearTimeout(timeout);
  client.close();
  process.exit(0);
} catch (err) {
  process.stderr.write(`❌ 冒烟失败: ${err instanceof Error ? err.message : String(err)}\n`);
  client.close();
  process.exit(1);
}
