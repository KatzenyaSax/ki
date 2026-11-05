import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { GeneralRuntime } from "./runtime.js";
import { createGeneralTools } from "../tools/general/index.js";
import { handleGeneralRequest } from "../rpc/general-handlers.js";
import { Session } from "../session/session.js";
import { SessionManager, listAllWorkspaces } from "../session/session.js";
import { assessToolCall } from "../security/policy.js";
import { AgentLoop } from "../agent/loop.js";
import { FakeProvider } from "../provider/fake.js";
import { PermissionGate } from "../perm/gate.js";
import type { ToolContext } from "../tools/tool.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

function setup() {
  const dir = makeTempDir();
  const runtime = new GeneralRuntime({ libraryRoot: path.join(dir, "library"), log: () => {} });
  return { dir, runtime };
}

function ctxWith(runtime: GeneralRuntime, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: runtime.library.root,
    signal: new AbortController().signal,
    toolCallId: "call-1",
    generalContext: runtime.buildPromptContext(undefined).context,
    ...overrides,
  };
}

test("SessionManager.forGeneral: 与 Coding workspace 会话目录隔离 (不伪造 workspace)", () => {
  const dir = makeTempDir();
  const prev = process.env.KI_SESSIONS_DIR;
  try {
    process.env.KI_SESSIONS_DIR = path.join(dir, "sessions");
    const general = SessionManager.forGeneral();
    const coding = SessionManager.forWorkspace(path.join(dir, "ws"));
    const generalSession = general.create();
    const codingSession = coding.create();
    assert.ok(generalSession.sessionFile.includes(`${path.sep}general${path.sep}`));
    assert.ok(!codingSession.sessionFile.includes(`${path.sep}general${path.sep}`));
    assert.equal(general.list().length, 1);
    assert.equal(coding.list().length, 1);
    // general 目录无 .workspace 标记 → 不会被当成 Coding 工作空间
    assert.equal(listAllWorkspaces().length, 1);
  } finally {
    if (prev === undefined) delete process.env.KI_SESSIONS_DIR;
    else process.env.KI_SESSIONS_DIR = prev;
    cleanupTempDir(dir);
  }
});

test("GeneralRuntime: 打开文件/激活/布局 + 状态校验 (夹取比例、去重)", async () => {
  const { dir, runtime } = setup();
  try {
    const doc = await runtime.documents.createDocument("报告", ["第一段"]);
    const sheet = await runtime.spreadsheets.createSpreadsheet("数据");
    const state = runtime.setOpenFiles([doc.id, doc.id, sheet.id, "not-a-file"]);
    assert.deepEqual(state.state.openedFileIds, [doc.id, sheet.id]);
    assert.deepEqual(state.missing, ["not-a-file"]);
    assert.equal(state.state.activeFileId, doc.id);

    runtime.setActiveFile(sheet.id, { sheetId: "1", sheetName: "Sheet1" });
    assert.equal(runtime.getDefaults().activeFileId, sheet.id);
    assert.equal(runtime.getDefaults().sheetName, "Sheet1");

    const layout = runtime.setLayout({ splitRatio: 0.99, chatCollapsed: true });
    assert.equal(layout.splitRatio, 0.85);
    assert.equal(layout.chatCollapsed, true);
    // activeFileId 必须属于 openedFiles
    assert.throws(() => runtime.setActiveFile("00000000-0000-4000-8000-000000000000"));
  } finally {
    cleanupTempDir(dir);
  }
});

test("GeneralRuntime: 会话状态持久化 / 恢复 / 已删除文件剔除", async () => {
  const { dir, runtime } = setup();
  try {
    const session = Session.create(path.join(dir, "s.jsonl"));
    runtime.attach(session);
    const a = runtime.library.createFile({ name: "a.txt", bytes: Buffer.from("a") });
    const b = runtime.library.createFile({ name: "b.txt", bytes: Buffer.from("b") });
    runtime.setOpenFiles([a.id, b.id]);
    runtime.setActiveFile(b.id);
    runtime.setLayout({ splitRatio: 0.55, chatCollapsed: true });
    runtime.library.deleteFile(a.id);

    // 重新打开会话 (模拟重启)
    const reopened = Session.open(session.sessionFile);
    const restored = runtime.attach(reopened);
    assert.deepEqual(restored.missingFileIds, [a.id]);
    assert.equal(restored.state?.openedFileIds.length, 1);
    assert.equal(restored.state?.activeFileId, b.id);
    assert.equal(restored.state?.splitRatio, 0.55);
    assert.equal(restored.state?.chatCollapsed, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test("GeneralRuntime: prompt 上下文冻结 + 过期选区被丢弃", async () => {
  const { dir, runtime } = setup();
  try {
    const doc = await runtime.documents.createDocument("文档", ["段落一", "段落二"]);
    runtime.setOpenFiles([doc.id]);
    runtime.setActiveFile(doc.id);
    const built = runtime.buildPromptContext({
      activeFileId: doc.id,
      openedFileIds: [doc.id],
      selectionContext: {
        type: "document_text",
        fileId: doc.id,
        revision: doc.revision,
        blockId: "p:0",
        selectedText: "段落一",
      },
    });
    assert.equal(built.context.activeFileId, doc.id);
    assert.equal(built.context.selectionContext?.type, "document_text");
    assert.equal(built.notes.length, 0);
    assert.equal(built.context.openedFiles?.[0]?.revision, 1);

    // 修改后 revision 变化 → 旧选区被丢弃并提示
    runtime.documents.applyOperations(doc.id, 1, [{ op: "replace_paragraph_text", blockId: "p:0", text: "新段落一" }]);
    const stale = runtime.buildPromptContext({
      activeFileId: doc.id,
      openedFileIds: [doc.id],
      selectionContext: {
        type: "document_text",
        fileId: doc.id,
        revision: 1,
        selectedText: "段落一",
      },
    });
    assert.equal(stale.context.selectionContext, undefined);
    assert.equal(stale.notes.length > 0, true);
    assert.equal(stale.context.activeFileRevision, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

test("General 工具集: 无 bash/run_code/路径工具; 读工具只读, 写工具需确认", async () => {
  const { dir, runtime } = setup();
  try {
    const tools = createGeneralTools(runtime);
    const names = tools.map((t) => t.name);
    for (const banned of ["bash", "run_code", "read", "write", "edit", "grep", "find", "ls"]) {
      assert.ok(!names.includes(banned), `工具集不应包含 ${banned}`);
    }
    for (const required of ["library_list", "library_search", "file_read", "file_create", "document_read", "document_edit", "spreadsheet_read", "spreadsheet_edit"]) {
      assert.ok(names.includes(required), `缺少工具 ${required}`);
    }
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.equal(byName.get("file_read")!.isReadOnly, true);
    assert.equal(byName.get("document_edit")!.isReadOnly, false);
    assert.equal(byName.get("spreadsheet_edit")!.isReadOnly, false);
    assert.equal(byName.get("file_create")!.isReadOnly, false);
  } finally {
    cleanupTempDir(dir);
  }
});

test("General 工具: 缺省 fileId 取本轮冻结上下文 + revision 必填", async () => {
  const { dir, runtime } = setup();
  try {
    const doc = await runtime.documents.createDocument("文档", ["原文"]);
    const text = runtime.library.createFile({ name: "笔记.md", bytes: Buffer.from("# 标题\n正文\n", "utf8") });
    runtime.setOpenFiles([doc.id, text.id]);
    runtime.setActiveFile(doc.id);

    const tools = new Map(createGeneralTools(runtime).map((t) => [t.name, t]));
    // 冻结上下文指向 text 时, document_edit 缺省 fileId 不应误改 active(DOCX)
    const frozenForText = runtime.buildPromptContext({
      activeFileId: text.id,
      openedFileIds: [doc.id, text.id],
    }).context;
    const read = await tools.get("file_read")!.execute({}, ctxWith(runtime, { generalContext: frozenForText }));
    assert.equal(read.isError, undefined);
    assert.match(read.content, /标题/);

    // text 文件的 document_edit 应报不是 DOCX
    const wrong = await tools.get("document_edit")!.execute(
      { expectedRevision: 1, operations: [{ op: "append_paragraph", text: "x" }] },
      ctxWith(runtime, { generalContext: frozenForText }),
    );
    assert.equal(wrong.isError, true);

    // 缺 expectedRevision → 明确拒绝
    const missingRev = await tools.get("document_edit")!.execute(
      { operations: [{ op: "append_paragraph", text: "x" }] },
      ctxWith(runtime),
    );
    assert.equal(missingRev.isError, true);
    assert.match(missingRev.content, /expectedRevision/);

    const edited = await tools.get("document_edit")!.execute(
      { expectedRevision: 1, operations: [{ op: "append_paragraph", text: "追加段落" }] },
      ctxWith(runtime),
    );
    assert.equal(edited.isError, undefined);
    assert.ok(edited.changes && edited.changes.length > 0);
    assert.equal(edited.changes[0]!.fileId, doc.id);
    assert.equal(edited.changes[0]!.revision, 2);
    assert.equal(runtime.library.getFile(doc.id).revision, 2);

    const snapshot = await tools.get("document_read")!.execute({ keyword: "追加" }, ctxWith(runtime));
    assert.match(snapshot.content, /追加段落/);
  } finally {
    cleanupTempDir(dir);
  }
});

test("General 工具: 表格读写 + revision 冲突作为错误返回", async () => {
  const { dir, runtime } = setup();
  try {
    const sheet = await runtime.spreadsheets.createSpreadsheet("表");
    runtime.setOpenFiles([sheet.id]);
    runtime.setActiveFile(sheet.id, { sheetId: "1", sheetName: "Sheet1" });
    const tools = new Map(createGeneralTools(runtime).map((t) => [t.name, t]));

    const edit = await tools.get("spreadsheet_edit")!.execute(
      {
        expectedRevision: 1,
        operations: [{ op: "set_range_values", start: "A1", values: [["名称", "数量"], ["苹果", 3]] }],
      },
      ctxWith(runtime),
    );
    assert.equal(edit.isError, undefined);
    assert.ok(edit.changes?.[0]?.fileId === sheet.id);
    assert.equal(edit.changes?.[0]?.revision, 2);

    const read = await tools.get("spreadsheet_read")!.execute({ range: "A1:B2" }, ctxWith(runtime));
    assert.match(read.content, /苹果/);

    const conflict = await tools.get("spreadsheet_edit")!.execute(
      { expectedRevision: 1, operations: [{ op: "set_cell_value", cell: "A1", value: "x" }] },
      ctxWith(runtime),
    );
    assert.equal(conflict.isError, true);
    assert.match(conflict.content, /REVISION_CONFLICT/);
  } finally {
    cleanupTempDir(dir);
  }
});

test("安全策略: General 读工具自动放行, 写工具走确认; 未知同前缀工具敏感", () => {
  const base = { workspace: "/tmp/lib", untrustedWorkspace: false };
  const read = assessToolCall({ ...base, toolName: "file_read", isReadOnly: true, params: {}, contaminated: false });
  assert.equal(read.access, "read");

  const write = assessToolCall({ ...base, toolName: "document_edit", isReadOnly: false, params: {}, contaminated: false });
  assert.equal(write.access, "write");

  const dirty = assessToolCall({ ...base, toolName: "spreadsheet_edit", isReadOnly: false, params: {}, contaminated: true });
  assert.equal(dirty.access, "sensitive");
  assert.ok(dirty.reasons.includes("contaminated"));

  const unknown = assessToolCall({ ...base, toolName: "library_evil", isReadOnly: true, params: {}, contaminated: false });
  assert.equal(unknown.access, "sensitive");
});

test("RPC General: list/create/read/save/document/spreadsheet 全链路", async () => {
  const { dir, runtime } = setup();
  try {
    const created = (await handleGeneralRequest({ type: "create_file", name: "笔记", kind: "text" }, runtime)) as {
      file: { id: string; name: string; revision: number };
    };
    assert.equal(created.file.name, "笔记.txt");

    const listed = (await handleGeneralRequest({ type: "list_files" }, runtime)) as { files: { id: string }[] };
    assert.equal(listed.files.length, 1);

    const content = (await handleGeneralRequest(
      { type: "get_file_content", fileId: created.file.id },
      runtime,
    )) as { kind: string; text: string; revision: number };
    assert.equal(content.kind, "text");
    assert.equal(content.text, "");

    const saved = (await handleGeneralRequest(
      { type: "save_file_content", fileId: created.file.id, content: "hello", expectedRevision: 1 },
      runtime,
    )) as { file: { revision: number } };
    assert.equal(saved.file.revision, 2);

    await assert.rejects(
      () =>
        handleGeneralRequest(
          { type: "save_file_content", fileId: created.file.id, content: "stale", expectedRevision: 1 },
          runtime,
        ),
      /已被修改|revision/i,
    );

    const doc = (await handleGeneralRequest({ type: "create_file", name: "文档.docx" }, runtime)) as { file: { id: string } };
    const snapshot = (await handleGeneralRequest({ type: "document_read", fileId: doc.file.id }, runtime)) as {
      snapshot: { blocks: unknown[] };
    };
    assert.ok(Array.isArray(snapshot.snapshot.blocks));

    const sheet = (await handleGeneralRequest({ type: "create_file", name: "表.xlsx" }, runtime)) as { file: { id: string } };
    const summary = (await handleGeneralRequest({ type: "spreadsheet_summary", fileId: sheet.file.id }, runtime)) as {
      summary: { sheets: { sheetId: string }[] };
    };
    const sheetId = summary.summary.sheets[0]!.sheetId;
    const range = (await handleGeneralRequest(
      { type: "spreadsheet_range", fileId: sheet.file.id, sheetId, range: "A1:B2" },
      runtime,
    )) as { range: { cells: unknown[][] } };
    assert.equal(range.range.cells.length, 2);
    const edited = (await handleGeneralRequest(
      {
        type: "spreadsheet_edit",
        fileId: sheet.file.id,
        expectedRevision: 1,
        sheetId,
        operations: [{ op: "set_cell_value", cell: "A1", value: 42 }],
      },
      runtime,
    )) as { applied: string[] };
    assert.equal(edited.applied.length, 1);

    // 打开文件/激活文件/布局同步
    const opened = (await handleGeneralRequest({ type: "set_open_files", fileIds: [created.file.id, doc.file.id] }, runtime)) as {
      state: { openedFileIds: string[]; activeFileId: string | null };
    };
    assert.deepEqual(opened.state.openedFileIds, [created.file.id, doc.file.id]);
    const active = (await handleGeneralRequest({ type: "set_active_file", fileId: doc.file.id }, runtime)) as {
      state: { activeFileId: string | null };
    };
    assert.equal(active.state.activeFileId, doc.file.id);
    const layout = (await handleGeneralRequest(
      { type: "set_workspace_layout", splitRatio: 0.4, chatCollapsed: true },
      runtime,
    )) as { state: { splitRatio: number; chatCollapsed: boolean } };
    assert.equal(layout.state.splitRatio, 0.4);
    assert.equal(layout.state.chatCollapsed, true);

    // 非法 fileId 不越界
    await assert.rejects(
      () => handleGeneralRequest({ type: "get_file", fileId: "../../etc/passwd" }, runtime),
      /fileId|无效/i,
    );

    // 回滚: 旧内容写入新 revision, 历史仍可读
    const reverted = (await handleGeneralRequest(
      { type: "revert_file", fileId: created.file.id, toRevision: 1 },
      runtime,
    )) as { file: { revision: number } };
    assert.equal(reverted.file.revision, 3);
    const revertedContent = (await handleGeneralRequest(
      { type: "get_file_content", fileId: created.file.id, revision: 3 },
      runtime,
    )) as { text: string };
    assert.equal(revertedContent.text, "");
    const history = (await handleGeneralRequest(
      { type: "get_file_content", fileId: created.file.id, revision: 2 },
      runtime,
    )) as { text: string };
    assert.equal(history.text, "hello"); // 历史不被删除
    await assert.rejects(
      () => handleGeneralRequest({ type: "revert_file", fileId: created.file.id, toRevision: 3 }, runtime),
      /更早的版本/,
    );
  } finally {
    cleanupTempDir(dir);
  }
});

test("General AgentLoop: system prompt 不含 coding 语义, 注入当前文件且不注入全文", async () => {
  const { dir, runtime } = setup();
  try {
    const doc = await runtime.documents.createDocument("毕业论文", ["秘密正文不应自动注入"]);
    runtime.setOpenFiles([doc.id]);
    runtime.setActiveFile(doc.id);
    const session = Session.create(path.join(dir, "loop.jsonl"));
    const provider = new FakeProvider([[{ type: "text", delta: "好的" }]]);
    const loop = new AgentLoop({
      workspace: runtime.library.root,
      mode: "general",
      model: "fake",
      provider,
      tools: createGeneralTools(runtime),
      gate: new PermissionGate(),
      session,
      contextFilesContent: "",
      emit: () => {},
    });
    const frozen = runtime.buildPromptContext(undefined).context;
    await loop.runTurn("看看当前文件", { generalContext: frozen });
    const system = provider.lastRequest?.system ?? "";
    assert.match(system, /personal file assistant/i);
    assert.match(system, /毕业论文/);
    assert.match(system, new RegExp(doc.id));
    assert.doesNotMatch(system, /Current working directory/i);
    assert.doesNotMatch(system, /expert coding assistant/i);
    assert.doesNotMatch(system, /秘密正文不应自动注入/); // 只有元数据, 不注入全文
    // 本轮上下文快照持久化在 user 消息上
    const userMessage = session.getMessages().find((m) => m.role === "user");
    assert.equal(userMessage?.role, "user");
    assert.equal(userMessage?.generalContext?.activeFileId, doc.id);
    // 工具集: 不包含 coding 工具
    const toolNames = (provider.lastRequest?.tools ?? []).map((t) => t.name);
    assert.ok(!toolNames.includes("bash"));
    assert.ok(toolNames.includes("document_read"));
  } finally {
    cleanupTempDir(dir);
  }
});

test("RPC General: 导入复制 + 导出字节一致", async () => {
  const { dir, runtime } = setup();
  try {
    const source = path.join(dir, "外部.csv");
    fs.writeFileSync(source, "a,b\r\n1,2\r\n", "utf8");
    const imported = (await handleGeneralRequest({ type: "import_files", sourcePaths: [source] }, runtime)) as {
      files: { id: string; name: string }[];
    };
    assert.equal(imported.files.length, 1);
    assert.equal(fs.readFileSync(source, "utf8"), "a,b\r\n1,2\r\n"); // 源文件不动

    const target = path.join(dir, "导出", "外部.csv");
    await handleGeneralRequest({ type: "export_file", fileId: imported.files[0]!.id, destinationPath: target }, runtime);
    assert.equal(fs.readFileSync(target, "utf8"), "a,b\r\n1,2\r\n");
  } finally {
    cleanupTempDir(dir);
  }
});
