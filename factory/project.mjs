// How a repository that is not an npm project is tested. A person says it once, in `factory.json` at its root:
//
//   {
//     "test": "make test",              the command that runs every test, and fails when one does
//     "setup": "make deps",             optional: run once in each fresh worktree
//     "run": ["make", "clang++"],       optional: what else the agents may run; more words may follow each
//     "locked": ["Makefile", "third_party"]   optional: files and folders the builder may not change, besides the tests
//   }
//
// Commands are words with spaces between them: no quotes, no shell. The file is read from the commit and never from
// the working copy, and an agent that changes it ends its task: it says what agents may run. Without it, npm is used.
import { spawnSync } from 'node:child_process';

export const FILE = 'factory.json';
const KEYS = ['test', 'setup', 'run', 'locked'];
// Also what fits in `Bash(<words>:*)` and cannot say more than that there.
const WORD = /^[\w@%+=:./-]+$/;

const show = (cwd, at, file) => {
  // The listing first: only a file that is not there may count as none.
  const git = (...args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
    return r.stdout;
  };
  return git('ls-tree', '--full-tree', '--name-only', at, '--', file).trim() ? git('show', `${at}:${file}`) : undefined;
};

function words(key, said) {
  const list = typeof said === 'string' ? said.trim().split(/\s+/) : [];
  if (!list.length || !list.every((w) => WORD.test(w))) throw new Error(`${FILE}: \`${key}\` must be a command of plain words, without quotes or shell signs. It was: ${JSON.stringify(said)}`);
  return list;
}

/** What `factory.json` says at a commit, its commands as lists of words; undefined without one. Throws if it cannot be used. */
export function project(cwd, at = 'HEAD') {
  const text = show(cwd, at, FILE);
  if (text === undefined) return undefined;
  let said;
  try {
    said = JSON.parse(text);
  } catch (e) {
    throw new Error(`${FILE} is not JSON: ${e.message}`);
  }
  if (!said || typeof said !== 'object' || Array.isArray(said)) throw new Error(`${FILE} must be an object`);
  const odd = Object.keys(said).filter((k) => !KEYS.includes(k));
  if (odd.length) throw new Error(`${FILE}: not known: ${odd.join(', ')}. It may have ${KEYS.join(', ')}`);
  for (const k of ['run', 'locked']) if (said[k] !== undefined && !(Array.isArray(said[k]) && said[k].every((s) => typeof s === 'string' && s.trim()))) throw new Error(`${FILE}: \`${k}\` must be a list of texts`);
  return {
    test: words('test', said.test),
    setup: said.setup === undefined ? undefined : words('setup', said.setup),
    run: (said.run ?? []).map((r) => words('run', r)),
    locked: (said.locked ?? []).map((p) => p.trim().replace(/^\.\//, '').replace(/\/+$/, '')),
  };
}

/** The command that runs every test of the repository, or undefined if it does not say. */
export function testCommand(cwd, at = 'HEAD') {
  const own = project(cwd, at);
  if (own) return own.test;
  try {
    return JSON.parse(show(cwd, at, 'package.json')).scripts?.test ? ['npm', 'test'] : undefined;
  } catch {
    return undefined;
  }
}

/** The tools of a stage in this repository: where it says its own commands, those stand in for npm and node. */
export function toolsIn(cwd, tools) {
  const npm = (t) => /^Bash\((npm|node)\b/.test(t);
  if (!tools.some(npm)) return tools;
  const own = project(cwd);
  if (!own) return tools;
  return [...tools.filter((t) => !npm(t)), ...new Set([own.test, ...own.run].map((c) => `Bash(${c.join(' ')}:*)`))];
}
