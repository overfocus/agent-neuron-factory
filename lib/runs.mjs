// The runs on this machine, as files: every run keeps a run.json in its folder
// (runs/<name>/run.json), so anything can list the runs, find the desk of one
// that waits for a person, and see how one ended. Only the run itself writes it.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { desk } from './desk.mjs';

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Replaced in one rename, so a reader never sees half of it. Owner-only: a run.json holds its desk's token. */
export function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** How a run ended, in a line (`outcome`) and what there is to read (`detail`); `ok` is false when nothing came out. */
export function ending(result, code) {
  const traces = result?.traces ?? [];
  const said = traces.flatMap((t) => t.answers.map((a) => a.payload)).filter((p) => p && typeof p === 'object');
  const last = said.at(-1);
  if (code === 0 && last) {
    const detail = [last.why, last.report, ...(last.findings ?? [])].filter((s) => typeof s === 'string' && s);
    return { ok: true, outcome: last.outcome ?? (last.report ? 'report written' : 'finished'), detail, ...(last.costUsd && { costUsd: last.costUsd }) };
  }
  const failures = traces.flatMap((t) => t.failures ?? []).map((f) => (typeof f === 'string' ? f : [f.neuron, f.code, f.message].filter(Boolean).join(': ') || JSON.stringify(f)));
  return { ok: false, outcome: failures.length ? 'failed' : 'ended without an answer (a question nobody answered in a day ends this way)', detail: failures };
}

/** Every run that has a run.json and was not cleared, newest first, with where it stands: working, done, failed or interrupted. */
export function listRuns(runs) {
  if (!existsSync(runs)) return [];
  return readdirSync(runs, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !existsSync(join(runs, d.name, 'cleared')))
    .flatMap((d) => {
      const run = readJson(join(runs, d.name, 'run.json'));
      if (!run) return [];
      const status = run.ended ? (run.ok ? 'done' : 'failed') : alive(run.pid) ? 'working' : 'interrupted';
      return [{ ...run, name: d.name, dir: join(runs, d.name), status }];
    })
    .sort((a, b) => b.started - a.started);
}

/** The runs, each working one with the questions its desk holds (`waiting`). */
export async function withDesks(runs) {
  return Promise.all(
    listRuns(runs).map(async (run) => {
      if (run.status !== 'working' || !run.desk) return { ...run, waiting: [] };
      const s = await desk(run.desk, 'GET', '/state').catch(() => null);
      return { ...run, waiting: (s?.json?.items ?? []).filter((i) => i.status === 'waiting') };
    }),
  );
}
