# PDF / 图片 / Word / PPT / Excel 正文提取：方案对比与实测

- 核对日期：**2026-12-18**（Asia/Shanghai）
- 范围：`@tigaly/dsh-ecpan-cloud` 的本地知识库 ingest；不包含向量模型问答，不允许把云文档发给第三方 OCR。
- 口径：**事实**是源码、官方文档或本机实测；**推断**是由事实推出的适配判断；**建议**是待实现方采用的设计。简单样例通过不等于真实语料验收通过。

## 1. 结论

**最终建议采用三层方案（2026-12-18 OCR 实测定标）：**

1. **当前 Python 桥 + Windows 原生 OCR**：DOCX/PPTX/XLSX/PDF 文本层继续使用 bundled Python 已有库；独立图片和扫描 PDF 内嵌页图片由 `scripts/extract/image.py` 调用 `Windows.Media.Ocr`。本机 Windows PowerShell 5 实测有离线 `zh-Hans-CN`，因此**当前仓库不采用新增 Node 依赖**，也不安装 OCR 引擎。
2. **旧版 Office 转换层**：`.doc/.ppt/.xls` 先用独立 LibreOffice headless 进程转换为 OOXML，再进入同一提取管线。缺少转换器必须返回 `KB_EXTRACT_LEGACY_UNAVAILABLE`，**不能声称 Word/PPT/Excel 已全部支持**，也不能静默降级成“仅文件名可检索”。
3. **跨平台/非 Windows 的备选 Node 提取层**：固定 [`officeparser@8.9.1`](https://officeparser.harshankur.com/) 与外部 [`tesseract.js@7.0.0`](https://unpkg.com/tesseract.js@7.0.0/README.md)，PDF.js worker/CMap/WASM 与 Tesseract core/traineddata 全部随包并禁止运行时联网。该路线已实测可行，但资产和打包成本明显高于当前 Windows 原生路线。

**事实**：本机没有 `soffice`、`tesseract`、`pdftoppm` 命令，因此本报告已实证的是现代 OOXML、PDF 和中英文图片 OCR，**不是**旧版 Office。`pwsh` 加载 WinRT OCR 类型失败，但 **Windows PowerShell 5** 可成功加载并返回 `zh-Hans-CN`；不能把前者的失败误判为系统没有 OCR。LibreOffice 官方支持 `--headless --convert-to ... --outdir ...`，并要求可写的用户 profile（[LibreOffice 启动参数](https://help.libreoffice.org/latest/en-US/text/shared/guide/start_parameters.html)，2026-12-18 核对）。

**推断**：在当前 Windows + bundled Python 桥中，原生 WinRT OCR 是首版成本最低的离线方案；若未来要求 macOS/Linux，再启用 Node 备选。`officeparser@8.9.1` 发布于 2026-12-17，采用它必须固定版本并跑自有回归，不能追逐 `latest`。

## 2. 当前代码必须改的接口，不只是加依赖

**事实（仓库源码）**：

- `src/kb/extract.mjs:55-64` 的白名单只有文本扩展名；PDF/Office/图片会返回 `KB_EXTRACT_UNSUPPORTED_KIND`。
- `src/kb/ingest.mjs:274-297` 的 `readPrefix()` 最多读取 `2 MiB + 1 byte`；`src/kb/ingest.mjs:470-485` 将同一 2 MiB 上限用于下载计数和抽取输入。这个限制适合纯文本，不适合 ZIP/PDF 容器，截断后的 OOXML/PDF 通常不可解析。
- `src/kb/ingest.mjs:456-461` 在下载前调用 `isIndexableName()`；新格式加入白名单后才会进入读取阶段。
- `src/kb/ingest.mjs:365,379,485` 把 extractor 定义为同步返回对象，调用处没有 `await`。PDF/OCR 是异步 API，必须改为 `await extract(...)`，并相应修改注入 extractor 的测试与调用方。
- `src/kb/index-store.mjs:265-318` 遇空白会结束当前 CJK 字符串；连续汉字才生成 bigram。
- `scripts/check.mjs:42-47` 固定 `node >=22.19` 且 `dependencies === undefined`；`scripts/build.mjs:13-30` 默认把源码依赖全部内联进 `lib/index.js`。

**建议**：

- 分离 `maxInputBytes`（二进制原文件）与 `maxOutputChars`（提取文本）；`bytesRead` 记录真实读取字节，不再统一截到 2 MiB。
- 新 extractor 契约至少为异步 `{ok, text, truncated, warnings, locations}`；保留纯文本同步快速路径也可以，但 ingest 应统一 `await`。
- 将“允许下载”与“能完整解析”解耦：加密、损坏、无文本层、OCR 未启用、OCR 失败、旧转换器缺失分别具名；任何 warning 都要进入覆盖度/失败统计，不能只看 Promise fulfilled 就记成功。
- 修改零依赖门禁是有意的架构决策：允许固定版本的提取依赖，但禁止安装脚本和运行时联网，验证实际 tgz 安装后的 assets，而不是继续断言“单文件即全部运行时”。

## 3. 本机最小实测（事实）

### 3.1 环境与方法

- Node `v24.22.3`；`officeparser@8.9.1`、`pdfjs-dist@6.5.438`、`tesseract.js@7.0.0`。
- 自造中文 DOCX（正文、表格、图片）、PPTX（正文、图片、演讲者备注）、XLSX（两个 sheet、无缓存公式）、文本层 PDF、扫描 PDF、独立 PNG。
- OCR 使用本地 `chi_sim + eng` traineddata、`cacheMethod:'readOnly'`、`allowRemoteAssets:false`，文档输出为 `ast.to('text', {includeImages:'image+ocr-text'})`。
- traineddata 来自 [Tesseract.js 本地安装文档](https://unpkg.com/tesseract.js@7.0.0/docs/local-installation.md)所列 `tessdata.projectnaptha.com`；中文包 20,159,757 B，SHA-256 `59388039851e4d1293d729c183fd8c1fa9bbbb959eed996e945024671e68c1d6`；英文包 10,923,060 B，SHA-256 `ed350f3752f81ee8f38769edc14d92d997dababe23b565c59879372cc46a2468`。
- 下列毫秒只用于证明该样例在本机完成，**不是性能承诺**。

| 样例 | 文本层结果 | OCR 结果 | 关键观察 |
|---|---|---|---|
| DOCX | 83 chars，约 0.49 s | 203 chars，约 1.96 s | 正文 `文档昆仑-618`、表格 `WordTable-9527`、图片 `鲸群检索` 均出现，0 warning。 |
| PPTX | 73 chars，约 0.06 s | 172 chars，约 0.41 s | 正文、图片 OCR、`Notes-北斗-2718` 演讲者备注均出现，0 warning。 |
| XLSX | 57 chars，约 0.02 s | 不需要 OCR | 两个 sheet 的值均出现；无缓存公式产生 `FORMULA_RESULTS_MISSING`，符合事实，不应伪造成已计算公式。 |
| 文本层 PDF | 63 chars，约 0.62 s | 不必对数字文本重复 OCR | `便携玄武-2026` 等中文文本出现，0 warning。 |
| 扫描 PDF | 0 chars，`PDF_NO_TEXT_EXTRACTED` | 126 chars，约 2.21 s | 无文本层被明确识别；开启附件 OCR 后三行中英文均出现，0 warning。 |
| 独立 PNG | 不适用 | 约 1.38 s，confidence 95 | 直接 `tesseract.js` 成功；返回 blocks，可保留区域与置信度。 |

OCR 原文示例为 `云 空 间 知 识 库 ... 鲸 群 检 索`。仅清除**汉字之间的水平空白**后，现有 tokenizer 的 `知识`、`鲸群` bigram 均实测出现：

```js
const searchable = ocrText.replace(
  /(?<=[\p{Script=Han}])[ \t]+(?=[\p{Script=Han}])/gu,
  '',
);
```

不要全局删除空白，否则会破坏英文单词间空格和版面行列。

### 3.2 打包实证

| 试验 | 结果 |
|---|---|
| 直接 esbuild ESM 内联 | 启动即 `Dynamic require of "crypto" is not supported`。 |
| 加 `createRequire(import.meta.url)` banner | DOCX/PPTX/XLSX/PDF 文本层通过。 |
| 继续把 Tesseract 内联 | 三类 OCR 全部出现非致命 `OCR_FAILED`，正文只剩 `[Image: ...]`。这证明“build 成功 + 无异常抛出”不是 OCR 验收。 |
| `tesseract.js` 设为 external，worker/core/模型从本地加载 | DOCX/PPTX/扫描 PDF OCR 全部通过、0 warning；bundle 为 11,545,222 B，但**仍依赖外部运行时资产**。 |

**推断**：可以实现构建，但生产验收必须包含“打包后 + 无网络 + 删除开发机 node_modules 后”的 OCR 用例；只运行源码目录中的 probe 会漏掉资产解析问题。

### 3.3 Windows 原生 OCR 实测（当前采用路线）

- Windows PowerShell 5 返回 `AvailableRecognizerLanguages = zh-Hans-CN`，同一张 1400×500 中英文 PNG 识别出 `鲸群检索` 与 `LOCAL-OCR-7429`，`TextAngle=0`，本机 `MaxImageDimension=10000`；全程无下载、无新包。
- `scripts/extract/image.py` 自测覆盖 PNG/JPEG/BMP/GIF/TIFF/WebP、扫描 PDF 内嵌页图片、空白图、损坏图拒绝、无图片 PDF、2 MiB 截断与 CJK 空白修复，末行 `OK`。
- 桥 `--list` 已发现 8 个图片扩展名（`png/jpg/jpeg/bmp/gif/tif/tiff/webp`），真实 Node `createExternalExtractor()` 调用返回 `ok:true`，中文与英文标记均存在。
- 原生 OCR 也会错字，例如一处 `WINDOWS` 被识别为 `WlNDOWS`；它是本地检索证据，不是可承诺逐字准确的转写服务。Windows OCR 的结果对象没有本方案可依赖的置信度字段，不能虚构 confidence。

## 4. 方案对比与权衡

| 方案 | 已核实优点 | 代价 / 边界 | 建议定位 |
|---|---|---|---|
| **Windows.Media.Ocr + 当前 Python 桥** | 离线中文，Windows 10/11 原生，零新增依赖；本机图片、扫描 PDF 页图片和 Node 实调均通过。 | 仅 Windows；需 Windows PowerShell 5；复杂版面/英文也会误识别；无稳定置信度；纯矢量无文字层 PDF 仍需渲染器。 | **当前默认 OCR 路线**。 |
| **officeparser + 外部 tesseract.js** | 一个 AST 覆盖现代 Office/PDF、附件 OCR、备注、页/幻灯片/sheet 元数据；本机全链路通过。 | 不支持 `.doc/.ppt/.xls`；worker/WASM/模型使打包复杂；单维护者安全承诺为 best-effort（[安全策略](https://raw.githubusercontent.com/harshankur/officeParser/master/SECURITY.md)）。 | **跨平台备选**，固定版本，外层再加进程隔离。 |
| Mammoth + SheetJS + 自写 PPTX/XML | Mammoth 有 `extractRawText`、表格/脚注/文本框；SheetJS 可读 XLS/XLSX。 | 需要自行拼装三个技术栈与安全预算；Mammoth 明确不做 HTML 消毒且复杂文档可能高 CPU/内存（[Mammoth README/Security](https://raw.githubusercontent.com/mwilliamson/mammoth.js/master/README.md)）。SheetJS 官方指出 npm 上 0.18.5 过时，权威分发为其 CDN 0.20.3（[SheetJS Node 安装](https://docs.sheetjs.com/docs/getting-started/installation/nodejs/)）。 | 只需单一格式或希望完全控制解析器时选用，不作为首版最短路径。 |
| DSH bundled Python：python-docx / python-pptx / openpyxl / pypdf | 本机已有这些库；openpyxl read-only 可近常量内存遍历大表（[openpyxl 文档](https://openpyxl.readthedocs.io/en/stable/optimized.html)）。 | 没有现成 OCR；PDF 渲染、旧格式、进程发现与跨机分发仍需补齐；bundled runtime 路径不是本插件既有稳定契约。 | 一次性脚本或独立受管 Python sidecar 的备选，不优先嵌入 Host。 |
| OCRmyPDF（Tesseract 或 RapidOCR） | 擅长扫描 PDF、逐页处理、sidecar、旋转/去斜；官方明确 sidecar 不含原本数字文本，提取全文本还需另用文本提取器（[Cookbook](https://ocrmypdf.readthedocs.io/en/latest/cookbook.html)）。 | Windows 还要管理 Python、Tesseract、pypdfium2/Ghostscript 等（[安装文档](https://ocrmypdf.readthedocs.io/en/latest/installation.html)）；不适合直接覆盖 Office/独立图片的全部需求。 | PDF 专项增强，不做统一首版。 |
| RapidOCR / PaddleOCR | PP-OCR 面向中文检测+识别，返回文本、坐标、置信度；OCRmyPDF v17 可接入 RapidOCR。 | 官方记载 RapidOCR extra 约增 340 MB、默认约 1.2 GB/worker、约 4 倍 Tesseract CPU；复杂表格虽可能更准，但首版资源成本高。PaddleOCR 完整运行时更重（[PaddleOCR OCR 文档](https://www.paddleocr.ai/latest/en/version3.x/pipeline_usage/OCR.html)）。 | 真实中文语料质量门不通过时做 A/B，不预先承诺一定更好。 |
| 云 OCR / 多模态 API | 省去本地模型与 worker。 | 文档离开本机，授权、隐私、审计与撤权语义均改变。 | **不采用**，除非用户另行明确授权并评审数据出境边界。 |

**事实**：PDF 文本提取和 OCR 不是可互相替代的同一步。pypdf 官方明确它不做 OCR，也不建议对所有数字 PDF 一律 OCR，因为文本层包含字体、编码等额外信息（[pypdf：OCR vs. Text Extraction](https://pypdf.readthedocs.io/en/stable/user/extract-text.html)）。

**建议**：数字文本优先；仅对无文本层页和嵌入图片补 OCR。混合页要按页/区域去重，不能把整页数字文本和整页 OCR 文本无规则拼接两次。

## 5. 安全与预算：库默认值不能直接照抄

**事实**：

- officeparser 的 `decompressionLimits` 默认是 **10,000 entries / 512 MiB**，高于 DESIGN 的 2,000 / 200 MiB；可配置 `maxZipEntries`、`maxUncompressedBytes`、`maxXmlElements`、`maxTableCells`、`maxRepeatedContent`。
- 它的 ZIP reader 按**实际解压字节**截断，而非信任 ZIP header（本机核对其 `dist/utils/zipUtils.js`）；但公开配置没有 DESIGN 所需的“单条 50 MiB / 压缩比 100:1”两个独立门。
- PDF `maxTimeMs` 是独立进程 **CPU 时间基数 + 文件大小增量**，不是固定 20 秒墙钟上限；`pageRange` 可限制处理页，但不能替代外层时限。
- officeparser 安全策略明确：`abortSignal` 不能中断所有已在运行的解析，建议调用方在可终止 worker/低权限进程中做外部内存和时间限制。
- Node 官方披露 CVE-2026-111497：恶意 Brotli 可造成越界写并可能 RCE；修复版本为 22.23.4、24.22.1、26.12.1（[Node 2026-10-21 安全公告](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)）。当前 manifest 的 `>=22.19` 与 officeparser 8.9.1 的运行时下界冲突。

**建议的最低安全门**：

1. 所有格式都在可单独终止、限制内存和墙钟时间的 worker/child process 中运行；OCR 默认并发 1，逐文件失败继续，终止时清理 worker。
2. OOXML 配置 2,000 entries / 200 MiB，并另补单条 50 MiB 检查。若继续保留 100:1 压缩比门，需自行前置检查并测真实文件误伤；**不能用库的总解压上限冒充已满足该条设计**。
3. PDF 最多处理 500 页，并设独立 wall-clock kill；不能仅写 `maxTimeMs:20000` 就声称 20 秒硬门。
4. 运行时禁止 CDN。`allowRemoteAssets:false` 只阻止库的内置默认地址；调用方传入的 URL 仍会被使用，所以插件自身还必须只接受受控本地路径并校验资产 hash。
5. 临时文件和转换 profile 只在 `N:\` 隔离卷；禁宏、禁远程模板、禁活动内容，输出仅纯文本/结构化数据，不执行文档中的指令。
6. `parserVersion` 同时覆盖解析库、OCR 引擎、语言模型 hash 和 CJK 规范化规则；任一变化都触发重索引。

## 6. 检索质量与定位

**事实**：本次 `.to('text')` 的 XLSX 输出没有 sheet 名，PPT/PDF 仅靠 flat text 也无法稳定提供页码；而 officeparser AST/chunks 提供结构化节点和物理来源信息。Tesseract.js 官方支持 text/blocks 输出（[API](https://unpkg.com/tesseract.js@7.0.0/docs/api.md)），独立图片支持 bmp/jpg/png/pbm/webp/非动画 gif（[图片格式](https://unpkg.com/tesseract.js@7.0.0/docs/image-format.md)），不直接支持 PDF，TIFF/EMF/WMF 也不能按上述图片清单假定支持。

**建议**：

- 不要把 `ast.to('text')` 当唯一索引记录；从 AST/chunks 生成 `{text, pageNumber?, slideNumber?, sheetName?, cellRange?, attachmentName?, confidence?}`，窗口摘录能回到页/幻灯片/sheet。
- OCR 单独保存 confidence 与来源，低置信度只标记证据质量，不擅自改写为“正确文本”。
- 公式没有缓存结果时保留公式并标 `FORMULA_RESULTS_MISSING`；不要在后台打开 Excel 计算公式，避免外部链接/宏及副作用。
- TIFF、EMF/WMF、动画 GIF、SVG 等另做格式白名单和转换/拒绝测试，不能用“图片都需要”推导出所有图片编码已支持。

## 7. 尚未解决 / 下一道验收门

1. **旧版 Office**：安装并固定 LibreOffice 后，用真实 `.doc/.ppt/.xls` 验证转换、中文、表格、备注和宏不执行；当前未实证。
2. **真实语料**：从目标群空间选至少 20 份（最终性能门 ≥200 份）覆盖大 Excel、复杂 PPT、混合 PDF、扫描件和中文图片，记录成功率、p50/p95、内存、OCR 字准率与误检索，而非只用本报告自造样例。
3. **Tesseract vs RapidOCR A/B**：在表格、截图、小字、旋转/倾斜、印章和混合中英文上比较；只有质量门证明需要时才接受 RapidOCR 的额外内存/体积。
4. **实际插件包**：验证 npm pack / 安装到干净 profile / 无网络 / 无开发 node_modules 后，文本层和 OCR 都通过；确认 DSH Host 的 Node 版本，并提高 manifest 下界或选择兼容版本。
5. **混合 PDF 去重与定位**：实测数字文本+扫描图同页、已有劣质 OCR 文本层、JBIG2/CCITT/JPX 图像，确定何时重 OCR、如何标 stale/低置信度。
6. **预算冲突裁决**：DESIGN 的单条/压缩比要求与所选库的公开配置不完全一致，实现前需明确是增加前置检查还是修订设计，不能悄悄少做。

## 8. 给实现方的最短顺序

1. 已改异步 extractor，并接入 bundled Python 的 DOCX/PPTX/XLSX/PDF 文本层；继续补齐二进制输入/输出双预算和外层隔离。
2. 已用 Windows.Media.Ocr 完成常见图片与扫描 PDF 页图片提取；桥 owner 还需把 `pdf.meta.lacksTextLayer` 明确路由到 `image.extract_pdf()`，并与数字文本去重。
3. 保留 CJK OCR 空白规范化、页/slide/sheet 定位、parser 版本键，跑真实二字词检索。
4. 完成打包后离线验收，再接 LibreOffice 旧格式转换；非 Windows 平台另评估 Node 备选资产。
5. 用真实语料决定 OCR 是否升级；不要把首版简单样例成功率当生产成功率。
