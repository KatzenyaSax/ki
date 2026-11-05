/**
 * 启动会话加载回归 — 验证「打开应用, 不点任何按钮就能看到已有会话」。
 *
 * 背景: 内核 hello 事件常早于渲染进程订阅就绪 (dev 模式 vite 加载慢时必现),
 * webContents.send 不缓冲会直接丢弃 → 初始 resume/list_workspaces 全部不发 →
 * 侧边栏空白, 直到用户点「新建会话」触发 refreshWorkspaces 才出现。
 * 修复: 主进程缓冲内核事件 + 渲染层 ready() 握手 + 窗口重载时重放 hello。
 *
 * 隔离环境: 临时 KI_HOME + KI_SESSIONS_DIR + 预置 2 个会话文件 (不碰真实数据)。
 * 用法: node app/scripts/verify-startup-sessions.mjs   (需先 npm run build -w @ki/app)
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const APP_DIR = path.join(ROOT, "app");
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const DEBUG_PORT = 9336;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ki-startup-home-"));
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "ki-startup-ws-"));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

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
  async waitFor(expr, timeoutMs = 40000, desc = expr) {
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
    env: {
      ...process.env,
      KI_HOME: path.join(tmpHome, ".ki"),
      KI_SESSIONS_DIR: path.join(tmpHome, "sessions"),
    },
  });
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = targets.find((t) => t.type === "page");
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => {
          ws.onopen = res;
          ws.onerror = () => rej(new Error("CDP WebSocket 连接失败"));
        });
        return new CDP(ws);
      }
    } catch {}
  }
  throw new Error("应用启动失败: 调试端口未就绪");
}

/** 预置会话文件 (格式与 Session.appendUser/setTitle 落盘一致) */
function seedSession(dir, name, title, text) {
  const meta = JSON.stringify({ id: crypto.randomUUID(), ts: Date.now(), kind: "meta", title });
  const user = JSON.stringify({ id: crypto.randomUUID(), ts: Date.now(), kind: "user", text });
  fs.writeFileSync(path.join(dir, `${name}.jsonl`), [meta, user].join("\n") + "\n", "utf8");
}

async function main() {
  console.log("=== ki 启动会话加载回归 ===\n");
  console.log(`隔离环境: home=${tmpHome} workspace=${tmpWs}`);

  // 1. 隔离 settings (假 key, 内核不调用 API)
  fs.mkdirSync(path.join(tmpHome, ".ki"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".ki", "settings.json"),
    JSON.stringify(
      { mode: "coding", workspace: tmpWs, providers: [{ id: "p1", name: "Smoke", apiKey: "test-key-not-used", model: "claude-sonnet-4-5" }], activeProviderId: "p1" },
      null,
      2,
    ),
  );

  // 2. 预置 2 个会话 (目录名 = sha1(工作空间路径).slice(0,8), 与 SessionManager.forWorkspace 一致)
  const hash = crypto.createHash("sha1").update(path.resolve(tmpWs)).digest("hex").slice(0, 8);
  const sessDir = path.join(tmpHome, "sessions", hash);
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, ".workspace"), path.resolve(tmpWs), "utf8");
  seedSession(sessDir, "aaaa1111", "回归会话 A", "第一条消息 A");
  await sleep(50); // mtime 区分排序
  seedSession(sessDir, "bbbb2222", "回归会话 B", "第一条消息 B");
  fs.writeFileSync(path.join(sessDir, ".latest"), path.join(sessDir, "bbbb2222.jsonl"), "utf8");

  // 3. 启动并断言
  const cdp = await launchApp();
  await cdp.send("Runtime.enable");
  await cdp.waitFor(`!!document.querySelector('.sidebar')`, 30000, "侧边栏渲染");
  await sleep(4000); // 等 hello → resume + list_workspaces 完成

  const first = JSON.parse(
    await cdp.eval(`JSON.stringify({
      items: document.querySelectorAll('.session-item').length,
      titles: [...document.querySelectorAll('.session-item-title')].map(e => e.textContent).sort(),
      emptyBadge: !!document.querySelector('.sidebar-empty, .ws-empty')
    })`),
  );
  check("首次加载直接显示 2 个已有会话 (无需任何点击)", first.items === 2, `items=${first.items}`);
  check("会话标题正确渲染", JSON.stringify(first.titles) === JSON.stringify(["回归会话 A", "回归会话 B"]), first.titles.join(" / "));
  check("无「暂无会话/无工作空间」空提示", !first.emptyBadge);

  // 4. 窗口重载 (内核已运行, hello 不会再主动发 — 依赖重放恢复)
  await cdp.send("Page.enable");
  await cdp.send("Page.reload");
  await cdp.waitFor(`!!document.querySelector('.sidebar')`, 30000, "重载后侧边栏渲染");
  await sleep(4000);
  const reloaded = JSON.parse(
    await cdp.eval(`JSON.stringify({
      items: document.querySelectorAll('.session-item').length,
      messages: document.querySelectorAll('.msg-row, .message').length
    })`),
  );
  check("窗口重载后会话列表恢复 (重放 hello)", reloaded.items === 2, `items=${reloaded.items}`);
  check("窗口重载后最近会话消息恢复", reloaded.messages > 0, `messages=${reloaded.messages}`);

  // 汇总
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n=== 验收汇总: ${passed}/${results.length} ===`);
  electronProc?.kill();
  await sleep(500);
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpWs, { recursive: true, force: true });
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error("验收失败:", err.message);
  electronProc?.kill();
  process.exit(1);
});
