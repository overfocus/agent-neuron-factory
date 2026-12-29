// The test lock. One step writes the tests, another writes the code, and the
// one that writes the code may not touch what judges it. No model decides here:
//
//   problemWith()   why the tests a step just committed cannot be locked yet,
//                   or null; they have to fail before the code is written
//   lock()          what is locked: the commit, the files, the command
//   broken()        what the builder changed that it may not
//   run()           the locked command, run by the factory
//
// Locked are the files the tests step changed, every test the repository already
// had, the npm script the command goes through, and in a repository with a
// factory.json (project.mjs) that file and what it lists. Adding a test is allowed.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FILE, project } from './project.mjs';
import { stopping } from './serve.mjs';

const RUN_MS = 5 * 60_000;
const STOP_MS = 1500;
const TAIL = 1500;
const TEST_FILE = /(^|\/)(tests?|__tests__|__snapshots__|specs?|e2e)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/i;

export function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}
/** Paths, one per file whatever its name; a rename is a deletion and an addition. */
const paths = (cwd, ...args) => git(cwd, ...args).split('\0').filter(Boolean);

/** The commit a worktree is at. */
export const head = (cwd) => git(cwd, 'rev-parse', 'HEAD');
/** Tracked files that differ from the commit. */
export const edited = (cwd) => paths(cwd, 'diff', '--name-only', '--no-renames', '-z', 'HEAD');
/** Files git does not know and does not ignore. */
export const untracked = (cwd) => paths(cwd, 'ls-files', '--others', '--exclude-standard', '-z');
/** What is in the worktree and not in its commit: what is checked here would not be what is shipped. */
export const uncommitted = (cwd, known = []) => [...edited(cwd), ...untracked(cwd).filter((f) => !known.includes(f))];

/** A command is an argv the write tools allow too: the repository's own test command, or npm test, npm run <script>, node <file>. It never goes through a shell. */
const allowed = ([bin, ...rest], own) => own ? own.test.every((w, i) => w === [bin, ...rest][i]) : (bin === 'npm' && (rest[0] === 'test' || (rest[0] === 'run' && rest.length > 1))) || (bin === 'node' && rest.length > 0);

/** The npm script a command goes through, with its pre and post scripts, as text; '' for none. */
function script(cwd, [bin, ...rest]) {
  if (bin !== 'npm') return '';
  const name = rest[0] === 'run' ? rest[1] : 'test';
  const { scripts = {} } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  return JSON.stringify([`pre${name}`, name, `post${name}`].map((s) => scripts[s] ?? null));
}

/** Runs a command in the worktree: { ok, why }, `why` with the end of what it printed. Stopped with the stage's call. */
export function run(cwd, command, ms = RUN_MS) {
  const signal = stopping();
  return new Promise((done, fail) => {
    // CI, so a test runner that would watch for changes runs once. And a `node --test` that finds
    // NODE_TEST_CONTEXT takes itself for a nested one, runs nothing and passes.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    let late = false;
    let kill;
    // Its own group, because npm does not hand a signal on to what it runs.
    const group = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        // gone already
      }
    };
    const stop = () => {
      group('SIGTERM');
      kill = setTimeout(() => group('SIGKILL'), STOP_MS);
    };
    const timer = setTimeout(() => ((late = true), stop()), ms);
    const gone = () => group('SIGKILL');
    process.once('exit', gone);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const over = () => {
      clearTimeout(timer);
      clearTimeout(kill);
      process.off('exit', gone);
      signal?.removeEventListener('abort', stop);
    };
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => (out = (out + d).slice(-TAIL)));
    child.on('error', (e) => {
      over();
      done({ ok: false, late: true, why: `${command.join(' ')}: ${e.message}` });
    });
    child.on('exit', (code) => {
      if (late || signal?.aborted) group('SIGKILL');
    });
    child.on('close', (code, sig) => {
      over();
      if (signal?.aborted) return fail(new Error('stopped'));
      done({ ok: code === 0 && !late, late, why: `${command.join(' ')}: ${late ? `still running after ${ms / 1000} s` : `exit ${code ?? sig}`}\n${out.trim()}` });
    });
  });
}

const INSTALL_MS = 10 * 60_000;

/**
 * Runs the `setup` of a repository that says one. Otherwise it installs a fresh worktree's npm dependencies, as its lockfile has them, so no
 * stage finds a checkout that can't build. Resolves to why it could not, or ''.
 * A repository without dependencies, or one that uses another package manager, is left as it is.
 */
export async function install(cwd, ms = INSTALL_MS) {
  let own;
  try {
    own = project(cwd);
  } catch (e) {
    return e.message;
  }
  if (own?.setup) {
    const r = await run(cwd, own.setup, ms);
    if (!r.ok) return r.why;
    // Left as it is, every step after this one would be blamed for it.
    const left = uncommitted(cwd);
    return left.length ? `\`${own.setup.join(' ')}\` changed or left files that git does not ignore: ${left.join(', ')}` : '';
  }
  const has = (f) => existsSync(join(cwd, f));
  if (!has('package.json') || ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].some(has)) return '';
  const p = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  if (![p.dependencies, p.devDependencies, p.optionalDependencies].some((d) => Object.keys(d ?? {}).length) && !p.workspaces) return '';
  const locked = has('package-lock.json') || has('npm-shrinkwrap.json');
  // Without a lockfile it writes none: that would be a change nobody asked for.
  const r = await run(cwd, ['npm', ...(locked ? ['ci'] : ['install', '--no-package-lock']), '--no-audit', '--no-fund'], ms);
  return r.ok ? '' : r.why;
}

/** What the tests step changed since `before`. */
export const changedSince = (cwd, before) => paths(cwd, 'diff', '--name-only', '--no-renames', '-z', before, 'HEAD');

/** Why the tests committed since `before` cannot be locked, or null. `said` is the step's { files, command }. */
export async function problemWith(cwd, before, said) {
  const dirty = git(cwd, 'status', '--porcelain');
  if (dirty) return `These changes are not committed:\n${dirty}`;
  const changed = changedSince(cwd, before);
  if (!changed.length) return 'No test was committed.';
  if (changed.includes(FILE)) return `You changed ${FILE}. Only a person may.`;
  const extra = changed.filter((f) => !said.files.includes(f));
  if (extra.length) return `You changed files that are not in \`files\`: ${extra.join(', ')}. Change tests and what only they use, nothing else, and list all of it.`;
  const own = project(cwd, before);
  if (!allowed(said.command, own)) return `\`command\` must be ${own ? `${own.test.join(' ')}, with more words after it if you like` : 'npm test, npm run <script> or node <file>'}, as a list of words. It was: ${JSON.stringify(said.command)}`;
  const r = await run(cwd, said.command);
  if (r.late) return `The command did not run to its end. ${r.why}`;
  if (r.ok) return `The new tests pass before the code is written, so they prove nothing. ${r.why}`;
  return null;
}

export const lock = (cwd, before, { command }) => ({ at: git(cwd, 'rev-parse', 'HEAD'), files: changedSince(cwd, before), command, script: script(cwd, command) });

/** Whether factory.json is another one than at the commit, in a commit or in the working copy. */
export const rewrote = (cwd, before) => paths(cwd, 'diff', '--name-only', '--no-renames', '-z', before, '--', FILE).length > 0 || changedSince(cwd, before).includes(FILE) || untracked(cwd).includes(FILE);

/** What the lock holds and the worktree no longer does; empty when it is kept. */
export function broken(cwd, { at, files, command, script: was }) {
  const there = new Set(paths(cwd, 'ls-tree', '-r', '--name-only', '-z', at));
  const held = project(cwd, at)?.locked ?? [];
  const kept = (f) => files.includes(f) || TEST_FILE.test(f) || held.some((p) => f === p || f.startsWith(`${p}/`));
  // Against the worktree, so an edit that was not committed counts too.
  const changed = paths(cwd, 'diff', '--name-only', '--no-renames', '-z', at).filter((f) => (there.has(f) ? kept(f) : held.some((p) => f === p || f.startsWith(`${p}/`))));
  let now;
  try {
    now = script(cwd, command);
  } catch {
    now = null;
  }
  return now === was ? changed : [...changed, 'the npm script that runs the tests (package.json)'];
}
