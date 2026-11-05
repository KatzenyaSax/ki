# 第三方依赖许可声明（首期通用模式新增）

本文件汇总通用模式首期新增的第三方依赖。最终以 `package-lock.json` 锁定版本内附带的 LICENSE 文件为准；升级依赖时需同步复核。

| 依赖 | 锁定版本 | 许可 | 使用位置 | 用途 |
|---|---|---|---|---|
| `exceljs` | 4.4.0 | MIT | `core` | XLSX 解析/结构化修改/保存（不计算公式） |
| `fflate` | 0.8.3 | MIT | `core` | DOCX OOXML ZIP 读取/重打包 |
| `@xmldom/xmldom` | 0.9.12 | MIT | `core` | OOXML XML 定向解析/序列化 |
| `docx` | 9.15.1 | MIT | `core` | 仅从零生成基础 DOCX（不改造已有文档） |
| `docx-preview` | 0.4.1 | Apache-2.0 | `app` (renderer) | DOCX 浏览器预览（非编辑器） |
| `@glideapps/glide-data-grid` | 6.0.3 | MIT | `app` (renderer) | XLSX/CSV 虚拟化网格与选区交互（不解析 XLSX） |

备注:

- `docx-preview` 为 Apache License 2.0，分发时需保留其 LICENSE/NOTICE 归属。上游: <https://github.com/VolodymyrBaydalka/docxjs>
- `exceljs`: <https://github.com/exceljs/exceljs>
- `fflate`: <https://github.com/101arrowz/fflate>
- `@xmldom/xmldom`: <https://github.com/xmldom/xmldom>
- `docx`: <https://github.com/dolanmiu/docx>
- `@glideapps/glide-data-grid`: <https://github.com/glideapps/glide-data-grid>
- 本版未引入 Univer / ONLYOFFICE，也未捆绑任何 Office Server；如未来切换完整 Office 编辑器，需先单独提交 ADR 并重新做许可证评估。
