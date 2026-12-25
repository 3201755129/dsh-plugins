/**
 * @3201755129/dsh-office-revisions — revision-aware reading of Word .docx and Excel .xlsx.
 *
 * One model-facing tool, office_revisions:
 *   - Word : Track Changes (w:ins / w:del / moveFrom / moveTo / rPrChange / pPrChange /
 *            table & cell revisions) with author/date, plus explicit font colours (red flagged).
 *   - Excel: font strikethrough on whole cells and rich-text runs, plus explicit
 *            non-black font colours (red flagged).
 *
 * The tool is a thin host over py/office_revisions.py (lxml + openpyxl from the DSH bundled Python).
 */
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { defineTool } from './lib/tool-kit.js';
import { runRevisionReader } from './lib/office-revisions.js';

export const name = 'office-revisions';
export const inject = ['tools'];

const text = (value) => [{ type: 'text', text: value }];

const GUIDANCE = [
    '本地文档修订读取（已安装的修订增强包）：',
    '1. 读取 Word (.docx) 或 Excel (.xlsx) 时，默认先调用 `office_revisions`：它把 Word 审阅修订（w:ins/w:del/moveTo/moveFrom/格式修订，含作者/日期）、Excel 删除线（整格及富文本片段）和显式彩色字体（含红字）内联标出来。不要只用 python-docx 的 paragraph.text 或 openpyxl 的 values-only：前者会静默丢掉 w:ins/w:del 内的文字，后者会丢掉删除线与字体颜色。',
    '2. `.doc` / `.xls` 是旧二进制格式：本版本只原生支持 `.docx` / `.xlsx`；旧文件请先用 Office/LibreOffice 另存为 `.docx`/`.xlsx` 再调用 `office_revisions`。',
    '3. 读取 PDF（尤其 aCRF）时：`pdf_inspect` 会报告注释层；`pdf_tables` 默认同时返回文本层行和 FreeText 文本框注释、Square 框、Line 箭头及其归属；需要完整几何/指向关系时调用 `pdf_annotations`（坐标 pt，页面左上原点，y 向下；箭头 tail→head）。',
].join('\n');

async function sessionBase(ctx, exec) {
    const wd = ctx.get('workingDirectory');
    if (wd !== undefined && exec?.agent !== undefined) {
        try { return await wd.ensure(exec.agent); } catch { /* fall through */ }
    }
    return process.cwd();
}

export function apply(ctx) {
    const systemPrompt = ctx.get('systemPrompt');
    if (systemPrompt && typeof systemPrompt.section === 'function') {
        ctx.effect(() => systemPrompt.section({
            name: 'local-document-revision-readers',
            order: 950,
            text: GUIDANCE,
            interpolate: false,
        }));
    }
    ctx.effect(() => ctx.tools.register(defineTool({
        name: 'office_revisions',
        description: 'Revision-aware reader for Microsoft Word (.docx) and Excel (.xlsx). Word: Track Changes insertions (w:ins), deletions (w:del, including w:delText), moves, formatting revisions, with author/date; plus explicit non-black font colours (red-dominant flagged). Excel: font strikethrough on whole cells AND on rich-text runs, plus explicit non-black font colours (red-dominant flagged), by sheet and cell coordinate. Returns an inline-marked report; call this by default when reading .docx/.xlsx because python-docx paragraph.text drops tracked insertions/deletions and openpyxl values-only reads drop strike/colour. Only .docx/.xlsx are supported; save legacy .doc/.xls as .docx/.xlsx first. Read-only.',
        parameters: {
            path: { type: 'string', required: true, description: 'Absolute path, or a path relative to the session working directory.' },
            sheets: { type: 'array', items: { type: 'string' }, description: 'Optional .xlsx worksheet names to inspect; default all sheets.' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false, required: ['kind', 'summary', 'report'],
                properties: {
                    kind: { type: 'string' },
                    summary: { type: 'object' },
                    report: { type: 'string' },
                },
            },
            render: (_args, value) => text(value.report),
        },
        async execute(args, exec) {
            const raw = String(args.path ?? '');
            if (!raw.trim()) throw new Error('path is required');
            const base = await sessionBase(ctx, exec);
            const filePath = isAbsolute(raw) ? raw : resolve(base, raw);
            if (!existsSync(filePath)) throw new Error(`file not found: ${filePath}`);
            if (!statSync(filePath).isFile()) throw new Error(`not a regular file: ${filePath}`);
            const out = await runRevisionReader(filePath, { sheets: args.sheets });
            if (!out.ok) throw new Error(out?.error?.message || 'office_revisions failed');
            return { kind: out.kind, summary: out.summary, report: out.report };
        },
    })));
}
