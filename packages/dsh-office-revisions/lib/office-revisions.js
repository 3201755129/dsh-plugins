// Spawn the bundled Python extractor and parse its one JSON object.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPT = path.join(HERE, '..', 'py', 'office_revisions.py');

/** Locate the DSH bundled Python (docx/xlsx libraries live there), with env override. */
export function findPython(env = process.env) {
    const override = env.DSH_OFFICE_REVISIONS_PYTHON?.trim();
    if (override && existsSync(override)) return override;
    const home = env.DSH_HOME?.trim() || path.join(env.USERPROFILE || env.HOME || '', '.dsh');
    const candidates = [
        path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    ];
    try {
        const runtimes = path.join(home, 'dsh-runtimes');
        for (const entry of readdirSync(runtimes, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                candidates.push(path.join(runtimes, entry.name, 'dependencies', 'python', 'python.exe'));
                candidates.push(path.join(runtimes, entry.name, 'dependencies', 'python', 'bin', 'python3'));
            }
        }
    } catch {
        // no bundled runtime discovered; fall through to PATH python
    }
    for (const candidate of candidates) if (existsSync(candidate)) return candidate;
    return process.platform === 'win32' ? 'python.exe' : 'python3';
}

/**
 * Run the revision-aware extractor.
 * @param {string} filePath absolute path to .docx / .xlsx
 * @param {{sheets?: string[], timeoutMs?: number}} options
 * @returns {Promise<object>} parsed extractor JSON (ok true) or throws with a readable message
 */
export function runRevisionReader(filePath, options = {}) {
    const python = findPython();
    const args = [SCRIPT, filePath];
    if (Array.isArray(options.sheets) && options.sheets.length) args.push('--sheets', options.sheets.join(','));
    const timeoutMs = options.timeoutMs ?? 180_000;
    return new Promise((resolve, reject) => {
        execFile(python, args, {
            encoding: 'utf8',
            windowsHide: true,
            timeout: timeoutMs,
            maxBuffer: 128 * 1024 * 1024,
            env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        }, (error, stdout, stderr) => {
            let parsed;
            try {
                const start = stdout.indexOf('{');
                parsed = start >= 0 ? JSON.parse(stdout.slice(start)) : undefined;
            } catch {
                parsed = undefined;
            }
            if (parsed && parsed.ok === true) {
                resolve(parsed);
                return;
            }
            const detail = parsed?.error?.message
                || (stderr || '').trim().slice(0, 800)
                || (error ? `${error.code || error.name || 'error'}: ${error.message}` : 'empty output from office_revisions.py');
            reject(new Error(`office_revisions could not read ${filePath}: ${detail}`));
        });
    });
}
