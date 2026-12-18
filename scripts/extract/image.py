"""Offline image OCR for the knowledge-base bridge (Windows, no new packages).

Contract
--------
``extract(path) -> str`` handles ordinary raster images. ``extract_pdf(path)``
OCRs *raster images embedded in PDF pages* for the PDF owner to combine with its
text-layer result. The bridge discovers only ``EXTENSIONS``; it deliberately does
not route every PDF here, because born-digital text is more accurate than OCR.

Why Windows.Media.Ocr through Windows PowerShell 5
--------------------------------------------------
The package has zero npm runtime dependencies and the bundled Python has no OCR
engine. Windows 10/11 already supplies ``Windows.Media.Ocr`` and, on the target
machine, the offline ``zh-Hans-CN`` recognizer. Loading the WinRT type from pwsh 7
fails, but Windows PowerShell 5 projects it correctly; spawning that executable
is therefore intentional, not an outdated fallback. No model, installer, network
request, Node package or pip package is needed.

Security and limits
-------------------
* Pillow decodes the input and writes a fresh RGB PNG in an isolated temporary
  directory. WinRT only ever opens that PNG, never the original active content.
* One image may use at most 40 MP and 9000 px on either side (the local engine's
  reported maximum is 10000). Larger images are downscaled with Lanczos; this
  preserves the whole image but can hurt very small print, which is a known OCR
  quality limit rather than silent success.
* Calls have a shared wall-clock deadline. Text is capped at 2 MiB and ends in
  ``[truncated]`` when incomplete. Missing/corrupt images and unavailable OCR
  raise; a genuinely blank image returns an empty string.
* Windows PowerShell writes one UTF-8 JSON object. This module never prints in
  ``extract``/``extract_pdf``; only the explicit self-test prints ``OK``.

CJK search normalization
------------------------
Both Windows OCR and Tesseract often emit ``云 空 间`` instead of ``云空间``.
The JS index forms Chinese bigrams only across adjacent Han characters, so OCR
spaces would make every two-character query fail. Only horizontal whitespace
*between two Han characters* is removed; Latin text and line breaks are kept.

Not covered
-----------
PDF pages made solely of vector outlines have neither text nor embedded raster
images and need a renderer (not bundled). TIFF/WebP support comes from Pillow;
animated images use their first frame. These boundaries raise or are documented
rather than pretending every visual format can be recognized.
"""

from __future__ import annotations

import io
import json
import math
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path

__all__ = ["extract", "extract_pdf", "EXTENSIONS"]

EXTENSIONS = ("png", "jpg", "jpeg", "bmp", "gif", "tif", "tiff", "webp")
MAX_TEXT_BYTES = 2 * 1024 * 1024
MAX_SOURCE_PIXELS = 200_000_000
MAX_IMAGE_PIXELS = 40_000_000
MAX_IMAGE_DIMENSION = 9000
MAX_PDF_PAGES = 500
MAX_PDF_IMAGES = 100
OCR_DEADLINE_SECONDS = 55
_TEMP_ROOT = os.environ.get("KB_EXTRACT_TEMP_ROOT", r"N:\pi-tmp")
_TRUNCATED = "\n[truncated]"
_HAN_SPACE = re.compile(
    r"(?<=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[ \t]+"
    r"(?=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])"
)

# Kept as a constant so extract() itself never needs to create a source file.
# The generic AsTask reflection is the Windows PowerShell 5 WinRT await pattern.
_PS_SCRIPT = r"""
param([Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]
function Await-WinRt($Operation, $ResultType) {
  $methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1
  }
  $method = $methods[0].MakeGenericMethod($ResultType)
  $task = $method.Invoke($null, @($Operation))
  $task.Wait()
  return $task.Result
}
try {
  $engine = $null
  $chosen = $null
  $languages = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  foreach ($tag in @('zh-Hans-CN', 'zh-Hans', 'en-US', 'en')) {
    $language = $languages | Where-Object { $_.LanguageTag -eq $tag } | Select-Object -First 1
    if ($null -ne $language) {
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
      if ($null -ne $engine) { $chosen = $language.LanguageTag; break }
    }
  }
  if ($null -eq $engine -and $languages.Count -gt 0) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($languages[0])
    if ($null -ne $engine) { $chosen = $languages[0].LanguageTag }
  }
  if ($null -eq $engine) { throw 'No offline OCR recognizer is installed' }
  $file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @($result.Lines | ForEach-Object { $_.Text })
  [pscustomobject]@{
    ok = $true
    lines = $lines
    language = $chosen
    angle = $result.TextAngle
    maxImageDimension = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  } | ConvertTo-Json -Compress -Depth 3
} catch {
  [pscustomobject]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
  exit 2
}
"""


def _powershell() -> str:
    if os.name != "nt":
        raise RuntimeError("Windows.Media.Ocr requires Windows")
    root = os.environ.get("SystemRoot", r"C:\Windows")
    candidate = Path(root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    return str(candidate) if candidate.is_file() else "powershell.exe"


def _prepare_png(source, directory: str) -> str:
    """Decode with Pillow, bound pixels, and write a benign RGB PNG."""
    from PIL import Image

    with Image.open(source) as opened:
        width, height = opened.size
        if width < 1 or height < 1:
            raise ValueError("image has no pixels")
        if width * height > MAX_SOURCE_PIXELS:
            raise ValueError("image exceeds the 200 MP source safety limit")
        scale = min(
            1.0,
            MAX_IMAGE_DIMENSION / width,
            MAX_IMAGE_DIMENSION / height,
            math.sqrt(MAX_IMAGE_PIXELS / (width * height)),
        )
        target_size = (
            max(1, int(width * scale)),
            max(1, int(height * scale)),
        )
        # JPEG and some other decoders can reduce work during decoding itself.
        opened.draft("RGBA", target_size)
        opened.seek(0)  # animated GIF/WebP: explicit first-frame policy
        image = opened
        if scale < 1.0:
            image = image.resize(
                target_size,
                Image.Resampling.LANCZOS,
            )
        image = image.convert("RGBA")
        background = Image.new("RGB", image.size, "white")
        background.paste(image, mask=image.getchannel("A"))
        target = os.path.join(directory, "ocr-input.png")
        background.save(target, format="PNG")
        return target


def _ocr_png(script: str, path: str, timeout_seconds: float) -> list[str]:
    timeout_seconds = max(1.0, timeout_seconds)
    completed = subprocess.run(
        [
            _powershell(),
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script,
            "-Path",
            path,
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_seconds,
        check=False,
    )
    lines = [line for line in completed.stdout.splitlines() if line.strip()]
    if not lines:
        detail = completed.stderr.strip().splitlines()
        raise RuntimeError(f"Windows OCR returned no result: {detail[-1] if detail else completed.returncode}")
    try:
        payload = json.loads(lines[-1])
    except json.JSONDecodeError as error:
        raise RuntimeError("Windows OCR returned malformed JSON") from error
    if payload.get("ok") is not True:
        raise RuntimeError(f"Windows OCR failed: {payload.get('error', 'unknown error')}")
    recognized = payload.get("lines", [])
    if isinstance(recognized, str):
        recognized = [recognized]
    return [str(line) for line in recognized]


def _normalize(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _HAN_SPACE.sub("", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _cap(text: str, truncated: bool = False) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= MAX_TEXT_BYTES and not truncated:
        return text
    marker = _TRUNCATED.encode("utf-8")
    prefix = raw[: MAX_TEXT_BYTES - len(marker)].decode("utf-8", "ignore").rstrip()
    return prefix + _TRUNCATED


def _ocr_sources(sources, deadline: float, truncated: bool = False) -> str:
    blocks: list[str] = []
    with tempfile.TemporaryDirectory(prefix="kb-image-ocr-", dir=_TEMP_ROOT) as directory:
        script = os.path.join(directory, "ocr.ps1")
        with open(script, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(_PS_SCRIPT)
        for label, source in sources:
            if time.monotonic() >= deadline:
                truncated = True
                break
            prepared = _prepare_png(source, directory)
            recognized = _ocr_png(script, prepared, deadline - time.monotonic())
            text = _normalize("\n".join(recognized))
            if label and text:
                blocks.append(label)
            if text:
                blocks.append(text)
            candidate = _cap("\n".join(blocks))
            if candidate.endswith("[truncated]"):
                return candidate
    return _cap("\n".join(blocks), truncated)


def extract(path: str) -> str:
    """OCR one raster image and return searchable plain text."""
    return _ocr_sources([("", path)], time.monotonic() + OCR_DEADLINE_SECONDS)


def extract_pdf(path: str) -> str:
    """OCR raster images embedded in PDF pages, in page order.

    This is an explicit helper for the PDF module/bridge, not a claim that every
    PDF should bypass its text layer. Pages without embedded raster images are
    skipped. At most 100 images are attempted under the same 55-second deadline.
    """
    from pypdf import PdfReader

    reader = PdfReader(path)
    sources = []
    truncated = False
    for page_number, page in enumerate(reader.pages, 1):
        if page_number > MAX_PDF_PAGES:
            truncated = True
            break
        for image in page.images:
            if len(sources) >= MAX_PDF_IMAGES:
                truncated = True
                break
            sources.append((f"--- Page {page_number} OCR ---", io.BytesIO(image.data)))
        if truncated:
            break
    return _ocr_sources(sources, time.monotonic() + OCR_DEADLINE_SECONDS, truncated)


def _selftest() -> None:
    from PIL import Image, ImageDraw, ImageFont
    from pypdf import PdfWriter

    with tempfile.TemporaryDirectory(prefix="kb-image-selftest-", dir=_TEMP_ROOT) as directory:
        base = Image.new("RGB", (1400, 500), "white")
        draw = ImageDraw.Draw(base)
        font_path = r"C:\Windows\Fonts\msyh.ttc"
        font = ImageFont.truetype(font_path, 42)
        latin = ImageFont.truetype(font_path, 30)
        draw.text((60, 60), "云空间知识库验收：鲸群检索", fill="black", font=font)
        draw.text((60, 170), "第二行独特词：离线冬至", fill="black", font=font)
        draw.text((60, 280), "LOCAL-OCR-7429", fill="black", font=latin)

        expected = ("鲸群检索", "离线冬至", "LOCAL-OCR-7429")
        for extension in EXTENSIONS:
            path = os.path.join(directory, f"fixture.{extension}")
            base.save(path, format={"jpg": "JPEG", "tif": "TIFF"}.get(extension, extension.upper()))
            text = extract(path)
            for marker in expected:
                assert marker in text, (extension, marker, text)
            assert not text.endswith("[truncated]")

        pdf_path = os.path.join(directory, "scan.pdf")
        base.save(pdf_path, "PDF", resolution=150.0)
        pdf_text = extract_pdf(pdf_path)
        for marker in expected:
            assert marker in pdf_text, ("pdf", marker, pdf_text)
        assert "--- Page 1 OCR ---" in pdf_text

        blank_path = os.path.join(directory, "blank.png")
        Image.new("RGB", (100, 100), "white").save(blank_path)
        assert extract(blank_path) == ""

        broken_path = os.path.join(directory, "broken.png")
        Path(broken_path).write_bytes(b"not an image")
        try:
            extract(broken_path)
        except Exception:
            pass
        else:
            raise AssertionError("corrupt image must raise")

        # A PDF with no embedded raster images is a documented empty OCR case.
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        empty_pdf = os.path.join(directory, "vector.pdf")
        with open(empty_pdf, "wb") as stream:
            writer.write(stream)
        assert extract_pdf(empty_pdf) == ""

        assert _cap("云" * (MAX_TEXT_BYTES + 1)).endswith("[truncated]")
        assert len(_cap("云" * (MAX_TEXT_BYTES + 1)).encode("utf-8")) <= MAX_TEXT_BYTES
        assert _normalize("云 空 间\nEnglish fallback") == "云空间\nEnglish fallback"

    print("OK")


if __name__ == "__main__":
    _selftest()
