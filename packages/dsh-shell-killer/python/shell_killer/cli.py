from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import __version__
from .extract import Extraction, extract_document
from .verify import verify_output
from .writer import save_annotated


def _write_json(path: str | Path | None, data) -> None:
    if not path:
        return
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _item_lines(ex: Extraction) -> list[str]:
    lines = []
    for t in ex.items:
        lines.append(f"{t.index:03d} [{t.kind}] {t.title}")
        for issue in t.issues:
            lines.append(f"      {issue.severity}: {issue.code}: {issue.message}")
    return lines


def cmd_inspect(args: argparse.Namespace) -> int:
    ex = extract_document(args.input, args.spec, args.label_alignment)
    report = ex.report()
    _write_json(args.json, report)
    print(json.dumps(ex.summary(), ensure_ascii=False))
    if args.full:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        for line in _item_lines(ex):
            print(line)
    return 1 if ex.summary()["errors"] else 0


def cmd_annotate(args: argparse.Namespace) -> int:
    ex = extract_document(args.input, args.spec, args.label_alignment)
    summary = ex.summary()
    if summary["errors"]:
        print(json.dumps(summary, ensure_ascii=False))
        print("存在 error，未生成输出；请先用 inspect 查看问题。", file=sys.stderr)
        _write_json(args.json, ex.report())
        return 2
    if ex.label_alignment.get("unspecified_items"):
        _write_json(args.json, ex.report())
        print(
            "纵标目对齐方式未指定：请先询问用户选择左对齐（--label-alignment left，"
            "K_TFL_LABEL 每个 COLn 标签前加 $R'\\ql '）还是居中对齐"
            "（--label-alignment center，不加对齐控制符），再重新运行 annotate。",
            file=sys.stderr,
        )
        return 2
    out = Path(args.output) if args.output else Path(args.input).with_name(Path(args.input).stem + "_annotated.docx")
    if out.exists() and not args.overwrite:
        print(f"输出已存在：{out}；如需覆盖请加 --overwrite。", file=sys.stderr)
        return 2
    save_annotated(ex.document, args.input, out, ex.items)
    report = ex.report()
    report["source"] = str(Path(args.input).resolve())
    report["output"] = str(out.resolve())
    report["validation"] = verify_output(args.input, out, ex.items)
    _write_json(args.json, report)
    print(
        json.dumps(
            {
                "summary": summary,
                "output": str(out),
                "validation_ok": report["validation"]["ok"],
            },
            ensure_ascii=False,
        )
    )
    return 0 if report["validation"]["ok"] else 3


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="shell-killer", description="给临床 TFL shell 添加绿色 SAS 宏注释")
    p.add_argument("--version", action="version", version=__version__)
    sub = p.add_subparsers(dest="command", required=True)
    ins = sub.add_parser("inspect", help="只读检查 TFL、宏内容与问题")
    ins.add_argument("input")
    ins.add_argument("--spec", help="可选的 JSON 规格覆盖文件")
    ins.add_argument("--json", help="把完整检查结果写到 JSON")
    ins.add_argument("--full", action="store_true", help="把完整 JSON 打印到屏幕")
    ins.add_argument(
        "--label-alignment",
        choices=["left", "center"],
        help="纵标目对齐方式：left=左对齐（K_TFL_LABEL 带 $R'\\ql '）；center=居中对齐（不带）。未指定时 inspect 会提示询问用户，annotate 拒绝生成。",
    )
    ins.set_defaults(func=cmd_inspect)
    ann = sub.add_parser("annotate", help="生成带绿色宏注释的新 docx")
    ann.add_argument("input")
    ann.add_argument("--output", "-o", help="输出路径；默认在原文件名后加 _annotated")
    ann.add_argument("--spec", help="可选的 JSON 规格覆盖文件")
    ann.add_argument("--json", help="把生成清单/审计写到 JSON")
    ann.add_argument("--overwrite", action="store_true", help="允许覆盖已存在的输出（绝不覆盖原稿）")
    ann.add_argument(
        "--label-alignment",
        choices=["left", "center"],
        help="纵标目对齐方式：left=左对齐（K_TFL_LABEL 带 $R'\\ql '）；center=居中对齐（不带）。必须由用户确认后提供。",
    )
    ann.set_defaults(func=cmd_annotate)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)
