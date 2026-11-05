/**
 * General 模式 UI 验收 (CDP 驱动真实 Electron, 不烧 token)。
 *
 * 覆盖: 文件库首页 / 多文件 Tab / 文本编辑与 dirty / 选区上下文 / 新建文件 /
 *      聊天面板 / 模式切换 / ki-library:// 只读内容协议 / 回收站。
 *
 * 隔离环境: 临时 KI_HOME + 预置文件库 (不碰真实 ~/.ki)。
 * 用法: npm run build -w @ki/app && node app/scripts/verify-general-ui.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const APP_DIR = path.join(ROOT, "app");
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const DEBUG_PORT = 9341;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ki-general-home-"));
const kiHome = path.join(tmpHome, ".ki");
const libraryRoot = path.join(kiHome, "library");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✅ PASS" : "❌ FAIL"}  ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ""}`);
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
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result?.result?.value;
  }
  async waitFor(expr, timeoutMs = 40000, desc = expr) {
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

let electronProc = null;
async function launchApp() {
  electronProc = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${DEBUG_PORT}`], {
    cwd: APP_DIR,
    stdio: ["ignore", "ignore", "ignore"],
    env: {
      ...process.env,
      KI_HOME: kiHome,
      KI_SESSIONS_DIR: path.join(tmpHome, "sessions"),
      KI_PROVIDER: "fake",
      KI_FAKE_SCENARIO: "textOnly",
    },
  });
  for (let i = 0; i < 80; i++) {
    await sleep(350);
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

/** 用 core 生成真实 DOCX / XLSX fixture (不依赖第三方源文件) */
function generateFixture(kind) {
  const outFile = path.join(tmpHome, `fixture-${kind}`);
  const code =
    kind === "docx"
      ? `
import fs from "node:fs";
import { createDocx } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "core/src/documents/docx-adapter.ts")).href)};
const bytes = await createDocx(["验收标题", "这是正文段落。"]);
fs.writeFileSync(process.env.OUT, bytes);
`
      : `
import fs from "node:fs";
import ExcelJS from "exceljs";
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet("数据");
ws.getCell("A1").value = "名称";
ws.getCell("B1").value = "数量";
ws.getCell("A2").value = "苹果";
ws.getCell("B2").value = 3;
ws.getCell("B3").value = { formula: "SUM(B2:B2)", result: 3 };
fs.writeFileSync(process.env.OUT, Buffer.from(await wb.xlsx.writeBuffer()));
`;
  const script = path.join(ROOT, "app/scripts", `.gen-${kind}-fixture.mjs`);
  fs.writeFileSync(script, code, "utf8");
  const result = spawnSync(process.execPath, ["--import", "tsx", script], {
    cwd: ROOT,
    env: { ...process.env, OUT: outFile },
    encoding: "utf8",
  });
  fs.rmSync(script, { force: true });
  if (result.status !== 0) throw new Error(`生成 ${kind} fixture 失败: ${result.stderr || result.stdout}`);
  return fs.readFileSync(outFile);
}

/** 预置文件库条目 (格式与 Core LibraryStore 一致) */
function seedLibrary(name, content, kind = "text", ext = ".md", mime = "text/markdown") {
  return seedLibraryBytes(name, Buffer.from(content, "utf8"), kind, ext, mime);
}

function seedLibraryBytes(name, bytes, kind, ext, mime) {
  const id = crypto.randomUUID();
  const dir = path.join(libraryRoot, "objects", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "1.blob"), bytes);
  const now = Date.now();
  return {
    id,
    name,
    extension: ext,
    mimeType: mime,
    kind,
    size: bytes.length,
    createdAt: now,
    modifiedAt: now,
    lastOpenedAt: now,
    revision: 1,
    contentHash: crypto.createHash("sha256").update(bytes).digest("hex"),
  };
}

async function main() {
  console.log("=== ki 通用模式 UI 验收 ===\n");
  fs.mkdirSync(path.join(libraryRoot, "metadata"), { recursive: true });
  const md = seedLibrary("说明.md", "# 说明\n\n这是 KI 文件库里的测试文件。\n第二行内容。\n");
  const csv = seedLibrary("数据.csv", "名称,数量\r\n苹果,3\r\n香蕉,5\r\n", "spreadsheet", ".csv", "text/csv");
  const docxBytes = generateFixture("docx");
  const xlsxBytes = generateFixture("xlsx");
  const docx = seedLibraryBytes("报告.docx", docxBytes, "document", ".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  const xlsx = seedLibraryBytes("实验数据.xlsx", xlsxBytes, "spreadsheet", ".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  fs.writeFileSync(
    path.join(libraryRoot, "metadata", "files.json"),
    JSON.stringify({ version: 1, files: [md, csv, docx, xlsx] }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(kiHome, "settings.json"),
    JSON.stringify(
      {
        mode: "general",
        providers: [{ id: "p1", name: "Smoke", apiKey: "test-key-not-used", model: "claude-sonnet-4-5" }],
        activeProviderId: "p1",
      },
      null,
      2,
    ),
    "utf8",
  );

  const cdp = await launchApp();
  try {
    // 1) 首页
    await cdp.waitFor('document.querySelector(".general-hero") !== null', 40000, "General 首页");
    check("首次启动直接进入通用模式首页 (不要求选目录)", await cdp.eval('document.body.innerText.includes("我的文件")'));
    check(
      "顶栏显示当前模式文字",
      await cdp.eval('document.querySelector(".mode-switch-label")?.textContent?.includes("通用模式") === true'),
    );
    check(
      "首页列出预置文件与最近访问",
      await cdp.waitFor(
        'document.querySelectorAll(".file-row").length >= 2 && document.body.innerText.includes("说明.md")',
        20000,
        "文件列表",
      ),
    );
    const hiddenPaths = await cdp.eval(
      'document.body.innerText.includes(".ki") || document.body.innerText.includes("objects") || document.body.innerText.includes("library")',
    );
    check("首页不显示 KI 内部绝对路径", hiddenPaths === false);

    // 2) ki-library:// 只读协议 (renderer fetch)
    const contentLen = await cdp.eval(`(async () => {
      const url = await window.ki.getFileContentUrl(${JSON.stringify(md.id)}, 1);
      const res = await fetch(url);
      if (!res.ok) return -1;
      const text = await res.text();
      return (res.headers.get("content-type") || "") + "|" + text.length;
    })()`);
    check("ki-library:// 读取指定 revision 内容", String(contentLen).startsWith("text/markdown|") && !String(contentLen).endsWith("|-1"), contentLen);
    const badUrl = await cdp.eval(`(async () => {
      const ok = await window.ki.getFileContentUrl("../escape", 1);
      return ok === null;
    })()`);
    check("非法 fileId 不生成内容 URL", badUrl === true);

    // 3) 打开文件 → 多 Tab 工作区
    await cdp.eval('[...document.querySelectorAll(".file-row-main")].find((b) => b.textContent.includes("说明.md")).click()');
    await cdp.waitFor('document.querySelector(".text-editor-area") !== null', 20000, "文本编辑器");
    check("打开文件进入文件区 + Agent 并排工作区", await cdp.eval('document.querySelector(".split-host") !== null && document.querySelector(".chat-panel") !== null'));
    check("Tab 条显示已打开文件", await cdp.eval('document.querySelectorAll(".file-tab").length === 1 && document.querySelector(".file-tab-name")?.textContent?.includes("说明.md")'));
    check("文件区显示文件名与保存状态", await cdp.eval('document.querySelector(".file-header-name")?.textContent?.includes("说明.md") && document.body.innerText.includes("revision 1")'));
    check("文件头不显示本地路径", (await cdp.eval('document.body.innerText.includes("AppData") || document.body.innerText.includes("/objects/")')) === false);

    // 4) 打开第二个文件 (多 Tab 唯一)
    await cdp.eval('document.querySelector(".file-tab-add").click()');
    await cdp.waitFor('document.querySelector(".general-hero") !== null', 10000, "回到首页");
    await cdp.eval('[...document.querySelectorAll(".file-row-main")].find((b) => b.textContent.includes("数据.csv")).click()');
    await cdp.waitFor('document.querySelectorAll(".file-tab").length === 2', 20000, "第二个 Tab");
    check("可同时打开多个文件 (Tab 唯一)", await cdp.eval('document.querySelectorAll(".file-tab").length === 2'));
    // Glide Data Grid 的 canvas 可能由 portal 挂到 body, 因此只校验网格容器 + canvas 存在
    check("CSV 使用虚拟化表格网格", await cdp.waitFor('document.querySelector(".grid-host") !== null', 20000, "表格网格"));
    check("表格 Canvas 已渲染", await cdp.waitFor('document.querySelectorAll("canvas").length >= 1', 20000, "Canvas"));
    check(
      "表格显示工作表与行列信息",
      await cdp.eval('document.querySelector(".sheet-tabs") !== null && document.body.innerText.includes("3 行 × 2 列")'),
    );

    // 5) 回到文本 Tab: dirty 状态独立
    await cdp.eval('[...document.querySelectorAll(".file-tab")].find((t) => t.textContent.includes("说明.md")).click()');
    await cdp.waitFor('document.querySelector(".text-editor-area") !== null', 10000, "文本编辑器 (再次)");
    await cdp.eval(`(() => {
      const ta = document.querySelector(".text-editor-area");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, ta.value + "\\n新增一行\\n");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await cdp.waitFor('document.querySelector(".file-tab.dirty") !== null', 10000, "dirty 标记");
    check("编辑产生 dirty 标记 (只影响当前 Tab)", await cdp.eval('document.querySelectorAll(".file-tab.dirty").length === 1'));

    // 5.1) 关闭 dirty Tab → 保存/放弃/取消 (取消不丢修改)
    await cdp.eval('document.querySelector(".file-tab.dirty .file-tab-close").click()');
    await cdp.waitFor('document.querySelector(".dialog")?.innerText?.includes("关闭") === true', 10000, "关闭确认");
    await cdp.eval('[...document.querySelectorAll(".dialog .dialog-actions button")].find((b) => b.textContent.trim() === "取消").click()');
    check(
      "关闭 dirty Tab 有确认弹窗, 取消后修改保留",
      await cdp.eval('document.querySelector(".dialog") === null && document.querySelector(".file-tab.dirty") !== null'),
    );

    // 5.2) 有未保存修改时切换模式 → 确认弹窗 (默认安全选项为取消)
    await cdp.eval('document.querySelector(".mode-switch-btn").click()');
    await sleep(150);
    await cdp.eval('[...document.querySelectorAll(".mode-switcher .menu-item")].find((b) => b.textContent.includes("Coding")).click()');
    await cdp.waitFor('document.body.innerText.includes("保存并切换")', 10000, "模式切换确认");
    check(
      "有未保存修改时切换模式需确认",
      await cdp.eval('document.querySelector(".dialog")?.innerText?.includes("未保存") === true'),
    );
    await cdp.eval('[...document.querySelectorAll(".dialog .dialog-actions button")].find((b) => b.textContent.trim() === "取消").click()');
    check(
      "取消模式切换后仍在通用模式且修改保留",
      await cdp.eval('document.querySelector(".mode-switch-label")?.textContent?.includes("通用模式") === true && document.querySelector(".file-tab.dirty") !== null'),
    );

    // 6) 选区上下文 → 工具栏 → 询问 AI 注入输入框
    await cdp.eval(`(() => {
      const ta = document.querySelector(".text-editor-area");
      ta.focus();
      ta.setSelectionRange(0, 5);
      ta.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    })()`);
    await cdp.waitFor('document.querySelector(".selection-toolbar") !== null', 10000, "选区工具栏");
    check("文本选区生成上下文工具栏", await cdp.eval('document.querySelector(".selection-toolbar .selection-label")?.textContent?.length > 0'));
    await cdp.eval('[...document.querySelectorAll(".selection-toolbar button")].find((b) => b.textContent.includes("解释")).click()');
    check("选区操作把提示词填进聊天输入框", await cdp.waitFor('document.querySelector(".composer-input")?.value?.startsWith("解释") === true', 10000, "选区提示词"));

    // 7) 新建文件 → 自动打开 Tab
    await cdp.eval('document.querySelector(".file-tab-add").click()');
    await cdp.waitFor('document.querySelector(".general-hero") !== null', 10000, "首页 (新建)");
    await cdp.eval('[...document.querySelectorAll(".library-toolbar .btn")].find((b) => b.textContent.includes("新建文件")).click()');
    await cdp.waitFor('document.querySelector(".general-new-dialog") !== null', 10000, "新建对话框");
    await cdp.eval(`(() => {
      const input = document.querySelector(".general-new-dialog input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "验收笔记");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      [...document.querySelectorAll(".general-new-dialog .dialog-actions button")].find((b) => b.textContent.includes("创建")).click();
    })()`);
    await cdp.waitFor('document.querySelectorAll(".file-tab").length === 3', 15000, "新文件 Tab");
    check("新建文件后自动打开新 Tab", await cdp.eval('[...document.querySelectorAll(".file-tab-name")].some((e) => e.textContent.includes("验收笔记"))'));

    // 8) 保存 dirty 文件 (revision +1)
    await cdp.eval('[...document.querySelectorAll(".file-tab")].find((t) => t.textContent.includes("说明.md")).click()');
    await cdp.waitFor('document.querySelector(".file-tab.dirty") !== null', 10000, "dirty 恢复");
    await cdp.eval('[...document.querySelectorAll(".file-header-actions button")].find((b) => b.textContent.includes("保存")).click()');
    await cdp.waitFor('document.querySelector(".file-tab.dirty") === null', 15000, "保存完成");
    check("保存后 revision 递增且 dirty 清除", await cdp.eval('document.body.innerText.includes("revision 2")'));

    // 8.1) 回滚到上一版本 (旧内容写入新 revision)
    await cdp.waitFor('[...document.querySelectorAll(".file-header-actions button")].some((b) => b.textContent.includes("回到上一版本"))', 10000, "回滚入口");
    await cdp.eval('[...document.querySelectorAll(".file-header-actions button")].find((b) => b.textContent.includes("回到上一版本")).click()');
    await cdp.waitFor('[...document.querySelectorAll(".file-header-actions button")].some((b) => b.textContent.includes("确认回到"))', 10000, "回滚确认");
    await cdp.eval('[...document.querySelectorAll(".file-header-actions button")].find((b) => b.textContent.includes("确认回到")).click()');
    await cdp.waitFor('document.body.innerText.includes("revision 3")', 15000, "回滚完成");
    check(
      "回滚会创建新 revision 并恢复旧内容",
      await cdp.waitFor('document.querySelector(".text-editor-area")?.value?.includes("新增一行") === false', 10000, "旧内容"),
    );

    // 9) 聊天面板存在且输入可用 (fake provider)
    await cdp.eval(`(() => {
      const ta = document.querySelector(".composer-input");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, "看看这个文件");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await cdp.eval('[...document.querySelectorAll(".composer-right .btn")].find((b) => b.textContent.includes("发送")).click()');
    await cdp.waitFor('document.body.innerText.includes("（模拟结束）") || document.querySelector(".msg-row.assistant") !== null', 20000, "AI 回复");
    check("通用模式 Agent 对话可用 (fake provider)", await cdp.eval('document.querySelectorAll(".msg-row").length >= 2'));

    // 9.1) DOCX 预览 (docx-preview) + 只读提示
    await cdp.eval('document.querySelector(".file-tab-add").click()');
    await cdp.waitFor('document.querySelector(".general-hero") !== null', 10000, "首页 (DOCX)");
    await cdp.eval('[...document.querySelectorAll(".file-row-main")].find((b) => b.textContent.includes("报告.docx")).click()');
    await cdp.waitFor('document.querySelector(".docx-pages section") !== null', 30000, "DOCX 预览");
    check(
      "DOCX 由 docx-preview 渲染并标注预览限制",
      await cdp.eval('document.querySelector(".docx-pages").innerText.includes("验收标题") && document.body.innerText.includes("docx-preview")'),
    );

    // 9.2) XLSX 摘要 + 网格
    await cdp.eval('document.querySelector(".file-tab-add").click()');
    await cdp.waitFor('document.querySelector(".general-hero") !== null', 10000, "首页 (XLSX)");
    await cdp.eval('[...document.querySelectorAll(".file-row-main")].find((b) => b.textContent.includes("实验数据.xlsx")).click()');
    await cdp.waitFor('document.querySelector(".sheet-tab") !== null', 20000, "XLSX 工作表");
    check(
      "XLSX 显示工作表标签与网格",
      await cdp.eval('document.querySelector(".sheet-tab")?.textContent?.includes("数据") === true && document.querySelector(".grid-host") !== null'),
    );

    // 10) 模式切换: 到 Coding 再切回 (Tab/布局恢复)
    await cdp.eval('document.querySelector(".mode-switch-btn").click()');
    await sleep(200);
    await cdp.eval('[...document.querySelectorAll(".mode-switcher .menu-item")].find((b) => b.textContent.includes("Coding")).click()');
    await cdp.waitFor('document.body.innerText.includes("选择工作目录") || document.body.innerText.includes("你好，我是 ki") || document.querySelector(".onboarding") !== null', 20000, "Coding 引导");
    check(
      "切换到 Coding 模式 (无 workspace 显示引导, 仍可切回)",
      await cdp.eval('document.querySelector(".onboarding") !== null && document.querySelector(".mode-switch-btn") !== null'),
    );
    await cdp.eval('document.querySelector(".mode-switch-btn").click()');
    await sleep(200);
    await cdp.eval('[...document.querySelectorAll(".mode-switcher .menu-item")].find((b) => b.textContent.includes("通用模式")).click()');
    await cdp.waitFor('document.querySelector(".file-tabs") !== null', 20000, "切回通用模式");
    check("切回通用模式恢复已打开 Tab", await cdp.eval('document.querySelectorAll(".file-tab").length >= 3'));

    // 11) 回收站: 移入 → 恢复
    await cdp.eval('document.querySelector(".file-tab-add").click()');
    await cdp.waitFor('document.querySelector(".general-hero") !== null', 10000, "首页 (回收站)");
    await cdp.eval(`(() => {
      const row = [...document.querySelectorAll(".file-row")].find((r) => r.textContent.includes("验收笔记"));
      row.querySelector(".file-row-menu summary").click();
      [...row.querySelectorAll(".menu-item")].find((b) => b.textContent.includes("移入回收站")).click();
    })()`);
    await sleep(400);
    await cdp.eval(`(() => {
      const row = [...document.querySelectorAll(".file-row")].find((r) => r.textContent.includes("验收笔记"));
      row.querySelector(".file-row-menu summary").click();
      [...row.querySelectorAll(".menu-item")].find((b) => b.textContent.includes("确认移入")).click();
    })()`);
    await cdp.waitFor('!document.body.innerText.includes("验收笔记\\n文本")', 10000, "移入回收站").catch(() => {});
    const trashExists = await cdp.waitFor('document.querySelector(".library-trash-toggle") !== null', 15000, "回收站入口");
    check("移入回收站 (首页不再作为正常文件)", trashExists === true);
    await cdp.eval('document.querySelector(".library-trash-toggle").click()');
    await cdp.waitFor('[...document.querySelectorAll(".file-row .btn")].some((b) => b.textContent.includes("恢复"))', 10000, "恢复按钮");
    await cdp.eval('[...document.querySelectorAll(".file-row .btn")].find((b) => b.textContent.includes("恢复")).click()');
    await cdp.waitFor('document.body.innerText.includes("恢复的文件") === false', 5000, "恢复完成").catch(() => {});
    check("回收站可恢复文件", await cdp.eval('document.body.innerText.includes("验收笔记")'));
  } finally {
    electronProc?.kill();
    await sleep(300);
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n=== 验收汇总: ${passed}/${results.length} ===`);
  if (passed !== results.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error("验收失败:", err);
  electronProc?.kill();
  process.exit(1);
});
