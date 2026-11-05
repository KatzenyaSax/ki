/**
 * v3 安全模型 + 子代理 UI 验收 — CDP 驱动真实 Electron (KI_PROVIDER=fake, 不烧 token)。
 *
 * 隔离环境: 临时 KI_HOME / KI_SESSIONS_DIR / 工作空间; 预置会话使 ChatView 直接可用。
 * 覆盖:
 *   1) 敏感确认弹窗 (写 .env): 警告文案 + 无「本次会话全部允许」+ 允许后执行
 *   2) 污染来源提示 (出界 read 静默 → 写确认携带 contextSources)
 *   3) 未信任横幅 + 一键信任 (hello.trusted 切换, 内核重启)
 *   4) 子代理折叠卡片 (subagent_event → 工具序列 + 结论回填)
 *
 * 用法: node app/scripts/verify-v3-security.mjs   (需先 npm run build -w @ki/app)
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
const DEBUG_PORT = 9338;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ki-v3-home-"));
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "ki-v3-ws-"));
const sessRoot = path.join(tmpHome, "sessions");
const outsideProbe = path.join(path.dirname(tmpWs), "ki-v3-outside-probe.txt");
const results = [];

const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---- 隔离环境预置 ----

function seedSession() {
  const hash = crypto.createHash("sha1").update(path.resolve(tmpWs)).digest("hex").slice(0, 8);
  const dir = path.join(sessRoot, hash);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".workspace"), path.resolve(tmpWs), "utf8");
  const meta = JSON.stringify({ id: crypto.randomUUID(), ts: Date.now(), kind: "meta", title: "v3 冒烟" });
  const user = JSON.stringify({ id: crypto.randomUUID(), ts: Date.now(), kind: "user", text: "你好" });
  const file = path.join(dir, "v3seed.jsonl");
  fs.writeFileSync(file, [meta, user].join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(dir, ".latest"), file, "utf8");
}

function writeSettings({ trust }) {
  fs.mkdirSync(path.join(tmpHome, ".ki"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".ki", "settings.json"),
    JSON.stringify(
      {
        mode: "coding",
  workspace: tmpWs,
        workspaceTrust: { [tmpWs]: trust },
        providers: [{ id: "p1", name: "Smoke", apiKey: "test-key-not-used", model: "claude-sonnet-4-5" }],
        activeProviderId: "p1",
      },
      null,
      2,
    ),
  );
}

fs.writeFileSync(outsideProbe, "这是工作区外的外部内容", "utf8");
seedSession();

// ---- CDP ----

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
      await sleep(200);
    }
    throw new Error(`等待超时: ${desc}`);
  }
}

let currentProc = null;

async function launchApp({ scenario, trust }) {
  writeSettings({ trust });
  currentProc = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${DEBUG_PORT}`], {
    cwd: APP_DIR,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      KI_HOME: path.join(tmpHome, ".ki"),
      KI_SESSIONS_DIR: sessRoot,
      KI_PROVIDER: "fake",
      KI_FAKE_SCENARIO: scenario,
    },
  });
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = targets.find((t) => t.type === "page");
      if (page) return new CDP(new WebSocket(page.webSocketDebuggerUrl));
    } catch {}
  }
  throw new Error("应用启动失败: 调试端口未就绪");
}

async function killApp() {
  currentProc?.kill();
  currentProc = null;
  // 等端口释放, 避免下次启动撞端口
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    try {
      await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    } catch {
      return;
    }
  }
}

// ---- 页面操作助手 ----

// React 受控输入: 原生 setter + input 事件
const setInput = (selector, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`;

const clickButton = (container, text) =>
  `[...document.querySelectorAll(${JSON.stringify(container)} + ' .btn')].find(b => b.textContent.trim() === ${JSON.stringify(text)})?.click() ?? false`;

/** 按卡片标题定位工具卡片 (会话恢复后历史卡片也在, 需精确选择) */
const cardByText = (text) =>
  `[...document.querySelectorAll('.tool-card')].find(c => (c.querySelector('.tool-summary')?.textContent ?? '').includes(${JSON.stringify(text)}))`;

async function sendPrompt(cdp, text) {
  await cdp.waitFor(`!!document.querySelector('.composer-input')`, 30000, "输入框渲染");
  await cdp.eval(setInput(".composer-input", text));
  await sleep(150);
  await cdp.eval(
    `(() => { const el = document.querySelector('.composer-input'); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`,
  );
}

async function waitForFile(file, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fs.existsSync(file)) return true;
    await sleep(200);
  }
  return false;
}

// ---- 场景 ----

async function caseSensitiveConfirm() {
  console.log("\n--- 1) 敏感确认弹窗 (写 .env) ---");
  const cdp = await launchApp({ scenario: "writeSecret", trust: true });
  try {
    await sendPrompt(cdp, "把配置写进 .env");
    await cdp.waitFor(`!!document.querySelector('.dialog.sensitive')`, 20000, "敏感确认弹窗");
    const info = JSON.parse(
      await cdp.eval(`JSON.stringify({
        text: document.querySelector('.dialog')?.textContent ?? '',
        allowSession: [...document.querySelectorAll('.dialog .btn')].some(b => b.textContent.includes('本次会话全部允许')),
        buttons: [...document.querySelectorAll('.dialog .btn')].map(b => b.textContent.trim())
      })`),
    );
    check("弹窗标记敏感并解释原因 (敏感文件)", info.text.includes("敏感文件"), info.text.slice(0, 60));
    check("敏感弹窗不提供「本次会话全部允许」", info.allowSession === false, info.buttons.join("/"));
    await cdp.eval(clickButton(".dialog", "允许"));
    check("允许后 .env 被执行写入", await waitForFile(path.join(tmpWs, ".env")));
  } finally {
    await killApp();
  }
}

async function caseContamination() {
  console.log("\n--- 2) 污染来源提示 (出界 read → 写确认) ---");
  const cdp = await launchApp({ scenario: "outsideThenWrite", trust: true });
  try {
    await sendPrompt(cdp, "读外部文件然后写 a.txt");
    await cdp.waitFor(`!!document.querySelector('.dialog.sensitive')`, 20000, "污染敏感确认弹窗");
    const text = await cdp.eval(`document.querySelector('.dialog')?.textContent ?? ''`);
    check("安全评估: 出界 read 静默 (先到的是写确认)", text.includes("修改文件 a.txt") || text.includes("a.txt"), text.slice(0, 80));
    check("弹窗提示上下文已污染", text.includes("外部内容"), text.slice(0, 80));
    check("弹窗列出污染来源 (工作区外文件名)", text.includes("ki-v3-outside-probe.txt"), text.slice(0, 120));
    await cdp.eval(clickButton(".dialog", "允许"));
    check("允许后 a.txt 写入", await waitForFile(path.join(tmpWs, "a.txt")));
  } finally {
    await killApp();
  }
}

async function caseWorkspaceTrust() {
  console.log("\n--- 3) 未信任横幅 + 一键信任 ---");
  const cdp = await launchApp({ scenario: "textOnly", trust: false });
  try {
    await cdp.waitFor(`!!document.querySelector('.trust-banner')`, 25000, "未信任横幅");
    const text = await cdp.eval(`document.querySelector('.trust-banner')?.textContent ?? ''`);
    check("未信任横幅显示 (hello.trusted=false)", text.includes("未信任"), text.slice(0, 60));
    await cdp.eval(`[...document.querySelectorAll('.trust-banner .btn')].find(b => b.textContent.includes('信任此项目'))?.click()`);
    await cdp.waitFor(`!document.querySelector('.trust-banner')`, 25000, "信任后横幅消失 (内核重启)");
    const settings = JSON.parse(fs.readFileSync(path.join(tmpHome, ".ki", "settings.json"), "utf8"));
    check("信任状态已持久化 (settings.workspaceTrust)", settings.workspaceTrust?.[tmpWs] === true);
  } finally {
    await killApp();
  }
}

async function caseSubagent() {
  console.log("\n--- 4) 子代理折叠卡片 ---");
  const cdp = await launchApp({ scenario: "subagentDemo", trust: true });
  try {
    await sendPrompt(cdp, "派个子代理看看目录");
    await cdp.waitFor(`!!document.querySelector('.dialog')`, 20000, "子代理派发确认");
    await cdp.eval(clickButton(".dialog", "允许"));
    await cdp.waitFor(`!!(${cardByText("派发子任务")})`, 20000, "子代理工具卡片");
    const headline = await cdp.eval(`(${cardByText("派发子任务")})?.querySelector('.tool-summary')?.textContent ?? ''`);
    check("卡片显示派发子任务", headline.includes("派发子任务"), headline);
    // 展开卡片 → 工具序列
    await cdp.eval(`(${cardByText("派发子任务")})?.querySelector('.tool-card-head')?.click()`);
    await cdp.waitFor(`!!(${cardByText("派发子任务")})?.querySelector('.subagent-tool-row')`, 15000, "子代理工具序列");
    const subTool = await cdp.eval(`(${cardByText("派发子任务")})?.querySelector('.subagent-tool-row')?.textContent ?? ''`);
    check("可展开子代理工具序列", subTool.includes("列出目录") || subTool.includes("ls"), subTool);
    await cdp.waitFor(`((${cardByText("派发子任务")})?.textContent ?? '').includes('子结论')`, 20000, "子代理结论回填");
    const main = await cdp.eval(`[...document.querySelectorAll('.msg-bubble.assistant')].at(-1)?.textContent ?? ''`);
    check("主对话继续并输出主结论", main.includes("主结论"), main.slice(0, 60));
  } finally {
    await killApp();
  }
}

async function main() {
  console.log("=== ki v3 安全 + 子代理 UI 验收 ===");
  console.log(`隔离环境: home=${tmpHome} workspace=${tmpWs}`);
  try {
    await caseSensitiveConfirm();
    await caseContamination();
    await caseWorkspaceTrust();
    await caseSubagent();
  } catch (err) {
    check(`流程异常: ${err.message}`, false);
    await killApp();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(outsideProbe, { force: true });
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n=== 验收汇总: ${pass}/${results.length} ===`);
  for (const r of results.filter((r) => !r.ok)) console.log(`  ❌ ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  process.exit(pass === results.length ? 0 : 1);
}

await main();
