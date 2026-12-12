#!/usr/bin/env node
// arch-backup.mjs — копіює <projectsRoot>/*/.arch/ у git-репо бекапу
// (<backupDir>/<repo>/...), комітить і пушить.
//
// Навіщо: .arch/ у глобальному gitignore (не потрапляє в публічні репо),
// тож без цього скрипта в нього не було б жодної копії поза диском.
//
// Правила, на яких усе тримається:
// - нічого не видаляє: зник .arch/ у проєкті (чи весь проєкт) - у бекапі все лишилось;
// - спершу підтягнути бекап з remote (pull --rebase); не вдалось - нічого не
//   копіювати й не комітити (22.11 і 23.11 без цього двічі затерло свіжі записи);
// - розбіжність ноутбук/бекап - тристороннє порівняння зі спільною базою
//   (див. syncArch): змінене з одного боку йде в інший, з обох - злиття, а
//   конфлікт ніколи нічого не перезаписує (версія ноутбука - поруч у бекапі).
//   Єдиний запис у проєкт: оновлення .arch з бекапу, коли на ноутбуці файл
//   не мінявся з останньої синхронізації;
// - копіюються лише звичайні файли (не symlink-и, не теки глибше .arch/);
// - lock-файл: два одночасні запуски (Stop-хук + pre-push) не б'ються;
// - push не частіше ніж раз на PUSH_EVERY_MS, якщо не передано --push-now
//   (pre-push хук передає - "при кожному пуші");
// - усі помилки - у <backupDir>/.backup-state/log.txt, код виходу завжди 0
//   (запускається у фоні, ламати нічого не повинен).
//
// Запуск: node arch-backup.mjs <projectsRoot> <backupDir> [--push-now] [--no-push]

import { readdir, stat, readFile, writeFile, copyFile, mkdir, open, unlink, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ARCH_DIR = '.arch';
const PUSH_EVERY_MS = Number(process.env.ARCH_BACKUP_PUSH_EVERY_MS) || 30 * 60 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;

// Змінні, якими git вказує, ЯКЕ репо брати. Хук pre-push успадковує їх від push-у іншого репо (з git worktree -
// GIT_DIR того репо), і бекап комітив і пушив себе в те репо, а не в бекап. Тому git тут завжди з чистим
// оточенням - репо лише за cwd.
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH', 'GIT_CEILING_DIRECTORIES',
    'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
    'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE'];

function cleanGitEnv() {
    const env = { ...process.env, ARCH_BACKUP: '0' };
    for (const k of GIT_LOCATION_VARS) delete env[k];
    for (const k of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete env[k];
    return env;
}

async function git(args, cwd) {
    // ARCH_BACKUP=0 - щоб глобальний pre-push хук не запустив бекап знову
    // з push-у самого бекапу (інакше нескінченне коло).
    const { stdout } = await execFileAsync('git', args, { cwd, env: cleanGitEnv(), timeout: 120000 });
    return stdout.trim();
}

// Запобіжник: git у теці бекапу має бачити саме репо бекапу (корінь = backupDir), інакше - нічого не робити.
async function assertBackupRepo(backupDir) {
    const top = await git(['rev-parse', '--show-toplevel'], backupDir);
    const gitDir = await git(['rev-parse', '--absolute-git-dir'], backupDir);
    if (realpathSync(top) !== realpathSync(backupDir) || realpathSync(gitDir) !== realpathSync(join(backupDir, '.git'))) {
        throw new Error(`arch-backup: git у ${backupDir} бачить інше репо (${gitDir}) - бекап зупинено`);
    }
}

// Спільна база: вміст файлу на момент останньої синхронізації, коли ноутбук і бекап
// збігались (<backupDir>/.backup-state/base/<проєкт>/<файл>). Без неї не відрізнити
// «змінили тут» від «змінили там».
async function mergeFile(local, base, other) {
    // git merge-file -p: код 0 - злито чисто, >0 - конфлікти, <0 - помилка (напр. двійковий файл)
    try {
        const { stdout } = await execFileAsync('git', ['merge-file', '-p', '-L', 'ноутбук', '-L', 'база', '-L', 'бекап', local, base, other], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
        return stdout;
    } catch {
        return null;
    }
}

/** Синхронізувати .arch/ проєктів із бекапом без втрат. Повертає кількість файлів, змінених у бекапі.
 *  Для кожного файлу (Н - ноутбук, Б - бекап, О - спільна база):
 *  - Б нема -> копія Н у бекап;
 *  - Н = Б -> нічого (лише оновити базу);
 *  - змінено лише в бекапі (Н = О) -> бекап -> ноутбук (своїх правок там не було, нічого не губиться);
 *  - змінено лише на ноутбуці (Б = О) -> ноутбук -> бекап;
 *  - змінено з обох боків -> злиття git merge-file; чисто - результат в обидва місця;
 *    конфлікт, двійковий файл чи нема бази -> НІЧОГО не перезаписується: версія ноутбука
 *    кладеться поруч у бекапі як <файл>.noutbuk-<дата>, рядок CONFLICT у звіті.
 *  report: { pulled: [], merged: [], conflicts: [] }. Нічого не видаляє, symlink-и пропускає. */
export async function syncArch(projectsRoot, backupDir, report = {}) {
    for (const k of ['pulled', 'merged', 'conflicts']) report[k] ??= [];
    const baseRoot = join(backupDir, '.backup-state', 'base');
    let copied = 0;
    const entries = await readdir(projectsRoot, { withFileTypes: true });
    for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('Architecture')) continue;
        const src = join(projectsRoot, e.name, ARCH_DIR);
        let files;
        try {
            if (!(await stat(src)).isDirectory()) continue;
            files = await readdir(src, { withFileTypes: true });
        } catch {
            continue; // у проєкту нема .arch/
        }
        for (const f of files) {
            if (!f.isFile()) continue; // isFile() false і для symlink - не йдемо за посиланнями
            if (/\.noutbuk-\d/.test(f.name)) continue; // копії конфліктів живуть лише в бекапі
            const rel = `${e.name}/${f.name}`;
            const from = join(src, f.name);
            const destDir = join(backupDir, e.name);
            const to = join(destDir, f.name);
            const baseFile = join(baseRoot, e.name, f.name);
            const [a, b, o] = await Promise.all([readFile(from), readFile(to).catch(() => null), readFile(baseFile).catch(() => null)]);
            const setBase = async (buf) => {
                await mkdir(join(baseRoot, e.name), { recursive: true });
                await writeFile(baseFile, buf);
            };
            if (b === null) {
                await mkdir(destDir, { recursive: true });
                await copyFile(from, to);
                await setBase(a);
                copied++;
                continue;
            }
            if (a.equals(b)) {
                if (!o || !o.equals(a)) await setBase(a);
                continue;
            }
            if (o && a.equals(o)) { // змінено лише в бекапі
                await writeFile(from, b);
                await setBase(b);
                report.pulled.push(rel);
                continue;
            }
            if (o && b.equals(o)) { // змінено лише на ноутбуці
                await copyFile(from, to);
                await setBase(a);
                copied++;
                continue;
            }
            const merged = o ? await mergeFile(from, baseFile, to) : null;
            if (merged) {
                await writeFile(to, merged);
                await writeFile(from, merged);
                await setBase(merged);
                report.merged.push(rel);
                copied++;
                continue;
            }
            const dot0 = f.name.lastIndexOf('.');
            const stem = dot0 > 0 ? f.name.slice(0, dot0) : f.name;
            const already = await readdir(destDir).catch(() => []);
            let dup = false;
            for (const n of already) {
                if (n.startsWith(`${stem}.noutbuk-`) && a.equals(await readFile(join(destDir, n)).catch(() => Buffer.alloc(0)))) { dup = true; break; }
            }
            if (dup) continue; // ця версія ноутбука вже лежить поруч - чекає, поки розв'яжуть
            const stamp = new Date().toLocaleString('sv-SE').slice(0, 16).replace(/[- :]/g, '').replace(/^(\d{8})/, '$1-');
            const dot = f.name.lastIndexOf('.');
            const side = dot > 0 ? `${f.name.slice(0, dot)}.noutbuk-${stamp}${f.name.slice(dot)}` : `${f.name}.noutbuk-${stamp}`;
            await writeFile(join(destDir, side), a);
            report.conflicts.push(`${rel} -> ${e.name}/${side}`);
            copied++;
        }
        // Нові файли, що з'явились лише в бекапі (їх створила хмарна сесія) - у .arch.
        // Є база = файл уже колись синхронізувався, а на ноутбуці його видалили -
        // не воскрешаємо (видалення на ноутбуці - свідоме, бекап просто тримає копію).
        const local = new Set(files.filter((f) => f.isFile()).map((f) => f.name));
        const inBackup = await readdir(join(backupDir, e.name), { withFileTypes: true }).catch(() => []);
        for (const f of inBackup) {
            if (!f.isFile() || local.has(f.name) || /\.noutbuk-\d/.test(f.name)) continue;
            const baseFile = join(baseRoot, e.name, f.name);
            if (await stat(baseFile).then(() => true).catch(() => false)) continue;
            const buf = await readFile(join(backupDir, e.name, f.name));
            await writeFile(join(src, f.name), buf);
            await mkdir(join(baseRoot, e.name), { recursive: true });
            await writeFile(baseFile, buf);
            report.pulled.push(`${e.name}/${f.name}`);
        }
    }
    return copied;
}

// waitMs > 0 - чекати, поки інший запуск звільнить lock (pre-push з --push-now
// не повинен загубити свій push лише тому, що саме тоді йшов бекап зі Stop-хука).
async function withLock(stateDir, fn, waitMs = 0) {
    const lockFile = join(stateDir, 'lock');
    const deadline = Date.now() + waitMs;
    let handle;
    for (;;) {
        try {
            handle = await open(lockFile, 'wx');
            break;
        } catch {
            const st = await stat(lockFile).catch(() => null);
            if (st && Date.now() - st.mtimeMs >= LOCK_STALE_MS) {
                await unlink(lockFile).catch(() => {}); // завислий lock від упалого запуску
                continue;
            }
            if (Date.now() >= deadline) return 'locked';
            await new Promise((r) => setTimeout(r, 300));
        }
    }
    try {
        return await fn();
    } finally {
        await handle.close();
        await unlink(lockFile).catch(() => {});
    }
}

export async function backup({ projectsRoot, backupDir, pushNow = false, noPush = false, waitMs = pushNow ? 90000 : 0 }) {
    // спершу - чи це саме репо бекапу; до будь-якого запису в теку (інакше лишили б файли в чужому репо)
    await assertBackupRepo(backupDir);
    const stateDir = join(backupDir, '.backup-state');
    await mkdir(stateDir, { recursive: true });
    // службова тека (lock, лог, час пушу) - не частина бекапу
    const ignoreFile = join(backupDir, '.gitignore');
    if (!(await readFile(ignoreFile, 'utf8').catch(() => '')).includes('.backup-state/')) {
        await appendFile(ignoreFile, '.backup-state/\n');
    }
    return withLock(stateDir, async () => {
        // спершу свіже з remote; помилка тут летить у main() -> лог, нічого не закомічено
        if (!noPush && (await git(['remote'], backupDir)) !== '') {
            const up = await git(['rev-parse', '--abbrev-ref', '@{u}'], backupDir).catch(() => null);
            if (up) {
                await git(['fetch', '-q'], backupDir);
                if ((await git(['rev-list', '--count', 'HEAD..@{u}'], backupDir)) !== '0') {
                    await git(['pull', '-q', '--rebase', '--autostash'], backupDir);
                }
            }
        }
        const report = {};
        const copied = await syncArch(projectsRoot, backupDir, report);
        for (const [k, list] of Object.entries(report)) {
            if (list.length) await appendFile(join(stateDir, 'log.txt'), `${new Date().toISOString()} ${k === 'conflicts' ? 'CONFLICT' : k}: ${list.join(', ')}\n`);
        }
        let committed = false;
        if (await git(['status', '--porcelain', '--untracked-files=all'], backupDir)) {
            await git(['add', '-A'], backupDir);
            const stamp = new Date().toLocaleString('sv-SE').slice(0, 16); // місцевий час, 2026-10-27 14:05
            await git(['commit', '-q', '-m', `backup ${stamp}`], backupDir);
            committed = true;
        }
        let pushed = false;
        if (!noPush) {
            const hasRemote = (await git(['remote'], backupDir)) !== '';
            const stampFile = join(stateDir, 'last-push');
            const last = Number(await readFile(stampFile, 'utf8').catch(() => '0')) || 0;
            // нема upstream (перший push у новий remote) - рахуємо як "є що пушити" і ставимо -u
            const upstream = hasRemote ? await git(['rev-parse', '--abbrev-ref', '@{u}'], backupDir).catch(() => null) : null;
            const ahead = !hasRemote ? '0' : upstream ? await git(['rev-list', '--count', '@{u}..HEAD'], backupDir) : '1';
            if (ahead !== '0' && (pushNow || Date.now() - last >= PUSH_EVERY_MS)) {
                const remote = (await git(['remote'], backupDir)).split('\n')[0];
                await git(upstream ? ['push', '-q'] : ['push', '-q', '-u', remote, 'HEAD'], backupDir);
                await writeFile(stampFile, String(Date.now()));
                pushed = true;
            }
        }
        return { copied, committed, pushed };
    }, waitMs);
}

async function main() {
    const [projectsRoot, backupDir, ...flags] = process.argv.slice(2);
    if (!projectsRoot || !backupDir) {
        console.error('usage: arch-backup.mjs <projectsRoot> <backupDir> [--push-now] [--no-push]');
        return;
    }
    const logFile = join(backupDir, '.backup-state', 'log.txt');
    try {
        const r = await backup({ projectsRoot, backupDir, pushNow: flags.includes('--push-now'), noPush: flags.includes('--no-push') });
        if (process.stdout.isTTY) console.log(JSON.stringify(r));
        if (r !== 'locked' && (r.committed || r.pushed)) await appendFile(logFile, `${new Date().toISOString()} ok ${JSON.stringify(r)}\n`);
    } catch (e) {
        await appendFile(logFile, `${new Date().toISOString()} ERROR ${e.message}\n`).catch(() => {});
    }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
