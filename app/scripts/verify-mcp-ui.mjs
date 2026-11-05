/**
 * MCP 设置页 UI 验收 (v2-② Part2) — CDP 驱动真实 Electron 界面。
 * 隔离环境: 临时 USERPROFILE (独立 ~/.ki) + 临时工作空间 + 假 API key + 真 MCP fixture 服务器。
 * 覆盖: MCP 区块渲染 / 连接状态实时显示 (已连接·6 个工具) / 停用↔启用热更新 /
 *       添加 (stdio + 远程表单切换) / 删除 / 配置文件落盘 (settings.json + mcp-servers.json)。
 * 用法: node app/scripts/verify-mcp-ui.mjs   (需先 npm run build -w @ki/app)
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const APP_DIR = path.join(ROOT, "app");
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const FIXTURE = path.join(ROOT, "core", "test", "fixtures", "mcp-echo-server.mjs");
const DEBUG_PORT = 9334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ki-mcp-ui-home-"));
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "ki-mcp-ui-ws-"));
const results = [];

function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m);
        this.pending.delete(m.id);
      }
    };
  }
  send(method, params = {}) {
    return new Promise((res) => {
      const id = ++this.id;
      this.pending.set(id, res);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result?.result?.value;
  }
  async waitFor(expr, timeoutMs = 30000, desc = expr) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const v = await this.eval(expr);
        if (v) return v;
      } catch {}
      await sleep(250);
    }
    throw new Error(`等待超时: ${desc}`);
  }
}

let electronProc = null;
async function launchApp() {
  electronProc = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${DEBUG_PORT}`], {
    cwd: APP_DIR,
    stdio: ["ignore", "ignore", "inherit"],
    // 隔离真实 ~/.ki: KI_HOME 控制 settings/mcp 配置, KI_SESSIONS_DIR 控制会话目录
    env: {
      ...process.env,
      KI_HOME: path.join(tmpHome, ".ki"),
      KI_SESSIONS_DIR: path.join(tmpHome, "sessions"),
    },
  });
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page");
      if (page) return new CDP(new WebSocket(page.webSocketDebuggerUrl));
    } catch {}
  }
  throw new Error("应用启动失败: 调试端口未就绪");
}

const mcpRow = (name) =>
  `[...document.querySelectorAll('.provider-item.mcp-item')].find(el => (el.querySelector('.provider-name')?.textContent ?? '').includes(${JSON.stringify(name)}))`;

/** 点击某 MCP 行内指定文字的按钮 (重连/停用/启用/编辑) */
const clickMcpAction = (name, text) =>
  `[...((${mcpRow(name)})?.querySelectorAll('.mcp-actions .btn') ?? [])].find(b => b.textContent.trim() === ${JSON.stringify(text)})?.click()`;

const clickByText = (container, text) =>
  `[...document.querySelectorAll(${JSON.stringify(container)})].find(b => b.textContent.includes(${JSON.stringify(text)}))?.click()`;

// React 受控输入: 原生 setter + input 事件
const setInput = (selector, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  return true;
})()`;

async function main() {
  console.log("=== ki MCP 设置页 UI 验收 ===\n");
  console.log(`隔离环境: home=${tmpHome} workspace=${tmpWs}`);

  // 隔离的 ~/.ki/settings.json: 假 key (内核可启动, 不调用 API) + fixture MCP 服务器
  fs.mkdirSync(path.join(tmpHome, ".ki"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".ki", "settings.json"),
    JSON.stringify(
      {
        mode: "coding",
  workspace: tmpWs,
        providers: [{ id: "p1", name: "Smoke", apiKey: "test-key-not-used", model: "claude-sonnet-4-5" }],
        activeProviderId: "p1",
        mcpServers: [
          {
            id: "echo-server",
            name: "Echo",
            transport: "stdio",
            command: process.execPath,
            args: [FIXTURE],
            enabled: true,
          },
        ],
      },
      null,
      2,
    ),
  );

  const cdp = await launchApp();
  try {
    // 打开设置
    await cdp.waitFor(`!!document.querySelector('.sidebar-footer .footer-item')`, 20000, "侧边栏加载");
    await cdp.eval(`document.querySelector('.sidebar-footer .footer-item').click()`);
    await cdp.waitFor(`!!document.querySelector('.settings-body')`, 10000, "设置页打开");
    const hasSection = await cdp.eval(`document.querySelector('.settings-body')?.textContent.includes('MCP 服务器') ?? false`);
    check("设置页显示 MCP 区块", hasSection === true);

    // 运行时状态: 内核连接 fixture → 已连接 · 6 个工具
    const statusExpr = `${mcpRow("Echo")}?.querySelector('.mcp-state')?.textContent ?? ''`;
    const status = await cdp.waitFor(`(${statusExpr}).includes('已连接')`, 60000, "Echo 显示已连接");
    const text = await cdp.eval(statusExpr);
    check("MCP 服务器连接状态实时显示", /已连接/.test(text), text);
    check("工具数量正确 (6)", /6 个工具/.test(text), text);

    // mcp-servers.json 已由主进程写入
    const mcpFile = path.join(tmpHome, ".ki", "mcp-servers.json");
    const fileOk = fs.existsSync(mcpFile) && JSON.parse(fs.readFileSync(mcpFile, "utf8")).some((s) => s.id === "echo-server");
    check("mcp-servers.json 落盘", fileOk === true, mcpFile);

    // 停用 → 状态变已停用; 启用 → 恢复已连接 (热更新, 不重启内核)
    await cdp.eval(clickMcpAction("Echo", "停用"));
    const disabledText = await cdp.waitFor(
      `(${statusExpr}).includes('已停用') && (${statusExpr})`,
      15000,
      "Echo 已停用",
    );
    check("停用热更新 (已停用)", /已停用/.test(disabledText), disabledText);
    await cdp.eval(clickMcpAction("Echo", "启用"));
    const backText = await cdp.waitFor(`(${statusExpr}).includes('已连接') && (${statusExpr})`, 30000, "Echo 恢复连接");
    check("重新启用热更新 (已连接)", /已连接/.test(backText), backText);

    // 添加服务器: 表单切换 stdio → http 显示 URL 字段
    await cdp.eval(clickByText(".settings-actions .btn", "＋ 添加服务器"));
    await cdp.waitFor(`!!document.querySelector('.field-select, .field select')`, 5000, "表单打开");
    await cdp.eval(setInput(".field select", "http"));
    const urlField = await cdp.waitFor(
      `[...document.querySelectorAll('.field input')].some(i => (i.placeholder ?? '').startsWith('https://example.com'))`,
      5000,
      "远程 URL 字段出现",
    );
    check("表单切换远程显示 URL 字段", urlField === true);
    await cdp.eval(setInput(".field select", "stdio"));
    await cdp.waitFor(
      `[...document.querySelectorAll('.field input')].some(i => (i.placeholder ?? '').includes('npx'))`,
      5000,
      "切回 stdio 命令字段",
    );

    // 填名称 + 命令 → 保存
    await cdp.eval(setInput(".field input[type=text]", "Smoke"));
    await cdp.eval(setInput(`.field input[placeholder*="npx"]`, process.execPath));
    await cdp.eval(clickByText(".settings-actions .btn", "保存"));
    await cdp.waitFor(`!!(${mcpRow("Smoke")})`, 10000, "新服务器行出现");
    const settings = JSON.parse(fs.readFileSync(path.join(tmpHome, ".ki", "settings.json"), "utf8"));
    check("保存后进入配置 (settings.json)", settings.mcpServers?.length === 2, `数量=${settings.mcpServers?.length}`);
    const saved = settings.mcpServers.find((s) => s.name === "Smoke");
    check("配置内容正确 (transport/command/args)", saved?.transport === "stdio" && saved?.command === process.execPath, JSON.stringify(saved));
    check("新建 id 用名称 slug (工具名可读)", saved?.id === "smoke", `id=${saved?.id}`);

    // 删除服务器
    await cdp.eval(`window.confirm = () => true`);
    await cdp.eval(clickMcpAction("Smoke", "编辑"));
    await cdp.waitFor(`!!document.querySelector('.btn.danger')`, 5000, "删除表单打开");
    await cdp.eval(clickByText(".settings-actions .btn", "删除此服务器"));
    await cdp.waitFor(`!(${mcpRow("Smoke")})`, 10000, "服务器行消失");
    const after = JSON.parse(fs.readFileSync(path.join(tmpHome, ".ki", "settings.json"), "utf8"));
    check("删除后配置只剩 1 个", after.mcpServers?.length === 1, `数量=${after.mcpServers?.length}`);

    // 全部重连按钮存在
    const reconnectBtn = await cdp.eval(`[...document.querySelectorAll('.settings-actions .btn')].some(b => b.textContent.includes('全部重连'))`);
    check("全部重连按钮存在", reconnectBtn === true);
  } catch (err) {
    check(`流程异常: ${err.message}`, false);
  } finally {
    electronProc?.kill();
    await sleep(1500);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }

  console.log("\n=== 验收汇总 ===");
  const pass = results.filter((r) => r.ok).length;
  console.log(`PASS ${pass}/${results.length}`);
  for (const r of results.filter((r) => !r.ok)) console.log(`  ❌ ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  process.exit(pass === results.length ? 0 : 1);
}

await main();
