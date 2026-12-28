// What a read-only stage may run in a shell. Claude Code asks this before every
// Bash call of such a stage (a PreToolUse hook, set in claude.mjs): the allowed
// tools are prefixes, and `git diff --output=<file>` has an allowed prefix and
// writes a file. One plain command from the stage's list passes; anything the
// shell would expand, chain or redirect does not.
import { pathToFileURL } from 'node:url';

const QUOTED = /'[^']*'|"[^"]*"/g;

/** Why the command is refused, or '' if it may run. `starts` are the allowed beginnings, such as `git diff`. */
export function refusal(command, starts) {
  const text = String(command ?? '').trim();
  const bare = text.replace(QUOTED, 'q');
  const doubled = (text.match(QUOTED) ?? []).filter((q) => q[0] === '"').join('');
  if (/[;&|<>`$\\{}*?[\]()\r\n'"]/.test(bare) || /[`$\\]/.test(doubled)) return 'one plain command at a time: no pipes, redirects, chains, variables or unquoted wildcards';
  const words = text.replace(QUOTED, (q) => q.slice(1, -1).replace(/\s+/g, '_')).split(/\s+/);
  if (!starts.some((s) => s.split(' ').every((w, i) => words[i] === w))) return `only these: ${starts.join(', ')}`;
  // Any shortening of --output too, in case a git takes one.
  if (words.some((w) => /^--ou(t(p(ut?)?)?)?(=|$)/.test(w))) return '--output writes a file';
  return '';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Exit code 2 refuses the call, and claude is told why. So does input that can't be read.
  let why = 'the command could not be read';
  try {
    let input = '';
    for await (const d of process.stdin) input += d;
    why = refusal(JSON.parse(input).tool_input.command, JSON.parse(process.argv[2]));
  } catch {}
  if (why) {
    console.error(`This stage is read-only: ${why}.`);
    process.exitCode = 2;
  }
}
