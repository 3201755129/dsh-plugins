from __future__ import annotations

from .model import FigureSpec, Span


_NOTE_COMMA = "%nrstr(%nrstr(,))"
_NOTE_SEMICOLON = "%nrstr(;)"
_PERCENT = "${unicode 25}"
_PAR = "$R'\\par '"
# Inside the single-quoted SAS string of K_TFL_LABEL every single quote is
# doubled.  The macro value therefore resolves to $R'\ql ' before the label
# statement is compiled.
_LEFT_ALIGN_PREFIX = "$R''\\ql ''"


def _escape_text(text: str, mode: str) -> str:
    """Escape literal source text. Never run this on generated markup."""

    if mode == "note":
        out: list[str] = []
        for ch in text:
            if ch == "%":
                out.append(_PERCENT)
            elif ch == ",":
                out.append(_NOTE_COMMA)
            elif ch == ";":
                out.append(_NOTE_SEMICOLON)
            elif ch == "'":
                out.append("${unicode 39}")
            elif ch == '"':
                out.append("${unicode 34}")
            else:
                out.append(ch)
        return "".join(out)
    if mode == "label":
        # T_F labels use $R-style inline markup, but commas/semicolons stay
        # literal inside the eventual single-quoted SAS string.
        return text.replace("%", _PERCENT)
    if mode == "title":
        return text
    raise ValueError(mode)


def _wrap_span(rendered: str, span: Span) -> str:
    if span.subscript:
        rendered = "${sub " + rendered + "}"
    if span.superscript:
        rendered = "${super " + rendered + "}"
    if span.italic:
        rendered = "$R'{\\i " + rendered + "}'"
    return rendered


def _normalise_span(span: Span) -> Span:
    text = span.text.replace("\u00a0", " ").replace("\t", " ")
    return Span(text, span.italic, span.superscript, span.subscript)


def trim_line(spans: list[Span]) -> list[Span]:
    """Trim spaces at both ends without losing run-level formatting."""

    out = [_normalise_span(s) for s in spans if s.text]
    while out and not out[0].text.strip():
        out.pop(0)
    if out:
        out[0] = Span(out[0].text.lstrip(), out[0].italic, out[0].superscript, out[0].subscript)
    while out and not out[-1].text.strip():
        out.pop()
    if out:
        out[-1] = Span(out[-1].text.rstrip(), out[-1].italic, out[-1].superscript, out[-1].subscript)
    return [s for s in out if s.text]


def line_text(spans: list[Span]) -> str:
    return "".join(s.text for s in spans)


def _render_line(spans: list[Span], mode: str) -> str:
    parts = [_wrap_span(_escape_text(s.text, mode), s) for s in trim_line(spans)]
    return "".join(parts)


def escape_title(title: str) -> str:
    """Quote a title only when it contains a half-width comma or semicolon.

    The inner percentile is then protected by two %nrstr layers each, and
    the whole title by another two layers, as specified by the user.
    """

    normalised = " ".join(title.replace("\u00a0", " ").split())
    if "," not in normalised and ";" not in normalised:
        return normalised
    out: list[str] = []
    for ch in normalised:
        if ch == ",":
            out.append("%nrstr(%nrstr(,))")
        elif ch == ";":
            out.append("%nrstr(%nrstr(;))")
        else:
            out.append(ch)
    return "%nrstr(%nrstr(" + "".join(out) + "))"


def transform_note(lines: list[list[Span]]) -> str:
    """Render footnote lines to the macro value.

    Each subsequent line starts with a literal newline before ``$R'\\par '``
    so the generated macro paragraph stays readable in Word. The writer emits
    that newline as a line break inside the same macro paragraph.
    """

    rendered: list[str] = []
    for spans in lines:
        text = _render_line(spans, "note")
        if text:
            rendered.append(text)
    if not rendered:
        return ""
    return rendered[0] + "".join("\n" + _PAR + x for x in rendered[1:])


def transform_label(spans: list[Span]) -> str:
    """Return the content INSIDE the outer SAS quotes for one label."""

    inner = _render_line(spans, "label")
    # The final label will itself sit in a single-quoted SAS string. All
    # apostrophes, including the $R' markup's own quote, are doubled.
    return inner.replace("'", "''")


def quote_label(spans: list[Span]) -> str:
    return "'" + transform_label(spans) + "'"


def figure_cols(spec: FigureSpec) -> list[str]:
    if spec.column_override:
        return list(spec.column_override) + ["Z_TITLE", "Z_NOTE"]
    cols = ["K_F_X"]
    if spec.x_char:
        cols.append("K_F_XC")
    cols.append("K_F_Y")
    if spec.y_char:
        cols.append("K_F_YC")
    if spec.highlow:
        cols.extend(["K_F_L", "K_F_H"])
    if spec.facet:
        cols.extend(["K_F_G", "K_F_GN"])
    if spec.series:
        cols.extend(["K_F_S", "K_F_SN"])
    cols.extend(f"K_F_M{i}" for i in range(1, spec.marker_count + 1))
    cols.extend(["Z_TITLE", "Z_NOTE"])
    return cols


def figure_comment(spec: FigureSpec) -> str:
    """Line-tail explanation of the K_F_* columns for a figure."""

    if spec.column_comment:
        return "/* " + spec.column_comment + " */"
    pairs: list[tuple[str, str]] = [
        ("K_F_X", "横坐标序号" if spec.x_char else spec.x_description),
    ]
    if spec.x_char:
        pairs.append(("K_F_XC", spec.xc_description))
    pairs.append(("K_F_Y", spec.y_description))
    if spec.y_char:
        pairs.append(("K_F_YC", spec.yc_description))
    if spec.highlow:
        pairs.extend(
            [
                ("K_F_L", spec.low_description),
                ("K_F_H", spec.high_description),
            ]
        )
    if spec.facet:
        pairs.extend([("K_F_G", spec.facet_description), ("K_F_GN", spec.facet_n_description)])
    if spec.series:
        pairs.extend([("K_F_S", spec.series_description), ("K_F_SN", spec.series_n_description)])
    for i in range(1, spec.marker_count + 1):
        idx = i - 1
        desc = (
            spec.marker_descriptions[idx]
            if idx < len(spec.marker_descriptions) and spec.marker_descriptions[idx]
            else f"数据点标记文字{i}"
        )
        pairs.append((f"K_F_M{i}", desc))
    pairs.extend([("Z_TITLE", "图标题，取 k_tfl_name"), ("Z_NOTE", "图脚注，取 k_tfl_note")])
    return "/* " + "；".join(f"{name}={desc}" for name, desc in pairs) + " */"


def label_assignment(labels: list[list[Span]], alignment: str | None = None) -> str:
    parts = ["LABEL"]
    if alignment not in {None, "left", "center"}:
        raise ValueError(f"unsupported label alignment: {alignment!r}")
    for i, spans in enumerate(labels, 1):
        if alignment == "left":
            parts.append(f"COL{i}='" + _LEFT_ALIGN_PREFIX + transform_label(spans) + "'")
        else:
            parts.append(f"COL{i}={quote_label(spans)}")
    return " ".join(parts)
