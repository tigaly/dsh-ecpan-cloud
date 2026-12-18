#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""文档正文提取桥：一个文件，按扩展名分派到 `scripts/extract/<name>.py`。

## 为什么需要一层桥，而不是在 Node 里直接解析

本包运行时**零依赖**（`scripts/check.mjs` 硬断言 `dependencies === undefined`），而
docx/pptx/xlsx/pdf 都是压缩容器或带 xref 的二进制结构，不用库去解只能得到乱码 —— 而把
乱码写进全文索引比什么都不做更糟：它会给出"命中了某份文档"的假证据。所以这些格式统一交给
**外部 Python 提取器**：本机 bundled Python 已装 python-docx / python-pptx / openpyxl /
pypdf / Pillow，够用且不需要联网。

## 契约（`scripts/extract/*.py` 每个模块）

```python
EXTENSIONS = ("docx", "pptx")     # 小写扩展名元组，桥用它分派
def extract(path: str) -> str:    # 纯文本；失败抛异常；不得向 stdout 打印
def extract_meta(path: str) -> dict   # 可选：至少 {"lacksTextLayer": bool} 之类
```

模块**自动发现**：目录里所有 `.py`（跳过 `_` 开头）都会被导入并读 `EXTENSIONS`。这样新增
一种格式只需加一个文件，不必改这个桥，也就不存在两个人同时改同一处的问题。

## 输出协议

stdout **只有一行 JSON**，绝不夹带正文里的换行或编码问题：

    {"ok": true,  "text": "...", "meta": {...}, "extractor": "ooxml", "truncated": false}
    {"ok": false, "code": "UNSUPPORTED_EXTENSION", "reason": "..."}

`--meta` 只取元数据（不返回正文），给"扫描件识别"这类判断用。

## 边界

- 单份正文上限 2 MiB（超出截断并在 `truncated` 里说真话，而不是失败）；
- 任何异常都收敛成 `ok:false` + 稳定 code，**不把 traceback 的路径回给宿主**；
- 不联网、不写文件（除临时解压目录，交给各模块自己处理）。
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import traceback

MAX_TEXT_BYTES = 2 * 1024 * 1024

# 输出编码必须钉死成 UTF-8：Windows 上 Python 默认跟随控制台的 ANSI 代码页（本机是 GBK），
# 而正文里一个 `◀`（U+25C0）或 Wingdings 的 U+F0B7 就会让 `json.dumps` 抛
# `UnicodeEncodeError`，整份文档被记成"提取器失败"。宿主侧也会传 `-X utf8` 与
# `PYTHONIOENCODING`，这一层是解释器参数被吞掉时的兜底。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - 老解释器没有 reconfigure 就算了
        pass
HERE = os.path.dirname(os.path.abspath(__file__))
MODULES_DIR = os.path.join(HERE, "extract")


class BridgeError(Exception):
    def __init__(self, code: str, reason: str = "") -> None:
        super().__init__(reason or code)
        self.code = code
        self.reason = reason or code


def discover() -> dict:
    """extension -> module. 导入失败不致命：坏掉的那个格式当作不支持。"""
    table = {}
    if not os.path.isdir(MODULES_DIR):
        return table
    for entry in sorted(os.listdir(MODULES_DIR)):
        if not entry.endswith(".py") or entry.startswith("_"):
            continue
        name = entry[:-3]
        path = os.path.join(MODULES_DIR, entry)
        try:
            spec = importlib.util.spec_from_file_location(f"kb_extract_{name}", path)
            if spec is None or spec.loader is None:
                continue
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        except Exception:  # noqa: BLE001 - 一个格式坏了不能拖垮其它格式
            continue
        extensions = getattr(module, "EXTENSIONS", ())
        if not isinstance(extensions, (tuple, list)):
            continue
        for extension in extensions:
            if isinstance(extension, str) and extension:
                table[extension.lower().lstrip(".")] = module
    return table


def extension_of(path: str) -> str:
    base = os.path.basename(path)
    if "." not in base:
        return ""
    return base.rsplit(".", 1)[1].lower()


def run(argv: list) -> int:
    if "--list" in argv:
        table = discover()
        payload = {"ok": True, "extensions": sorted(table), "modules": len({id(m) for m in table.values()})}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 0

    want_meta = "--meta" in argv
    paths = [a for a in argv if not a.startswith("--")]
    if len(paths) != 1:
        raise BridgeError("INVALID_ARGUMENT", "usage: extract-document.py <path> [--meta] [--list]")
    path = paths[0]
    if not os.path.isfile(path):
        raise BridgeError("FILE_NOT_FOUND", "the artifact path does not exist")

    extension = extension_of(path)
    table = discover()
    module = table.get(extension)
    if module is None:
        raise BridgeError("UNSUPPORTED_EXTENSION", f"no extractor module admits .{extension or '(none)'}")

    meta = None
    meta_fn = getattr(module, "extract_meta", None)
    if callable(meta_fn):
        try:
            meta = meta_fn(path)
        except Exception:  # noqa: BLE001 - 元数据是附加信息，拿不到不影响正文
            meta = None
    if want_meta:
        payload = {"ok": True, "text": "", "meta": meta if isinstance(meta, dict) else {},
                   "extractor": module.__name__, "truncated": False}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 0

    text = module.extract(path)
    if text is None:
        text = ""
    if not isinstance(text, str):
        raise BridgeError("EXTRACTOR_CONTRACT", "extract() must return str")

    # 扫描件兜底：PDF 有页面但没有文字层时，正文提取会得到空串。此时不算"这份文件没有
    # 内容"，而是"这份文件要先转成图再 OCR"。约定：任何模块都可以提供
    # `extract_pdf(path) -> str` 来承担这个角色（目前是 image.py 的 Windows 原生 OCR），
    # 桥只在**正文确实为空**时才调用它——否则每份 PDF 都会被白白 OCR 一遍。
    ocr_attempted = False
    if text.strip() == "" and extension == "pdf":
        for candidate in table.values():
            fallback = getattr(candidate, "extract_pdf", None)
            if callable(fallback) and candidate is not module:
                ocr_attempted = True
                try:
                    recovered = fallback(path)
                except Exception:  # noqa: BLE001 - OCR 失败不能把"空正文"变成"提取失败"
                    recovered = ""
                if isinstance(recovered, str) and recovered.strip() != "":
                    text = recovered
                    meta = dict(meta or {})
                    meta["ocrFallback"] = candidate.__name__
                    break
        if ocr_attempted and (not isinstance(meta, dict) or "ocrFallback" not in meta):
            meta = dict(meta or {})
            meta["ocrFallbackAttempted"] = True

    truncated = False
    raw = text.encode("utf-8", "replace")
    if len(raw) > MAX_TEXT_BYTES:
        # 截断而不是拒绝：一份 20 MiB 的规范文档前 2 MiB 里仍然有要搜的词。
        text = raw[:MAX_TEXT_BYTES].decode("utf-8", "ignore")
        truncated = True
    # 模块自己也可能截断（例如 ooxml 在 2 MiB 处收尾并附 `[truncated]`）。它自己截了，
    # 桥却报 `truncated: false` 就是在撒谎——调用方据此把"半份正文"当成完整正文。
    if text.endswith("[truncated]"):
        truncated = True
    payload = {
        "ok": True,
        "text": text,
        "meta": meta if isinstance(meta, dict) else {},
        "extractor": module.__name__,
        "truncated": truncated,
    }
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    return 0


def main() -> int:
    try:
        return run(sys.argv[1:])
    except BridgeError as error:
        sys.stdout.write(json.dumps({"ok": False, "code": error.code, "reason": error.reason},
                                    ensure_ascii=False) + "\n")
        return 1
    except Exception:  # noqa: BLE001 - 收敛成具名失败，不把 traceback 回给宿主
        last = traceback.format_exc().strip().splitlines()[-1][:200]
        sys.stdout.write(json.dumps({"ok": False, "code": "EXTRACTOR_FAILED", "reason": last},
                                    ensure_ascii=False) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
