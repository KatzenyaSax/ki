// codemode 设置开关 UI 验收: 开关点击 → settings 落盘 → UI 回显 (CDP 驱动真实 Electron, 隔离环境)
// 用法: npm run verify:codemode-ui -w @ki/app
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ki-cm-ui-home-"));
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "ki-cm-ui-ws-"));
const DEBUG = 9339;

fs.mkdirSync(path.join(tmpHome, ".ki"), { recursive: true });
fs.writeFileSync(
  path.join(tmpHome, ".ki", "settings.json"),
  JSON.stringify({ mode: "coding", workspace: tmpWs, providers: [{ id: "p1", name: "Smoke", apiKey: "k", model: "claude-sonnet-4-5" }], activeProviderId: "p1", workspaceTrust: { [tmpWs]: true } }, null, 2),
);

const proc = spawn(path.join(ROOT, "node_modules", "electron", "dist", "electron.exe"), [path.join(ROOT, "app"), `--remote-debugging-port=${DEBUG}`], {
  cwd: path.join(ROOT, "app"),
  stdio: ["ignore", "ignore", "pipe"],
  env: { ...process.env, KI_HOME: path.join(tmpHome, ".ki"), KI_SESSIONS_DIR: path.join(tmpHome, "sessions") },
});
let stderr = "";
proc.stderr.on("data", (c) => (stderr += c.toString()));

let ws;
for (let i = 0; i < 60; i++) {
  await sleep(400);
  try {
    const targets = await (await fetch(`http://127.0.0.1:${DEBUG}/json/list`)).json();
    const page = targets.find((t) => t.type === "page");
    if (page) {
      ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((res, rej) => {
        ws.onopen = res;
        ws.onerror = rej;
      });
      break;
    }
  } catch {}
}
if (!ws) {
  console.log("❌ 无法连接 CDP");
  proc.kill();
  process.exit(1);
}
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
};
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
await send("Runtime.enable");
await sleep(6000);

// 打开设置页
await ev(`(() => { const btns = [...document.querySelectorAll('button, .icon-btn, .sidebar-btn')]; const s = btns.find(b => (b.textContent || '').includes('设置')); if (s) s.click(); return !!s; })()`);
await sleep(1500);

const found = await ev(`(() => {
  const labels = [...document.querySelectorAll('label, .setting-row, .toggle-row')];
  const row = labels.find(l => (l.textContent || '').includes('代码模式'));
  if (!row) return '未找到开关';
  const cb = row.querySelector('input[type=checkbox]');
  if (!cb) return '行内无 checkbox';
  const before = cb.checked;
  cb.click();
  return JSON.stringify({ before, after: cb.checked });
})()`);
console.log("开关状态:", found);

await sleep(2500);
const afterUi = await ev(`(() => {
  const row = [...document.querySelectorAll('label, .setting-row, .toggle-row')].find(l => (l.textContent || '').includes('代码模式'));
  const cb = row?.querySelector('input[type=checkbox]');
  return cb ? cb.checked : '?';
})()`);
console.log("重渲染后 UI 回显:", afterUi);
const settings = JSON.parse(fs.readFileSync(path.join(tmpHome, ".ki", "settings.json"), "utf8").replace(/^\uFEFF/, ""));
console.log("settings.codemode =", settings.codemode);
console.log("内核重启带参:", stderr.includes("--codemode") ? "是 (stderr 可见)" : (stderr.includes("codemode") ? "间接" : "未观察到"));

const ok1 = afterUi === true;
const ok2 = settings.codemode === true;
console.log(`\n${ok1 ? "✅" : "❌"} 重渲染后开关状态回显 checked`);
console.log(`${ok2 ? "✅" : "❌"} settings.json 已持久化 codemode=true`);

proc.kill();
await sleep(500);
process.exit(ok1 && ok2 ? 0 : 1);
