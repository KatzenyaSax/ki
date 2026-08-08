/**
 * v1 手动验收脚本 — 通过 CDP 驱动真实 ki 界面, 模拟用户操作流。
 * 用法: node app/scripts/verify-ui.mjs
 * 覆盖: 启动恢复 / 对话流式 / 确认弹窗 / 思考过程 / 侧边栏树 / 新会话 / 删除会话 / 重启持久化
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const APP_DIR = path.join(ROOT, "app");
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const DEBUG_PORT = 9333;
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  async waitFor(expr, timeoutMs = 60000, desc = expr) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const v = await this.eval(expr);
        if (v) return v;
      } catch {}
      await sleep(300);
    }
    throw new Error(`等待超时: ${desc}`);
  }
}

let electronProc = null;
async function launchApp() {
  if (electronProc) {
    electronProc.kill();
    await sleep(2000);
  }
  electronProc = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${DEBUG_PORT}`], {
    cwd: APP_DIR,
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page");
      if (page) return new CDP(new WebSocket(page.webSocketDebuggerUrl));
    } catch {}
  }
  throw new Error("应用启动失败: 调试端口未就绪");
}

function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// 输入文本到 composer (React 受控组件需走原生 setter)
async function typePrompt(cdp, text) {
  await cdp.eval(`(() => {
    const el = document.querySelector('.composer-input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(300);
}

async function clickSend(cdp) {
  await cdp.eval(`document.querySelector('.composer-bar .btn.primary')?.click()`);
  await sleep(500);
}

const lastBubble = `[...document.querySelectorAll('.msg-bubble.assistant')].at(-1)?.textContent ?? ''`;

// ---------- 验收流程 ----------

async function ensureContentSession(cdp) {
  await sleep(4000); // 等 hello + resume
  const hasMsgs = await cdp.eval(`document.querySelectorAll('.msg-bubble').length > 0`);
  if (!hasMsgs) {
    const clicked = await cdp.eval(`(() => {
      const el = [...document.querySelectorAll('.ws-sessions .session-item')]
        .find(el => (el.querySelector('.session-item-title')?.textContent ?? '').includes('ki是什么'));
      if (el) { el.click(); return true; }
      return false;
    })()`);
    if (!clicked) throw new Error("找不到有内容的会话");
    await sleep(2500);
  }
}

async function verifyStartup(cdp) {
  await ensureContentSession(cdp);
  check("重启后会话消息恢复", await cdp.waitFor(`document.querySelectorAll('.msg-bubble').length > 0`, 20000, "消息恢复"));
  const usage = await cdp.eval(`document.querySelector('.usage-text')?.textContent ?? ''`);
  check("用量持久化 (footer 非零)", !!usage && !usage.startsWith("↑0 "), usage.trim());
  const wsCount = await cdp.eval(`document.querySelectorAll('.ws-item').length`);
  check("工作空间树显示", wsCount >= 1, `工作空间数=${wsCount}`);
  const sCount = await cdp.eval(`document.querySelectorAll('.ws-sessions .session-item').length`);
  check("会话列表显示", sCount >= 1, `会话数=${sCount}`);
  // 加速: 思考级别调为关闭 (deepseek 高思考每轮 30-60s)
  await cdp.eval(`[...document.querySelectorAll('.thinking-btn')].find(b => b.textContent === '关闭')?.click()`);
  await sleep(500);
}

async function verifyConversation(cdp) {
  const countBefore = await cdp.eval(`document.querySelectorAll('.msg-bubble.assistant').length`);
  await typePrompt(cdp, "请只用一句话回答：你现在工作目录是什么？");
  // DIAG
  const val = await cdp.eval(`document.querySelector('.composer-input')?.value ?? ''`);
  const btn = await cdp.eval(`(() => { const b = document.querySelector('.composer-bar .btn.primary'); return b ? (b.disabled ? 'disabled' : 'enabled') : 'missing'; })()`);
  console.log(`[DIAG] input=${JSON.stringify(val.slice(0, 20))} sendBtn=${btn}`);
  await clickSend(cdp);
  console.log(`[DIAG] afterClick stopBtn=${await cdp.eval(`!!document.querySelector('.composer-bar .btn.danger')`)}`);
  await cdp.waitFor(`!document.querySelector('.composer-bar .btn.danger')`, 120000, "对话完成");
  await cdp.waitFor(`document.querySelectorAll('.msg-bubble.assistant').length > ${countBefore}`, 15000, "新回复出现");
  const reply = await cdp.eval(lastBubble);
  check("对话流式输出", reply.length > 10, `回复: ${reply.slice(0, 40)}…`);
}

async function verifyConfirmDialog(cdp) {
  await typePrompt(cdp, "请在工作目录创建一个文件 verify-test.txt，内容为 hello-ki");
  await clickSend(cdp);
  await cdp.waitFor(`!!document.querySelector('.dialog')`, 120000, "确认弹窗出现");
  check("写工具触发确认弹窗", true);
  await cdp.eval(`[...document.querySelectorAll('.dialog-actions .btn')].find(b => b.textContent.includes('允许'))?.click()`);
  await cdp.waitFor(`!document.querySelector('.dialog')`, 10000, "弹窗关闭");
  const exists = fs.existsSync(path.join(ROOT, "verify-test.txt"));
  check("允许后文件创建", exists, exists ? path.join(ROOT, "verify-test.txt") : "文件不存在");
  if (exists) fs.rmSync(path.join(ROOT, "verify-test.txt"));
  await cdp.waitFor(`!document.querySelector('.composer-bar .btn.danger')`, 120000, "本轮完成");
}

async function verifyThinking(cdp) {
  await cdp.eval(`[...document.querySelectorAll('.thinking-btn')].find(b => b.textContent === '高')?.click()`);
  await sleep(500);
  await typePrompt(cdp, "请用一句话说明 1+1 为什么等于 2");
  await clickSend(cdp);
  await cdp.waitFor(`!!document.querySelector('.thinking-block')`, 150000, "思考折叠块出现");
  check("思考过程展示 (折叠块)", true);
  await cdp.waitFor(`!document.querySelector('.composer-bar .btn.danger')`, 150000, "本轮完成");
  // 思考级别调回关闭 (后续流程提速)
  await cdp.eval(`[...document.querySelectorAll('.thinking-btn')].find(b => b.textContent === '关闭')?.click()`);
}

async function verifySessionOps(cdp) {
  const before = await cdp.eval(`document.querySelectorAll('.ws-sessions .session-item').length`);
  await cdp.eval(`document.querySelector('.ws-item.active .ws-add')?.click()`);
  await cdp.waitFor(`document.querySelectorAll('.ws-sessions .session-item').length === ${before + 1}`, 15000, "新会话出现");
  check("新会话创建并显示侧边栏", true);
  await typePrompt(cdp, "只回答两个字：你好");
  await clickSend(cdp);
  await cdp.waitFor(`!document.querySelector('.composer-bar .btn.danger')`, 120000, "新会话对话完成");

  // 删除当前会话
  await cdp.eval(`window.confirm = () => true`);
  const curTitle = await cdp.eval(`document.querySelector('.session-item.active .session-item-title')?.textContent ?? ''`);
  await cdp.eval(`document.querySelector('.session-item.active .session-delete')?.click()`);
  await cdp.waitFor(`document.querySelector('.session-item.active .session-item-title')?.textContent === '新会话'`, 15000, "删除后自动切到新会话");
  check("删除当前会话自动切换", true, `删除标题: ${curTitle}`);

  // 回到有内容的会话 + 清理残留空会话 (.latest 随之清除)
  await cdp.eval(`(() => {
    const el = [...document.querySelectorAll('.ws-sessions .session-item')]
      .find(el => (el.querySelector('.session-item-title')?.textContent ?? '').includes('ki是什么'));
    if (el) el.click();
  })()`);
  await sleep(2000);
  await cdp.eval(`(() => {
    const el = [...document.querySelectorAll('.ws-sessions .session-item')]
      .find(el => el.querySelector('.session-item-title')?.textContent === '新会话' && !el.classList.contains('active'));
    if (el) el.querySelector('.session-delete')?.click();
  })()`);
  await sleep(2000);
}

// ---------- 主流程 ----------
console.log("=== ki v1 手动验收 ===\n");
let cdp = await launchApp();
try {
  await verifyStartup(cdp);
  await verifyConversation(cdp);
  await verifyConfirmDialog(cdp);
  await verifyThinking(cdp);
  await verifySessionOps(cdp);
  check("CDP 全程无异常", true);
} catch (err) {
  check(`流程异常: ${err.message}`, false);
}

console.log("\n--- 重启持久化验证 ---");
electronProc?.kill();
await sleep(2000);
cdp = await launchApp();
try {
  await verifyStartup(cdp);
} catch (err) {
  check(`重启后恢复: ${err.message}`, false);
}
electronProc?.kill();

console.log("\n=== 验收汇总 ===");
const pass = results.filter((r) => r.ok).length;
console.log(`PASS ${pass}/${results.length}`);
for (const r of results.filter((r) => !r.ok)) console.log(`  ❌ ${r.name}`);
fs.writeFileSync(path.join(ROOT, "app", "verify-report.txt"), results.map((r) => `${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? " — " + r.detail : ""}`).join("\n") + `\n${pass}/${results.length}\n`);
