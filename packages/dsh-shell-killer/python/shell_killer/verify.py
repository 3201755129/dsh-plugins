from __future__ import annotations

import hashlib
import zipfile
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.paragraph import Paragraph

from . import ooxml
from .writer import FONT, GREEN


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _is_generated(p: Paragraph) -> bool:
    if not p.text.startswith("%let ") or not p.runs:
        return False
    return all(
        r.italic is True
        and r.font.color is not None
        and r.font.color.rgb is not None
        and str(r.font.color.rgb) == GREEN
        and r.font.size is not None
        and r.font.size.pt == 10.0
        and r.font.name == FONT
        for r in p.runs
    )


def _pure_page_break(p: Paragraph) -> bool:
    """An empty paragraph whose only purpose is a manual page break."""

    if ooxml.paragraph_text(p._p).strip():
        return False
    names = [ooxml.local_name(x.tag) for x in p._p.iter()]
    return "br" in names and not any(x in names for x in ("t", "drawing", "pict"))


def _signature(block):
    if isinstance(block, Paragraph):
        return ("p", ooxml.paragraph_text(block._p))
    table: Table = block
    rows = []
    for tr in table._tbl.tr_lst:
        rows.append(tuple((ooxml.tc_grid_span(tc), ooxml.cell_text(tc)) for tc in tr.tc_lst))
    return ("tbl", tuple(rows))


def _style_errors(p: Paragraph) -> list[str]:
    errors: list[str] = []
    for r in p.runs:
        rpr = r._r.rPr
        if rpr is None:
            errors.append("run 缺少 rPr")
            continue
        if rpr.find(qn("w:i")) is None:
            errors.append("run 不是斜体")
        color = rpr.find(qn("w:color"))
        if color is None or color.get(qn("w:val")) != GREEN:
            errors.append("run 颜色不是 00B050")
        sz = rpr.find(qn("w:sz"))
        if sz is None or sz.get(qn("w:val")) != "20":
            errors.append("run 不是 10 pt")
        fonts = rpr.find(qn("w:rFonts"))
        if fonts is None:
            errors.append("run 缺少字体")
        else:
            for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
                if fonts.get(qn("w:" + attr)) != FONT:
                    errors.append(f"run 字体 {attr} 不是宋体")
    return errors


def verify_output(source: str | Path, output: str | Path, items) -> dict:
    """Validate generated copy against source and the planned macros."""

    source = Path(source)
    output = Path(output)
    errors: list[str] = []
    checks: dict[str, bool] = {}

    with zipfile.ZipFile(source) as a, zipfile.ZipFile(output) as b:
        names_a = a.namelist()
        names_b = b.namelist()
        changed = [n for n in names_a if n in names_b and a.read(n) != b.read(n)]
        changed += [n for n in names_b if n not in names_a]
        removed = [n for n in names_a if n not in names_b]
        checks["zip_valid"] = b.testzip() is None
        checks["only_document_xml_changed"] = changed == ["word/document.xml"] and not removed
        if not checks["zip_valid"]:
            errors.append("生成的 docx ZIP 校验失败")
        if not checks["only_document_xml_changed"]:
            errors.append(f"包内被改动/增删的部件不只有 document.xml：changed={changed}, removed={removed}")

    d_out = Document(output)
    blocks_out = ooxml.document_blocks(d_out)
    generated = [b for b in blocks_out if isinstance(b, Paragraph) and _is_generated(b)]
    expected = [line for t in items for line in t.macros]
    got = [p.text for p in generated]
    checks["macro_count"] = len(got) == len(expected)
    checks["macro_text_order"] = got == expected
    if not checks["macro_count"]:
        errors.append(f"生成宏段落数 {len(got)} != 预期 {len(expected)}")
    if got != expected:
        for i, (x, y) in enumerate(zip(got, expected), 1):
            if x != y:
                errors.append(f"第 {i} 条宏文本不一致")
                break
        if len(got) != len(expected):
            pass
    style_messages: list[str] = []
    for p in generated:
        style_messages.extend(_style_errors(p))
    checks["green_italic_10pt_simSun"] = not style_messages
    if style_messages:
        errors.extend(sorted(set(style_messages))[:10])

    # Remove generated paragraphs and (for the page-break relocation case)
    # pure page-break paragraphs, then compare every original block.
    orig_blocks = ooxml.document_blocks(Document(source))
    sig_orig = [_signature(b) for b in orig_blocks if not (isinstance(b, Paragraph) and _pure_page_break(b))]
    sig_out = [
        _signature(b)
        for b in blocks_out
        if not (isinstance(b, Paragraph) and (_is_generated(b) or _pure_page_break(b)))
    ]
    checks["original_blocks_unchanged"] = sig_orig == sig_out
    if sig_orig != sig_out:
        errors.append(f"剔除新增段后，原稿块序列不一致：原 {len(sig_orig)}，新 {len(sig_out)}")

    return {
        "ok": not errors,
        "checks": checks,
        "errors": errors,
        "source_sha256": sha256_file(source),
        "output_sha256": sha256_file(output),
        "generated_paragraphs": len(got),
    }
