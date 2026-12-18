"""PDF 文字层提取器（scripts/extract/pdf.py）。

本包运行时零依赖：二进制格式全部交给外部 Python 提取器。桥按约定自动发现本模块，
只依赖下面三样东西，其余都是实现细节：

    EXTENSIONS = ("pdf",)
    extract(path) -> str        纯文本；失败抛异常；不打印任何东西
    extract_meta(path) -> dict  至少含 {"lacksTextLayer": bool}

=====================================================================================
为什么"缺文字层"必须单独判定，不能当成"这份 PDF 没内容"
=====================================================================================
云盘里大量 PDF 是扫描件、打印转存件、拍照转 PDF：页面里只有一张图，或者只剩页码、
页眉、印章旁那几十个字符。对这类文件 `extract_text()` 要么返回 ""，要么返回几十个
无意义字符。如果桥把它当"空文档"直接跳过，用户去搜发票号、合同金额、签字页永远搜
不到——明明文件就在云盘里。正确处置是**交给 OCR**。

所以 meta 里给三个互相印证的字段：
  lacksTextLayer  True 表示"能打开、但文字层不足以当正文"，桥据此路由到 OCR；
  textChars       去空白后的实质字符数（只算 PDF 自己写的字，不含注入的页标记），
                  是这个判定的证据（阈值与两段式规则见 MIN_SUBSTANTIVE_CHARS）；
  pages           页数，OCR 侧需要知道工作量。
注意 lacksTextLayer 只在**文件能解析**时才可能是 True：文件损坏时另给 readable=False，
不能把"文件坏了"混进"需要 OCR"，否则 OCR 会拿到一份喂不进去的字节流。

=====================================================================================
为什么加密不算"提取失败"
=====================================================================================
加密 PDF 打不开是**口令/权限**问题，不是文件坏了，也不是没有文字。把它抛成异常会有
两个后果：批量索引在第一个带口令的文件上整体中断；上层还会误判"提取器不可用"而不是
"这份文件需要口令"。所以这里约定：
  - 绝不因为加密而抛异常；
  - `extract()` 返回 ""（我们不能声称"读到了内容"——这是本包的验收约定）；
  - `extract_meta()` 明确 `encrypted=True`，并用 `encryptedReadable` 区分
    "口令为空、内容其实可读"（很多只设了 owner 口令、禁止打印的 PDF 属于这类）
    与 `locked=True`（真需要口令，需要用户授权/输入）。
也就是说：加密只影响"能不能读"，不影响"要不要报错"。

=====================================================================================
其它约定
=====================================================================================
- 页序保留，页与页**之间**插入 `\\n--- Page N ---\\n`（第 1 页前不加），
  这样检索命中时能定位到页码。
- 纯文本上限 2 MiB（UTF-8 字节）：超了截断并追加 `[truncated]`，**不抛异常**——
  截断是可预期结果，不能让一份 2000 页的手册把整批索引搞死。
- 单页 `extract_text()` 抛异常只丢弃该页文本并记进 meta 的 pageErrors，不拖垮整份文件。
"""

from __future__ import annotations

import logging
import re
from typing import Any, Dict, List, Tuple

EXTENSIONS = ("pdf",)

# 判定"没有可用文字层（扫描件）"的**两段式**规则，口径都是"去空白后的实质字符数"：
#
#   A. 绝对地板：全文实质字符数 < 8  —— 连一行字都凑不出，肯定是图片页；
#   B. 稀疏残页：全文 < 64 字，且**平均每页 < 8 字** —— 扫描件最常见的形态是
#      "每页只有页码/水印"，例如 20 页的扫描合同，文字层里只剩 "1" "2" … "20"。
#      只看总数会漏掉这种（20 页共 40 字 ≥ 8），所以必须按页密度再判一次。
#
# 为什么不去挑一个更大的阈值：真实正文被误判成扫描件，会让本来能用的文字层被丢给
# OCR（更慢、更差、可能失败）；而 A/B 两段都过了还能叫"扫描件"的，只剩
# "一页里只有十来个字的真文档"（标签纸、封面）。这个方向的误判我们接受：
# 它的内容量本来就不值钱。反向（把扫描件当有文字）才是致命的——那份文档从此搜不到。
MIN_SUBSTANTIVE_CHARS = 8
SPARSE_CHARS_PER_PAGE = 8
SPARSE_TOTAL_CEILING = 64

# 纯文本上限，2 MiB：与桥的存储/传输预算对齐。
MAX_TEXT_BYTES = 2 * 1024 * 1024

TRUNCATION_MARK = "\n[truncated]"

# 页间分隔符：只在第 2 页及之后的页前插入（"页间"），页码 1 起。
PAGE_SEPARATOR = "\n--- Page {page} ---\n"

_PDF_MAGIC = b"%PDF-"
# 头部允许少量前导垃圾（有些打印机/邮件网关会前置字节），但不能多到任意位置。
_MAGIC_SCAN_BYTES = 1024

_WHITESPACE = re.compile(r"\s+")


class PdfExtractorError(ValueError):
    """文件根本不是 PDF、或损坏到无法解析——只有这两种情况才允许抛出。"""


# ------------------------------------------------------------------------------------
# 基础工具
# ------------------------------------------------------------------------------------
def _silence_pypdf() -> None:
    """pypdf 遇到坏对象会往 stderr 打 warning；接口约定"不打印"。"""
    logger = logging.getLogger("pypdf")
    logger.setLevel(logging.CRITICAL)
    logger.propagate = False


def _looks_like_pdf(path: str) -> bool:
    with open(path, "rb") as handle:
        head = handle.read(_MAGIC_SCAN_BYTES)
    return _PDF_MAGIC in head


def _open_reader(path: str):
    """打开 PDF。非 PDF → PdfExtractorError；损坏 → PdfExtractorError。"""
    _silence_pypdf()
    if not _looks_like_pdf(path):
        raise PdfExtractorError("not a PDF file (no %%PDF- header): %s" % path)

    from pypdf import PdfReader  # 局部导入：桥只在有 PDF 时才付这笔开销

    try:
        return PdfReader(path, strict=False)
    except Exception as exc:  # noqa: BLE001 - 统一归一成本模块唯一的错误类型
        raise PdfExtractorError(
            "unreadable PDF %s: %s: %s" % (path, type(exc).__name__, exc)
        ) from exc


def _substantive_chars(text: str) -> int:
    """去空白后的字符数——判定文字层是否"够用"的唯一口径。"""
    return len(_WHITESPACE.sub("", text))


def _lacks_text_layer(text_chars: int, pages: int) -> bool:
    """A+B 两段式扫描件判定（口径见 MIN_SUBSTANTIVE_CHARS 上方注释）。"""
    if text_chars < MIN_SUBSTANTIVE_CHARS:
        return True
    if text_chars < SPARSE_TOTAL_CEILING and pages > 0:
        return text_chars < SPARSE_CHARS_PER_PAGE * pages
    return False


def _collect_pages(reader) -> Tuple[List[str], List[str]]:
    """逐页 extract_text()，返回 (每页文本, 每页错误)。单页失败不中断。"""
    texts: List[str] = []
    errors: List[str] = []
    try:
        pages = reader.pages
        page_count = len(pages)
    except Exception as exc:  # noqa: BLE001
        return [], ["pages-unavailable: %s: %s" % (type(exc).__name__, exc)]

    for index in range(page_count):
        try:
            text = pages[index].extract_text() or ""
        except Exception as exc:  # noqa: BLE001 - 单页坏掉不能毁掉整份文件
            text = ""
            errors.append("page-%d: %s: %s" % (index + 1, type(exc).__name__, exc))
        texts.append(text)
    return texts, errors


def _assemble(texts: List[str]) -> str:
    """按页序拼接，页与页之间插 `--- Page N ---`；第 1 页前不加。"""
    chunks: List[str] = []
    for index, text in enumerate(texts, start=1):
        if index > 1:
            chunks.append(PAGE_SEPARATOR.format(page=index))
        chunks.append(text)
    return "".join(chunks)


def _enforce_limit(text: str) -> Tuple[str, bool]:
    """按 UTF-8 字节裁剪到 MAX_TEXT_BYTES，尾部追加 [truncated]。"""
    data = text.encode("utf-8", "replace")
    if len(data) <= MAX_TEXT_BYTES:
        return text, False

    head = data[:MAX_TEXT_BYTES]
    # 截断点可能落在多字节字符中间：errors="ignore" 丢掉那半个字符，
    # 而不是让 decode 抛异常（约定：截断不许抛）。
    truncated = head.decode("utf-8", "ignore").rstrip()
    return truncated + TRUNCATION_MARK, True


def _try_unlock(reader) -> bool:
    """空口令试探：能解开返回 True（只设了 owner 口令的 PDF 属于这类）。"""
    try:
        return bool(reader.decrypt(""))
    except Exception:  # noqa: BLE001 - 不是"失败"，只是没口令
        return False


def _base_meta() -> Dict[str, Any]:
    return {
        "extractor": "pypdf",
        "lacksTextLayer": False,
        "pages": 0,
        "textChars": 0,
        "rawChars": 0,
        "truncated": False,
        "encrypted": False,
        "encryptedReadable": False,
        "locked": False,
        "readable": True,
        "pageErrors": [],
    }


# ------------------------------------------------------------------------------------
# 公开接口
# ------------------------------------------------------------------------------------
def extract(path: str) -> str:
    """返回 PDF 纯文本（保留页序，带页标记，超 2 MiB 截断）。

    加密文件返回 ""（见模块文档）；非 PDF / 无法解析抛 PdfExtractorError(ValueError 子类)。
    """
    reader = _open_reader(path)

    if getattr(reader, "is_encrypted", False):
        # 契约：加密一律返回空串——我们不能声称读到了内容；具体状态在 meta 里。
        return ""

    texts, _errors = _collect_pages(reader)
    text, _truncated = _enforce_limit(_assemble(texts))
    return text


def extract_meta(path: str) -> Dict[str, Any]:
    """返回索引所需元信息；至少含 lacksTextLayer。

    加密/损坏都不抛异常：加密给 encrypted/locked，损坏给 readable=False + error。
    只有"根本不是 PDF"才抛，避免桥把别的二进制当 PDF 提取。
    """
    if not _looks_like_pdf(path):
        raise PdfExtractorError("not a PDF file (no %%PDF- header): %s" % path)

    meta = _base_meta()
    try:
        reader = _open_reader(path)
    except PdfExtractorError as exc:
        # 头部像 PDF 但解析不动（下载中断、加密外层包坏掉）：只报告，不抛。
        # lacksTextLayer 保持 False —— "文件坏了"不能混进"需要 OCR"的分支。
        meta["readable"] = False
        meta["error"] = str(exc)
        return meta

    if getattr(reader, "is_encrypted", False):
        meta["encrypted"] = True
        readable_by_empty_password = _try_unlock(reader)
        meta["encryptedReadable"] = readable_by_empty_password
        meta["locked"] = not readable_by_empty_password
        if not readable_by_empty_password:
            # 拿不到页内容：既不能断言"有文字层"，也不能断言"是扫描件"。
            return meta

    texts, errors = _collect_pages(reader)
    if errors and not texts:
        meta["readable"] = False
        meta["error"] = errors[0]
        meta["pageErrors"] = errors
        return meta

    text = _assemble(texts)
    meta["pages"] = len(texts)
    meta["rawChars"] = len(text)
    # textChars 只数 **PDF 自己写进去的文字**（逐页统计后求和），不含我们注入的
    # `--- Page N ---` 标记，否则页数一多标记本身就会把稀疏扫描件"撑"成有正文。
    # 它统计**截断前**的全文：回答"这份 PDF 有多少字"，与 2 MiB 存储上限无关。
    meta["textChars"] = sum(_substantive_chars(page_text) for page_text in texts)
    _limited, truncated = _enforce_limit(text)
    meta["truncated"] = truncated
    meta["pageErrors"] = errors
    # 只有真正读到页内容时才下"缺文字层"的结论。
    meta["lacksTextLayer"] = _lacks_text_layer(meta["textChars"], meta["pages"])
    return meta


# ------------------------------------------------------------------------------------
# 自测：不用 reportlab，用"手搓 PDF 字节"造文字层 + Pillow 造无文字层扫描件
# ------------------------------------------------------------------------------------
def _build_text_pdf(page_texts: List[str]) -> bytes:
    """手写最简 PDF（Helvetica + 正确 xref/startxref），供自测造"带文字层"样本。

    为什么手搓而不是用库：本机没有 reportlab，pypdf 也没有"写文字内容流"的公开 API。
    对象：1=Catalog 2=Pages 3=Font 4..=每页的 Page/Contents。
    """
    num_pages = len(page_texts)
    font_num = 3
    first_page_num = 4
    objects: Dict[int, bytes] = {}

    page_nums = [first_page_num + 2 * i for i in range(num_pages)]
    objects[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[2] = (
        "<< /Type /Pages /Count %d /Kids [%s] >>"
        % (num_pages, " ".join("%d 0 R" % n for n in page_nums))
    ).encode("ascii")
    objects[font_num] = (
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
    )

    for index, page_text in enumerate(page_texts):
        page_num = page_nums[index]
        content_num = page_num + 1

        ops = ["BT", "/F1 16 Tf", "72 720 Td", "20 TL"]
        for line in page_text.splitlines() or [""]:
            escaped = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            # PDF 字面量字符串只放 ASCII，中文标记用 UTF-16BE 十六进制串以避免编码歧义。
            try:
                escaped.encode("ascii")
                ops.append("(%s) Tj T*" % escaped)
            except UnicodeEncodeError:
                hex_text = line.encode("utf-16-be").hex().upper()
                ops.append("<FEFF%s> Tj T*" % hex_text)
        ops.append("ET")
        stream = ("\n".join(ops) + "\n").encode("ascii")

        objects[page_num] = (
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            "/Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
            % (font_num, content_num)
        ).encode("ascii")
        objects[content_num] = (
            b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"endstream"
        )

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: Dict[int, int] = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += b"%d 0 obj\n" % number
        out += objects[number]
        out += b"\nendobj\n"

    max_number = max(objects)
    xref_offset = len(out)
    out += b"xref\n0 %d\n" % (max_number + 1)
    out += b"0000000000 65535 f \n"
    for number in range(1, max_number + 1):
        out += b"%010d 00000 n \n" % offsets[number]
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        max_number + 1,
        xref_offset,
    )
    return bytes(out)


def _selftest() -> None:
    import shutil
    import tempfile
    from pathlib import Path

    base = Path("N:/pi-tmp")
    if not base.is_dir():
        raise SystemExit("self-test needs the isolated temp volume N:\\pi-tmp (missing)")
    work = Path(tempfile.mkdtemp(prefix="fxpdf-selftest-", dir=str(base)))
    marker = "FXPDFUNIQUE-7A1C9E"
    try:
        # --- 1) 有文字层：能取到唯一标记，页序/页标记正确 --------------------------
        text_pdf = work / "text.pdf"
        text_pdf.write_bytes(
            _build_text_pdf(
                ["first page line one", "marker %s on page two" % marker, "third page"]
            )
        )
        body = extract(str(text_pdf))
        assert body.count(marker) == 1, "marker must appear exactly once, got %r" % body
        assert "first page line one" in body, "page 1 text missing: %r" % body
        assert "--- Page 2 ---" in body, "page separator missing: %r" % body
        assert "--- Page 3 ---" in body, "page 3 separator missing: %r" % body
        assert body.index("first page line one") < body.index(marker) < body.index(
            "third page"
        ), "page order not preserved: %r" % body
        assert "--- Page 1 ---" not in body, "separator must only sit BETWEEN pages"
        meta = extract_meta(str(text_pdf))
        assert meta["lacksTextLayer"] is False, meta
        assert meta["pages"] == 3, meta
        assert meta["textChars"] > 0 and meta["encrypted"] is False, meta
        print("ok  text layer: marker found, pages=3, lacksTextLayer=False")

        # --- 2) 无文字层（模拟扫描件）：只有图，没有文本对象 ------------------------
        # Pillow 把文字画成**像素**，PDF 里因此不存在任何字体/文本对象 —— 正是扫描件形态。
        from PIL import Image, ImageDraw

        scanned_pdf = work / "scanned.pdf"
        image = Image.new("RGB", (1240, 1754), "white")
        draw = ImageDraw.Draw(image)
        draw.text((80, 120), "SCANNED PAGE - pixels only, no text layer", fill="black")
        image.save(str(scanned_pdf), "PDF", resolution=150.0)

        assert extract(str(scanned_pdf)).strip() == "", "image-only PDF must yield no text"
        meta = extract_meta(str(scanned_pdf))
        assert meta["lacksTextLayer"] is True, meta
        assert meta["pages"] == 1 and meta["textChars"] == 0, meta
        print("ok  no text layer: lacksTextLayer=True, textChars=0, pages=1")

        # --- 2b) 扫描件只留下"每页一个页码"：绝对字符数够，但每页都稀疏 → 仍需 OCR ---
        paged_scan = work / "scanned-with-page-numbers.pdf"
        paged_scan.write_bytes(_build_text_pdf(["P%02d" % i for i in range(1, 13)]))
        meta = extract_meta(str(paged_scan))
        assert meta["pages"] == 12 and meta["textChars"] < SPARSE_TOTAL_CEILING, meta
        assert meta["lacksTextLayer"] is True, meta
        print("ok  page-number-only scan: lacksTextLayer=True (pages=12, textChars=%d)"
              % meta["textChars"])

        # --- 2c) 反过来：一页只有一行真文字（短文档）不能被误判成扫描件 -------------
        short_pdf = work / "short-real.pdf"
        short_pdf.write_bytes(_build_text_pdf(["invoice 2026-12 total 1234.56 CNY"]))
        meta = extract_meta(str(short_pdf))
        assert meta["lacksTextLayer"] is False, meta
        print("ok  short real one-pager: lacksTextLayer=False (textChars=%d)"
              % meta["textChars"])

        # --- 3) 加密：不崩、extract 空串、meta.encrypted=True -----------------------
        from pypdf import PdfReader, PdfWriter

        locked_pdf = work / "locked.pdf"
        writer = PdfWriter(clone_from=PdfReader(str(text_pdf)))
        writer.encrypt("s3cret")
        with open(str(locked_pdf), "wb") as handle:
            writer.write(handle)

        assert extract(str(locked_pdf)) == "", "encrypted PDF must extract to empty string"
        meta = extract_meta(str(locked_pdf))
        assert meta["encrypted"] is True and meta["locked"] is True, meta
        assert meta["lacksTextLayer"] is False, meta
        print("ok  encrypted: no crash, extract='', encrypted=True, locked=True")

        # --- 4) 2 MiB 截断：真造一份超限 PDF，不靠改常量 ---------------------------
        # 80 页 × 60 行 × ~486 字符 ≈ 2.33M 字符（> 2 MiB），确保真触发上限而不是靠改常量。
        big_lines = ["L%05d " % i + "x" * 480 for i in range(60)]
        big_pdf = work / "big.pdf"
        big_pdf.write_bytes(_build_text_pdf(["\n".join(big_lines)] * 80))
        body = extract(str(big_pdf))
        assert len(body.encode("utf-8")) <= MAX_TEXT_BYTES + len(TRUNCATION_MARK), (
            "truncated payload exceeds cap: %d bytes" % len(body.encode("utf-8"))
        )
        assert body.endswith("[truncated]"), "missing truncation marker at tail"
        meta = extract_meta(str(big_pdf))
        assert meta["truncated"] is True, meta
        print(
            "ok  truncation: returned %d bytes, marker present, meta.truncated=True"
            % len(body.encode("utf-8"))
        )

        # --- 5) 非 PDF：必须抛（这是唯一允许抛的输入） ------------------------------
        junk = work / "junk.pdf"
        junk.write_bytes(b"this is definitely not a pdf at all\n")
        try:
            extract(str(junk))
        except PdfExtractorError:
            pass
        else:
            raise AssertionError("non-PDF input must raise")
        try:
            extract_meta(str(junk))
        except PdfExtractorError:
            pass
        else:
            raise AssertionError("non-PDF input must raise from extract_meta")
        print("ok  non-PDF: raises PdfExtractorError from both entry points")

        print("OK")
    finally:
        shutil.rmtree(str(work), ignore_errors=True)


if __name__ == "__main__":
    _selftest()
