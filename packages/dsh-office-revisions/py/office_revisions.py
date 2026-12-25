#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Revision-aware reader for Word .docx and Excel .xlsx files.

Signals:
  * Word  : OOXML tracked changes (w:ins, w:del, w:moveFrom, w:moveTo, *Change
            elements, cell insert/delete/merge) and explicit non-black font colours.
  * Excel : font strikethrough on the whole cell or on rich-text runs, and
            explicit non-black font colours (RGB / non-default theme / indexed).

Output: one JSON object on stdout (UTF-8).  The Node tool only presents the
report; the same script can be used standalone for verification.
"""
import argparse
import json
import os
import re
import sys
import traceback
from collections import Counter, OrderedDict

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'


def w(tag):
    return '{%s}%s' % (W, tag)


def local(el):
    try:
        return el.tag.split('}', 1)[1] if '}' in el.tag else el.tag
    except Exception:
        return ''


# --------------------------------------------------------------------------- #
# colour helpers
# --------------------------------------------------------------------------- #
def normalize_hex(value):
    """Return #RRGGBB for a 6/8 digit hex colour string (ARGB alpha ignored), else None."""
    if not isinstance(value, str):
        return None
    s = value.strip().upper().lstrip('#')
    if len(s) == 8:
        s = s[2:]
    if re.fullmatch(r'[0-9A-F]{6}', s):
        return '#' + s
    return None


def is_red_hex(hexv):
    if not hexv or not re.fullmatch(r'#[0-9A-Fa-f]{6}', hexv):
        return False
    r = int(hexv[1:3], 16)
    g = int(hexv[3:5], 16)
    b = int(hexv[5:7], 16)
    # clearly red-dominant (covers FF0000 and dark red like C00000)
    return r >= 100 and r >= 1.5 * g and r >= 1.5 * b


def excel_color(c):
    """Return None (default/black) or a small description dict for a font colour."""
    if c is None:
        return None
    typ = getattr(c, 'type', None)
    if typ == 'rgb':
        raw = getattr(c, 'rgb', None)
        hexv = normalize_hex(raw) if isinstance(raw, str) else None
        if not hexv or hexv == '#000000':
            return None
        return {'hex': hexv, 'red': is_red_hex(hexv)}
    if typ == 'theme':
        th = getattr(c, 'theme', None)
        tint = getattr(c, 'tint', 0.0) or 0.0
        # openpyxl's default text colour is theme 1 (dark1), tint 0 -> black.
        if th == 1 and abs(float(tint)) < 1e-12:
            return None
        if th is None:
            return None
        return {'theme': int(th), 'tint': float(tint), 'red': False}
    if typ == 'indexed':
        idx = getattr(c, 'indexed', None)
        if idx is None:
            return None
        try:
            from openpyxl.styles.colors import COLOR_INDEX
            raw = COLOR_INDEX[idx]
            hexv = normalize_hex(raw)
            if not hexv or hexv == '#000000':
                return None
            return {'hex': hexv, 'red': is_red_hex(hexv)}
        except Exception:
            return {'indexed': int(idx), 'red': False}
    return None


def color_label(ci):
    if not ci:
        return None
    if 'hex' in ci:
        return ci['hex']
    if 'theme' in ci:
        t = ci.get('tint', 0.0)
        return 'theme%d%s' % (ci['theme'], (', tint=%.2f' % t) if t else '')
    if 'indexed' in ci:
        return 'indexed%d' % ci['indexed']
    return 'colour'


def color_short(ci):
    if not ci:
        return None
    if 'hex' in ci:
        return ci['hex']
    if 'theme' in ci:
        return 'theme%d%s' % (ci['theme'], (', tint=%.2f' % ci.get('tint', 0.0)) if ci.get('tint') else '')
    if 'indexed' in ci:
        return 'indexed%d' % ci['indexed']
    return 'colour'


# --------------------------------------------------------------------------- #
# Word (.docx)
# --------------------------------------------------------------------------- #
WRAPPER_TYPES = {
    'ins': 'insertion',
    'del': 'deletion',
    'moveFrom': 'move_from',
    'moveTo': 'move_to',
}
CHANGE_TYPES = {
    'ins': 'insertion',
    'del': 'deletion',
    'moveFrom': 'move_from',
    'moveTo': 'move_to',
    'rPrChange': 'run_format_change',
    'pPrChange': 'paragraph_format_change',
    'tblPrChange': 'table_format_change',
    'tblGridChange': 'table_grid_change',
    'trPrChange': 'row_format_change',
    'tcPrChange': 'cell_format_change',
    'sectPrChange': 'section_format_change',
    'numberingChange': 'numbering_change',
    'cellIns': 'cell_insertion',
    'cellDel': 'cell_deletion',
    'cellMerge': 'cell_merge',
}
TEXT_TAGS = {'t', 'delText', 'instrText'}


def rev_info(el):
    """Basic revision metadata of a w:ins / w:del / *Change element."""
    tag = local(el)
    d = {'tag': tag, 'type': CHANGE_TYPES.get(tag, tag)}
    for key in ('id', 'author', 'date'):
        v = el.get(w(key))
        if v is not None:
            d[key] = v
    return d


def collect_text(el):
    """All visible run text under an element, including deleted w:delText."""
    parts = []
    for n in el.iter():
        if not isinstance(n.tag, str):
            continue
        tag = local(n)
        if tag in ('t', 'delText'):
            parts.append(n.text or '')
        elif tag == 'tab':
            parts.append('\t')
        elif tag in ('br', 'cr'):
            parts.append('\n')
        elif tag == 'noBreakHyphen':
            parts.append('-')
    return ''.join(parts)


def run_segments(run, rev_stack, out):
    """Append one normalised segment for a w:r element."""
    parts = []
    for ch in run:
        if not isinstance(ch.tag, str):
            continue
        tag = local(ch)
        if tag in ('t', 'delText'):
            parts.append(ch.text or '')
        elif tag == 'tab':
            parts.append('\t')
        elif tag in ('br', 'cr'):
            parts.append('\n')
        elif tag == 'noBreakHyphen':
            parts.append('-')
    text = ''.join(parts)
    color = None
    strike = False
    fmt = []
    rpr = run.find(w('rPr'))
    if rpr is not None:
        col = rpr.find(w('color'))
        if col is not None:
            val = col.get(w('val'))
            if val and val.lower() not in ('auto',):
                hx = normalize_hex(val)
                if hx and hx != '#000000':
                    color = hx
                elif not hx:
                    # theme-based colour: keep a marker so it is not silently lost
                    th = col.get(w('themeColor'))
                    if th:
                        color = 'theme:%s' % th
        s = rpr.find(w('strike'))
        if s is not None and (s.get(w('val')) or '1').lower() not in ('0', 'false', 'off'):
            strike = True
        f = rpr.find(w('rPrChange'))
        if f is not None:
            fi = rev_info(f)
            fmt.append(fi)
    if text or fmt or color:
        out.append({'text': text, 'rev_stack': list(rev_stack), 'color': color,
                    'strike': strike, 'format_revisions': fmt})


def walk(el, rev_stack, out):
    for ch in el:
        if not isinstance(ch.tag, str):
            continue
        tag = local(ch)
        if tag == 'r':
            run_segments(ch, rev_stack, out)
        elif tag in WRAPPER_TYPES:
            info = rev_info(ch)
            rev_stack.append(info)
            walk(ch, rev_stack, out)
            rev_stack.pop()
        elif tag in ('pPr', 'rPr', 'tblPr', 'trPr', 'tcPr', 'sectPr', 'tblGrid'):
            continue
        elif tag in TEXT_TAGS:
            continue
        else:
            walk(ch, rev_stack, out)


def color_marker(color):
    if not color:
        return None
    if color.startswith('theme:'):
        return '字体颜色%s' % color[6:]
    return ('红字' if is_red_hex(color) else '字体颜色') + color


def marked_segment(seg):
    base = seg['text']
    cm = color_marker(seg.get('color'))
    if cm is not None and base:
        base = '⟦%s：%s⟧' % (cm, base)
    if seg.get('strike') and base:
        base = '⟦删除线：%s⟧' % base
    for fr in reversed(seg.get('format_revisions', [])):
        who = ' '.join(x for x in (fr.get('author'), fr.get('date')) if x)
        base = '⟦格式修订〔%s〕：%s⟧' % (who, base)
    for rv in reversed(seg.get('rev_stack', [])):
        label = {'insertion': '新增', 'deletion': '删除', 'move_from': '移出', 'move_to': '移入'}.get(rv.get('type'), rv.get('type'))
        who = ' '.join(x for x in (rv.get('author'), rv.get('date')) if x)
        base = '⟦%s〔%s〕：%s⟧' % (label, who, base)
    return base


def read_docx(path):
    from lxml import etree

    with open(path, 'rb') as fh:
        data = fh.read()
    import io
    import zipfile
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
        xml = zf.read('word/document.xml')
    except KeyError:
        raise ValueError('not a WordprocessingML docx: word/document.xml missing')
    root = etree.fromstring(xml)

    paragraphs_el = list(root.iter(w('p')))
    index_of = {id(el): i + 1 for i, el in enumerate(paragraphs_el)}
    paragraphs = []
    for i, p in enumerate(paragraphs_el, start=1):
        segs = []
        walk(p, [], segs)
        text = ''.join(s['text'] for s in segs)
        marked = ''.join(marked_segment(s) for s in segs)
        # avoid emitting a paragraph that has neither text nor any marked signal
        has_signal = any(s.get('color') or s.get('strike') or s.get('format_revisions') or s.get('rev_stack') for s in segs)
        if text.strip() == '' and not has_signal:
            continue
        cruns = []
        for s in segs:
            if s.get('color') and s.get('text'):
                cruns.append({'text': s['text'], 'color': s['color'], 'red': is_red_hex(s['color']) if s['color'].startswith('#') else False,
                              'strike': bool(s.get('strike'))})
        paragraphs.append({'index': i, 'in_table': any(local(a) == 'tbl' for a in p.iterancestors()),
                           'text': text, 'marked_text': marked, 'color_runs': cruns})

    # All revision elements in document order (includes paragraph-mark revisions in pPr and rPrChange).
    events = []
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        tag = local(el)
        if tag not in CHANGE_TYPES:
            continue
        info = rev_info(el)
        info['text'] = collect_text(el)
        p = next((a for a in el.iterancestors() if local(a) == 'p'), None)
        if p is not None:
            info['paragraph'] = index_of.get(id(p))
            info['in_table'] = any(local(a) == 'tbl' for a in p.iterancestors())
        # paragraph mark revision inside pPr/rPr?
        if tag in ('ins', 'del'):
            anc = [local(a) for a in el.iterancestors()]
            if 'pPr' in anc and 'rPr' in anc:
                info['scope'] = 'paragraph_mark'
        events.append(info)

    counts = Counter(e['type'] for e in events)
    by_tag = Counter(e['tag'] for e in events)
    color_runs_all = [dict(c, paragraph=p['index']) for p in paragraphs for c in p['color_runs']]
    red_runs = sum(1 for c in color_runs_all if c.get('red'))
    summary = {
        'paragraphs': len(paragraphs),
        'has_revision_marks': bool(events or color_runs_all),
        'tracked_changes': len(events),
        'insertions': counts.get('insertion', 0),
        'deletions': counts.get('deletion', 0),
        'moves': counts.get('move_from', 0) + counts.get('move_to', 0),
        'format_changes': sum(v for k, v in counts.items() if 'format' in k or k in ('table_grid_change', 'numbering_change', 'cell_merge')),
        'other_changes': sum(v for k, v in counts.items() if k not in ('insertion', 'deletion', 'move_from', 'move_to') and 'format' not in k and k not in ('table_grid_change', 'numbering_change', 'cell_merge')),
        'by_tag': dict(by_tag),
        'colored_font_runs': len(color_runs_all),
        'red_font_runs': red_runs,
    }

    # ---------------- report ----------------
    base = os.path.basename(path)
    lines = []
    lines.append('Word revision-aware read — %s' % base)
    lines.append('Summary: %d paragraph(s) shown; tracked-change elements: %d (insertion %d, deletion %d, move %d, format/other %d); explicit non-black font-colour runs: %d (red-dominant %d).' % (
        summary['paragraphs'], summary['tracked_changes'], summary['insertions'], summary['deletions'], summary['moves'],
        summary['format_changes'] + summary['other_changes'], summary['colored_font_runs'], summary['red_font_runs']))
    lines.append('Legend: ⟦新增〔author date〕：text⟧ = w:ins; ⟦删除〔...〕：text⟧ = w:del (deleted text is w:delText); 移入/移出 = moveTo/moveFrom; ⟦格式修订〔...〕⟧ = rPrChange; ⟦红字#RRGGBB：text⟧ / ⟦字体颜色#RRGGBB：text⟧ / ⟦字体颜色theme:...⟧ = explicit font colour on a run.')
    lines.append('')
    lines.append('Text with marks:')
    if not paragraphs:
        lines.append('(no paragraphs)')
    for p in paragraphs:
        loc = 'table' if p['in_table'] else 'body'
        lines.append('[P%d %s] %s' % (p['index'], loc, p['marked_text']))
    lines.append('')
    lines.append('Tracked-change records (document order):')
    if not events:
        lines.append('(none)')
    for e in events:
        bits = [e['tag'], e.get('author'), e.get('date'), 'paragraph=%s' % e.get('paragraph', '?')]
        if e.get('scope'):
            bits.append('scope=%s' % e['scope'])
        lines.append('- %s | text=%s' % (' | '.join(str(b) for b in bits if b), json.dumps(e.get('text', ''), ensure_ascii=False)))
    lines.append('')
    lines.append('Font-colour runs (explicit non-black; red-dominant flagged separately):')
    if not color_runs_all:
        lines.append('(none)')
    for c in color_runs_all:
        lines.append('- paragraph=%s | colour=%s%s | strike=%s | text=%s' % (c['paragraph'], c['color'], ' (red)' if c.get('red') else '', c.get('strike'), json.dumps(c['text'], ensure_ascii=False)))
    report = '\n'.join(lines)
    return {'ok': True, 'kind': 'docx', 'path': path, 'summary': summary, 'report': report,
            'paragraphs': paragraphs, 'revisions': events, 'colored_runs': color_runs_all}


# --------------------------------------------------------------------------- #
# Excel (.xlsx)
# --------------------------------------------------------------------------- #
def rich_text_parts(value):
    """Return list of (text, strike, color_info) for a CellRichText, or None."""
    try:
        from openpyxl.cell.rich_text import CellRichText, TextBlock
    except Exception:
        return None
    if not isinstance(value, CellRichText):
        return None
    out = []
    for part in value:
        if isinstance(part, TextBlock):
            f = part.font
            st = None if f is None else getattr(f, 'strike', None)
            col = None if f is None else getattr(f, 'color', None)
            out.append((part.text, st, col))
        else:
            out.append((str(part), None, None))
    return out


def read_xlsx(path, sheets_filter=None):
    from openpyxl import load_workbook

    wb = load_workbook(path, data_only=False, rich_text=True, keep_links=False)
    try:
        sheet_names = list(wb.sheetnames)
        if sheets_filter:
            missing = [s for s in sheets_filter if s not in sheet_names]
            if missing:
                raise ValueError('worksheet not found: %s (available: %s)' % (', '.join(missing), ', '.join(sheet_names)))
            selected = [s for s in sheet_names if s in sheets_filter]  # workbook order
        else:
            selected = sheet_names

        sheets = []
        totals = Counter()
        for name in selected:
            ws = wb[name]
            flagged = []
            scanned = 0
            cells = getattr(ws, '_cells', None)
            values = list(cells.values()) if cells is not None else [c for row in ws.iter_rows() for c in row]
            values.sort(key=lambda c: (c.row, c.column))
            for cell in values:
                v = cell.value
                if v is None:
                    continue
                scanned += 1
                font = cell.font
                cell_strike = bool(getattr(font, 'strike', None))
                cell_color = excel_color(getattr(font, 'color', None))

                parts = rich_text_parts(v)
                if parts is not None:
                    runs = []
                    effs = []
                    for text, st, col in parts:
                        eff_strike = cell_strike if st is None else bool(st)
                        eff_color = cell_color if col is None else excel_color(col)
                        effs.append(eff_color)
                        runs.append({'text': text, 'strike': eff_strike, 'color': color_short(eff_color)})
                    any_strike = any(r['strike'] for r in runs)
                    any_color = any(r['color'] for r in runs)
                    any_red = any((ci or {}).get('red') for ci in effs)
                    if not any_strike and not any_color:
                        continue
                    # display with per-run markers
                    disp = []
                    for text, st, col in parts:
                        eff_color = cell_color if col is None else excel_color(col)
                        base = text
                        if eff_color:
                            base = '⟦%s：%s⟧' % (('红字' if eff_color.get('red') else '字体颜色') + color_short(eff_color), base)
                        if st or (st is None and cell_strike):
                            base = '⟦删除线：%s⟧' % base
                        disp.append(base)
                    plain = ''.join(r['text'] for r in runs)
                    signals = []
                    if any_strike:
                        signals.append('strike')
                    if any_color:
                        signals.append('font_color')
                        if any_red:
                            signals.append('red_font')
                    entry = {'coord': cell.coordinate, 'row': cell.row, 'col': cell.column, 'value': plain,
                             'signals': signals, 'strike': any_strike, 'red': bool(any_red),
                             'color': next((r['color'] for r in runs if r['color']), None), 'rich': True,
                             'runs': runs, 'marked': ''.join(disp)}
                    flagged.append(entry)
                else:
                    plain = str(v)
                    if not cell_strike and not cell_color:
                        continue
                    signals = []
                    if cell_strike:
                        signals.append('strike')
                    if cell_color:
                        signals.append('font_color')
                        if cell_color.get('red'):
                            signals.append('red_font')
                    base = plain
                    if cell_color:
                        base = '⟦%s：%s⟧' % (('红字' if cell_color.get('red') else '字体颜色') + color_short(cell_color), base)
                    if cell_strike:
                        base = '⟦删除线：%s⟧' % base
                    entry = {'coord': cell.coordinate, 'row': cell.row, 'col': cell.column, 'value': plain,
                             'signals': signals, 'strike': cell_strike, 'red': bool(cell_color and cell_color.get('red')),
                             'color': color_short(cell_color), 'rich': False, 'marked': base}
                    flagged.append(entry)

            struck_cells = sum(1 for e in flagged if e['strike'])
            red_cells = sum(1 for e in flagged if e['red'])
            colored_cells = sum(1 for e in flagged if ('font_color' in e['signals']))
            rich_flagged = sum(1 for e in flagged if e.get('rich'))
            totals['cells_scanned'] += scanned
            totals['flagged_cells'] += len(flagged)
            totals['struck_cells'] += struck_cells
            totals['red_font_cells'] += red_cells
            totals['colored_font_cells'] += colored_cells
            totals['rich_text_flagged_cells'] += rich_flagged
            sheets.append({'name': name, 'max_row': ws.max_row, 'max_column': ws.max_column,
                           'scanned_nonempty_cells': scanned, 'flagged': flagged,
                           'counts': {'flagged': len(flagged), 'struck': struck_cells, 'red_font': red_cells,
                                      'colored_font': colored_cells, 'rich_text_flagged': rich_flagged}})

        summary = dict(totals)
        summary['sheets'] = len(sheets)
        summary['selected_sheets'] = [s['name'] for s in sheets]
        summary['has_revision_marks'] = bool(summary.get('flagged_cells'))

        base = os.path.basename(path)
        lines = []
        lines.append('Excel revision-aware read — %s' % base)
        lines.append('Sheets: %s' % ', '.join('%s (%s cells scanned)' % (s['name'], s['scanned_nonempty_cells']) for s in sheets))
        lines.append('Summary: %d non-empty cell(s) scanned; %d flagged cell(s): strikethrough %d, red-dominant font %d, explicit non-black font colour %d; rich-text cells flagged %d.' % (
            summary.get('cells_scanned', 0), summary.get('flagged_cells', 0), summary.get('struck_cells', 0),
            summary.get('red_font_cells', 0), summary.get('colored_font_cells', 0), summary.get('rich_text_flagged_cells', 0)))
        lines.append('Signals: font strikethrough on the whole cell or on rich-text runs; explicit non-black font colour (red-dominant colour is flagged as red). Legend: ⟦删除线：text⟧, ⟦红字#RRGGBB：text⟧, ⟦字体颜色#RRGGBB：text⟧.')
        for s in sheets:
            lines.append('')
            lines.append('Sheet %s (max_row=%s, max_column=%s): %d flagged cell(s) [strike %d, red-font %d, other color %d]' % (
                s['name'], s['max_row'], s['max_column'], s['counts']['flagged'], s['counts']['struck'], s['counts']['red_font'],
                max(0, s['counts']['colored_font'] - s['counts']['red_font'])))
            if not s['flagged']:
                lines.append('  (no strikethrough or explicit non-black font colour found)')
            for e in s['flagged']:
                lines.append('  %s | value=%s | strike=%s | font.color=%s | signals=%s' % (
                    e['coord'], json.dumps(e['value'], ensure_ascii=False), e['strike'], e['color'] or '-', '+'.join(e['signals'])))
                lines.append('      marked: %s' % e['marked'])
                if e.get('rich'):
                    parts = []
                    for r in e['runs']:
                        if r['strike'] or r['color']:
                            parts.append('%s[strike=%s,color=%s]' % (json.dumps(r['text'], ensure_ascii=False), r['strike'], r['color'] or '-'))
                    lines.append('      rich runs with marks: %s' % '; '.join(parts))
        report = '\n'.join(lines)
        return {'ok': True, 'kind': 'xlsx', 'path': path, 'summary': summary, 'report': report, 'sheets': sheets}
    finally:
        wb.close()


# --------------------------------------------------------------------------- #
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('path')
    ap.add_argument('--sheets', default='', help='comma-separated worksheet names (xlsx only)')
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding='utf-8')
    path = os.path.abspath(args.path)
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext == '.docx':
            out = read_docx(path)
        elif ext == '.xlsx':
            sheets = [s for s in args.sheets.split(',') if s] if args.sheets else None
            out = read_xlsx(path, sheets)
        else:
            out = {'ok': False, 'error': {'code': 'unsupported_extension',
                                          'message': 'only .docx and .xlsx are supported natively (got %s); .doc/.xls must be saved as .docx/.xlsx first' % ext}}
    except Exception as exc:
        out = {'ok': False, 'error': {'code': 'failed', 'message': str(exc)}, 'trace': traceback.format_exc()[-1500:]}
    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    sys.stdout.flush()
    return 0 if out.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())
