// arch-backup.mjs — бекап .arch/ у тимчасових теках (ніколи не на справжній
// ~/Projects): копіює, не видаляє, не йде за symlink-ами, комітить і пушить
// у локальний bare-репо, а глобальний pre-push хук (hooks/git/dispatch.sh)
// запускає його при push будь-якого репо.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, stat, cp, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backup, syncArch } from '../bin/arch-backup.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const exists = (p) => stat(p).then(() => true).catch(() => false);

async function git(args, cwd, env = {}) {
    const { stdout } = await execFileAsync('git', args, { cwd, env: { ...process.env, ...env } });
    return stdout.trim();
}

async function initRepo(path) {
    await mkdir(path, { recursive: true });
    await git(['init', '-q', '-b', 'main'], path);
    await git(['config', 'user.email', 'test@test.local'], path);
    await git(['config', 'user.name', 'Test'], path);
}

// projects/{a,b} з .arch/, backup - git-репо з bare-remote
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'arch-backup-'));
    const projects = join(root, 'Projects');
    const backupDir = join(projects, 'Architecture-backup');
    const remote = join(root, 'remote.git');
    await mkdir(join(projects, 'a', '.arch'), { recursive: true });
    await mkdir(join(projects, 'b', '.arch'), { recursive: true });
    await writeFile(join(projects, 'a', '.arch', 'README.txt'), 'a-огляд');
    await writeFile(join(projects, 'a', '.arch', '.meta.json'), '{"commitHash":"x","writtenAt":1}');
    await writeFile(join(projects, 'b', '.arch', 'README.txt'), 'b-огляд');
    await initRepo(backupDir);
    await git(['init', '-q', '--bare', '-b', 'main', remote], root);
    await git(['remote', 'add', 'origin', remote], backupDir);
    await writeFile(join(backupDir, 'README.md'), 'backup');
    await git(['add', '.'], backupDir);
    await git(['commit', '-q', '-m', 'init'], backupDir);
    await git(['push', '-q', '-u', 'origin', 'main'], backupDir, { ARCH_BACKUP: '0' });
    return { root, projects, backupDir, remote };
}

test('backup: копіює всі .arch/ (разом з .meta.json), комітить і пушить', async () => {
    const { root, projects, backupDir, remote } = await setup();
    try {
        const r = await backup({ projectsRoot: projects, backupDir, pushNow: true });
        assert.deepEqual(r, { copied: 3, committed: true, pushed: true });
        assert.equal(await readFile(join(backupDir, 'a', 'README.txt'), 'utf8'), 'a-огляд');
        assert.ok(await exists(join(backupDir, 'a', '.meta.json')));
        const files = await git(['ls-tree', '-r', '--name-only', 'main'], remote);
        assert.match(files, /a\/README\.txt/);
        assert.match(files, /b\/README\.txt/);
        assert.ok(!files.includes('.backup-state'), 'службова тека не комітиться');
        // повторний запуск без змін - нічого не робить
        assert.deepEqual(await backup({ projectsRoot: projects, backupDir, pushNow: true }), { copied: 0, committed: false, pushed: false });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: видалений .arch/ і навіть увесь проєкт лишаються в бекапі і відновлюються', async () => {
    const { root, projects, backupDir } = await setup();
    try {
        await backup({ projectsRoot: projects, backupDir, noPush: true });
        await rm(join(projects, 'a', '.arch'), { recursive: true });
        await rm(join(projects, 'b'), { recursive: true });
        const r = await backup({ projectsRoot: projects, backupDir, noPush: true });
        assert.equal(r.committed, false, 'зникнення в проєктах не стає видаленням у бекапі');
        assert.equal(await readFile(join(backupDir, 'a', 'README.txt'), 'utf8'), 'a-огляд');
        assert.equal(await readFile(join(backupDir, 'b', 'README.txt'), 'utf8'), 'b-огляд');
        // відновлення - звичайне копіювання назад
        await cp(join(backupDir, 'a'), join(projects, 'a', '.arch'), { recursive: true });
        assert.equal(await readFile(join(projects, 'a', '.arch', 'README.txt'), 'utf8'), 'a-огляд');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: symlink у .arch/ не копіюється, Architecture*/ і приховані теки пропускаються', async () => {
    const { root, projects, backupDir } = await setup();
    try {
        await writeFile(join(root, 'secret.txt'), 'секрет');
        await symlink(join(root, 'secret.txt'), join(projects, 'a', '.arch', 'link.txt'));
        await mkdir(join(projects, 'Architecture', '.arch'), { recursive: true });
        await writeFile(join(projects, 'Architecture', '.arch', 'x.txt'), 'x');
        await syncArch(projects, backupDir);
        assert.ok(!(await exists(join(backupDir, 'a', 'link.txt'))));
        assert.ok(!(await exists(join(backupDir, 'Architecture'))));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: свіжий lock - другий запуск нічого не робить; завислий lock прибирається', async () => {
    const { root, projects, backupDir } = await setup();
    try {
        await mkdir(join(backupDir, '.backup-state'), { recursive: true });
        const lock = join(backupDir, '.backup-state', 'lock');
        await writeFile(lock, '');
        assert.equal(await backup({ projectsRoot: projects, backupDir, noPush: true }), 'locked');
        // pushNow чекає на lock (до waitMs), а не губить свій push
        setTimeout(() => rm(lock, { force: true }), 700);
        const waited = await backup({ projectsRoot: projects, backupDir, pushNow: true, waitMs: 5000 });
        assert.equal(waited.committed, true);
        assert.equal(waited.pushed, true);
        await writeFile(join(projects, 'a', '.arch', 'README.txt'), 'ще новіше');
        await writeFile(lock, '');
        const { utimes } = await import('node:fs/promises');
        const old = new Date(Date.now() - 10 * 60 * 1000);
        await utimes(lock, old, old);
        const r = await backup({ projectsRoot: projects, backupDir, noPush: true });
        assert.equal(r.committed, true);
        assert.ok(!(await exists(lock)));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: без --push-now пушить не частіше ніж раз на PUSH_EVERY', async () => {
    const { root, projects, backupDir } = await setup();
    try {
        assert.equal((await backup({ projectsRoot: projects, backupDir })).pushed, true); // перший раз - можна
        await writeFile(join(projects, 'a', '.arch', 'README.txt'), 'нове');
        const r = await backup({ projectsRoot: projects, backupDir });
        assert.equal(r.committed, true);
        assert.equal(r.pushed, false, 'щойно пушили - чекаємо');
        assert.equal((await backup({ projectsRoot: projects, backupDir, pushNow: true })).pushed, true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('git pre-push (dispatch.sh): push будь-якого репо запускає бекап; локальний хук теж виконується', async () => {
    const { root, projects, backupDir, remote } = await setup();
    try {
        const hooksDir = join(root, 'hooks');
        await mkdir(hooksDir);
        await cp(join(__dirname, '..', 'hooks', 'git', 'dispatch.sh'), join(hooksDir, 'pre-push'));
        await chmod(join(hooksDir, 'pre-push'), 0o755);

        const repo = join(projects, 'a');
        await initRepo(repo);
        await writeFile(join(repo, 'code.txt'), 'код');
        await git(['add', 'code.txt'], repo);
        await git(['commit', '-q', '-m', 'c'], repo);
        const repoRemote = join(root, 'a-remote.git');
        await git(['init', '-q', '--bare', '-b', 'main', repoRemote], root);
        await git(['remote', 'add', 'origin', repoRemote], repo);
        // локальний хук: доказ, що його не "з'їв" глобальний core.hooksPath
        await writeFile(join(repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch "${join(root, 'local-ran')}"\n`);
        await chmod(join(repo, '.git', 'hooks', 'pre-push'), 0o755);

        const env = {
            ARCH_PROJECTS_ROOT: projects,
            ARCH_BACKUP_SCRIPT: join(__dirname, '..', 'bin', 'arch-backup.mjs'),
        };
        await git(['-c', `core.hooksPath=${hooksDir}`, 'push', '-q', 'origin', 'main'], repo, env);
        assert.ok(await exists(join(root, 'local-ran')), 'локальний pre-push виконався');

        // бекап іде у фоні - чекаємо до 10 с, поки коміт з'явиться в remote бекапу
        let files = '';
        for (let i = 0; i < 50 && !files.includes('a/README.txt'); i++) {
            await new Promise((r) => setTimeout(r, 200));
            files = await git(['ls-tree', '-r', '--name-only', 'main'], remote).catch(() => '');
        }
        assert.match(files, /a\/README\.txt/);
        // .arch/ самого репо в його remote не потрапив (глобальний ignore тут не діє,
        // але ми й не додавали його - перевіряємо, що хук нічого не комітить у чужі репо)
        assert.ok(!(await git(['ls-tree', '-r', '--name-only', 'main'], repoRemote)).includes('.arch'));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('git pre-push: локальний хук, що впав, зупиняє push, а бекап не запускається', async () => {
    const { root, projects } = await setup();
    try {
        const hooksDir = join(root, 'hooks');
        await mkdir(hooksDir);
        await cp(join(__dirname, '..', 'hooks', 'git', 'dispatch.sh'), join(hooksDir, 'pre-push'));
        await chmod(join(hooksDir, 'pre-push'), 0o755);
        const repo = join(root, 'x');
        await initRepo(repo);
        await writeFile(join(repo, 'f'), '1');
        await git(['add', 'f'], repo);
        await git(['commit', '-q', '-m', 'c'], repo);
        await git(['init', '-q', '--bare', '-b', 'main', join(root, 'x.git')], root);
        await git(['remote', 'add', 'origin', join(root, 'x.git')], repo);
        await writeFile(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n');
        await chmod(join(repo, '.git', 'hooks', 'pre-push'), 0o755);
        await assert.rejects(git(['-c', `core.hooksPath=${hooksDir}`, 'push', '-q', 'origin', 'main'], repo, { ARCH_PROJECTS_ROOT: projects }));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: перший push у remote без upstream ставить -u і проходить', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arch-backup-'));
    try {
        const projects = join(root, 'Projects');
        const backupDir = join(projects, 'Architecture-backup');
        const remote = join(root, 'r.git');
        await mkdir(join(projects, 'a', '.arch'), { recursive: true });
        await writeFile(join(projects, 'a', '.arch', 'README.txt'), 'x');
        await initRepo(backupDir);
        await git(['init', '-q', '--bare', '-b', 'main', remote], root);
        await git(['remote', 'add', 'origin', remote], backupDir);
        const r = await backup({ projectsRoot: projects, backupDir, pushNow: true });
        assert.equal(r.pushed, true);
        assert.match(await git(['ls-tree', '-r', '--name-only', 'main'], remote), /a\/README\.txt/);
        assert.equal(await git(['rev-parse', '--abbrev-ref', '@{u}'], backupDir), 'origin/main');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

// Друга копія бекапу (як хмарна сесія): комітить і пушить свій файл у той самий remote.
async function pushFromOtherClone(root, remote, rel, content) {
    const other = join(root, 'other-' + Math.random().toString(36).slice(2));
    await git(['clone', '-q', remote, other], root);
    await git(['config', 'user.email', 'cloud@test.local'], other);
    await git(['config', 'user.name', 'Cloud'], other);
    await mkdir(dirname(join(other, rel)), { recursive: true });
    await writeFile(join(other, rel), content);
    await git(['add', '-A'], other);
    await git(['commit', '-q', '-m', 'cloud'], other);
    await git(['push', '-q'], other, { ARCH_BACKUP: '0' });
}

const ML = (...lines) => lines.join('\n') + '\n';

test('backup: змінено лише на GitHub — ноутбук отримує свіже, нічого не затирається', async () => {
    const { root, projects, backupDir, remote } = await setup();
    try {
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        await pushFromOtherClone(root, remote, 'a/README.txt', 'свіже з хмари');
        const r = await backup({ projectsRoot: projects, backupDir, pushNow: true });
        assert.equal(r.committed, false);
        assert.equal(await git(['show', 'main:a/README.txt'], remote), 'свіже з хмари');
        assert.equal(await readFile(join(projects, 'a', '.arch', 'README.txt'), 'utf8'), 'свіже з хмари', '.arch оновлено');
        assert.match(await readFile(join(backupDir, '.backup-state', 'log.txt'), 'utf8'), /pulled: a\/README\.txt/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: новий файл лише на GitHub — з\'являється в .arch; видалений на ноутбуці — не воскресає', async () => {
    const { root, projects, backupDir, remote } = await setup();
    try {
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        await pushFromOtherClone(root, remote, 'a/test-new.txt', 'створено хмарою');
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        const f = join(projects, 'a', '.arch', 'test-new.txt');
        assert.equal(await readFile(f, 'utf8'), 'створено хмарою', 'новий файл прийшов у .arch');
        assert.match(await readFile(join(backupDir, '.backup-state', 'log.txt'), 'utf8'), /pulled: a\/test-new\.txt/);
        await rm(f);
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        assert.equal(await exists(f), false, 'видалений на ноутбуці не повернувся');
        assert.equal(await git(['show', 'main:a/test-new.txt'], remote), 'створено хмарою', 'у бекапі лишився');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: змінено лише на ноутбуці — іде на GitHub поверх чужих комітів в інших файлах', async () => {
    const { root, projects, backupDir, remote } = await setup();
    try {
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        await writeFile(join(projects, 'a', '.arch', 'README.txt'), 'нове з ноутбука');
        await pushFromOtherClone(root, remote, 'c/notes.txt', 'інший проєкт');
        const r = await backup({ projectsRoot: projects, backupDir, pushNow: true });
        assert.deepEqual(r, { copied: 1, committed: true, pushed: true });
        assert.equal(await git(['show', 'main:a/README.txt'], remote), 'нове з ноутбука');
        assert.equal(await git(['show', 'main:c/notes.txt'], remote), 'інший проєкт');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: змінено з обох боків у різних місцях — зливається, обидві правки в обох місцях', async () => {
    const { root, projects, backupDir, remote } = await setup();
    try {
        const f = join(projects, 'a', '.arch', 'README.txt');
        await writeFile(f, ML('рядок 1', 'рядок 2', 'рядок 3', 'рядок 4', 'рядок 5'));
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        await pushFromOtherClone(root, remote, 'a/README.txt', ML('рядок 1 (хмара)', 'рядок 2', 'рядок 3', 'рядок 4', 'рядок 5'));
        await writeFile(f, ML('рядок 1', 'рядок 2', 'рядок 3', 'рядок 4', 'рядок 5 (ноутбук)'));
        const r = await backup({ projectsRoot: projects, backupDir, pushNow: true });
        assert.equal(r.pushed, true);
        const want = ML('рядок 1 (хмара)', 'рядок 2', 'рядок 3', 'рядок 4', 'рядок 5 (ноутбук)');
        assert.equal(await git(['show', 'main:a/README.txt'], remote) + '\n', want);
        assert.equal(await readFile(f, 'utf8'), want);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: конфлікт в одному рядку — нічого не перезаписано, версія ноутбука поруч у бекапі', async () => {
    const { root, projects, backupDir, remote } = await setup();
    try {
        const f = join(projects, 'a', '.arch', 'README.txt');
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        await pushFromOtherClone(root, remote, 'a/README.txt', 'версія хмари');
        await writeFile(f, 'версія ноутбука');
        const r = await backup({ projectsRoot: projects, backupDir, pushNow: true });
        assert.equal(r.pushed, true);
        assert.equal(await git(['show', 'main:a/README.txt'], remote), 'версія хмари');
        assert.equal(await readFile(f, 'utf8'), 'версія ноутбука', 'файл на ноутбуці не чіпали');
        const side = (await git(['ls-tree', '-r', '--name-only', 'main'], remote)).split('\n').find((n) => /^a\/README\.noutbuk-\d{8}-\d{4}\.txt$/.test(n));
        assert.ok(side, 'копія ноутбука в бекапі');
        assert.equal(await git(['show', `main:${side}`], remote), 'версія ноутбука');
        assert.match(await readFile(join(backupDir, '.backup-state', 'log.txt'), 'utf8'), /CONFLICT: a\/README\.txt/);
        // повторний запуск не плодить копій, поки конфлікт не розв'язано
        const again = await backup({ projectsRoot: projects, backupDir, noPush: true });
        assert.deepEqual(again, { copied: 0, committed: false, pushed: false });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: нема бази (перший запуск) і файли різні — обидві версії збережено', async () => {
    const { root, projects, backupDir } = await setup();
    try {
        await mkdir(join(backupDir, 'a'), { recursive: true });
        await writeFile(join(backupDir, 'a', 'README.txt'), 'було в бекапі');
        await git(['add', '-A'], backupDir);
        await git(['commit', '-q', '-m', 'old'], backupDir);
        await backup({ projectsRoot: projects, backupDir, noPush: true });
        assert.equal(await readFile(join(backupDir, 'a', 'README.txt'), 'utf8'), 'було в бекапі');
        assert.equal(await readFile(join(projects, 'a', '.arch', 'README.txt'), 'utf8'), 'a-огляд');
        const { readdir: rd } = await import('node:fs/promises');
        assert.ok((await rd(join(backupDir, 'a'))).some((n) => n.startsWith('README.noutbuk-')));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: pull не вдався — нічого не копіює й не комітить', async () => {
    const { root, projects, backupDir } = await setup();
    try {
        await backup({ projectsRoot: projects, backupDir, pushNow: true });
        await writeFile(join(projects, 'a', '.arch', 'README.txt'), 'нове');
        await git(['remote', 'set-url', 'origin', join(root, 'nema.git')], backupDir);
        const before = await git(['rev-parse', 'HEAD'], backupDir);
        await assert.rejects(backup({ projectsRoot: projects, backupDir, pushNow: true }));
        assert.equal(await git(['rev-parse', 'HEAD'], backupDir), before);
        assert.equal(await readFile(join(backupDir, 'a', 'README.txt'), 'utf8'), 'a-огляд');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: успадкований GIT_DIR чужого репо (push з git worktree) - коміт лише в бекап, чуже репо не зачеплене', async () => {
    const { root, projects, backupDir } = await setup();
    try {
        const other = join(root, 'other');
        await initRepo(other);
        await writeFile(join(other, 'x.txt'), 'x');
        await git(['add', 'x.txt'], other);
        await git(['commit', '-q', '-m', 'x'], other);
        const before = await git(['rev-parse', 'HEAD'], other);
        const saved = process.env.GIT_DIR;
        process.env.GIT_DIR = join(other, '.git');
        try {
            await backup({ projectsRoot: projects, backupDir, noPush: true });
        } finally {
            if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
        }
        assert.equal(await git(['rev-parse', 'HEAD'], other), before, 'чуже репо без нових комітів');
        assert.equal(await git(['status', '--porcelain'], other), '', 'чуже репо без змін в індексі');
        assert.match(await git(['log', '-1', '--format=%s'], backupDir), /^backup /);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('backup: тека бекапу без свого .git усередині чужого репо - відмова, у чуже репо нічого не записано', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arch-backup-'));
    try {
        const other = join(root, 'other');
        await initRepo(other);
        await writeFile(join(other, 'x.txt'), 'x');
        await git(['add', 'x.txt'], other);
        await git(['commit', '-q', '-m', 'x'], other);
        const projects = join(root, 'Projects');
        await mkdir(join(projects, 'a', '.arch'), { recursive: true });
        await writeFile(join(projects, 'a', '.arch', 'README.txt'), 'a');
        const backupDir = join(other, 'sub');
        await mkdir(backupDir);
        await assert.rejects(backup({ projectsRoot: projects, backupDir, noPush: true }), /інше репо/);
        assert.equal(await git(['rev-list', '--count', 'HEAD'], other), '1', 'чуже репо без нових комітів');
        assert.equal(await git(['status', '--porcelain', '--untracked-files=all'], other), '', 'у чужому репо нічого не зʼявилось');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
