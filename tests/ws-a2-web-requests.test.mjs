// WS-A2, T4 (DP-028): while pull requests are restricted, a web request to a pull request path that is not a plain read is
// refused. Every option each program's table lists, and every shortened form of it, is run with one write to a pull
// request path (refused) and one write to an unrelated host (allowed), so that an option's value never hides the method
// or the address (W4-18), and a value of a known option is never taken for an address (W4-17).
import test from 'node:test';
import assert from 'node:assert/strict';
import { WEB_OPTIONS, webRequestChange } from '../src/lib/webrequest.mjs';

const PR = 'https://api.github.com/repos/o/r/pulls/3/merge';
const OTHER = 'https://example.com/api/items';
// How each program is called, how it writes, and where its address goes.
const PROGRAMS = {
  curl: { p: 'curl', write: ['-X', 'PUT'], at: (u) => [u], long: (n) => `--${n}` },
  wget: { p: 'wget', write: ['--method=PUT'], at: (u) => [u], long: (n) => `--${n}` },
  // HTTPie's method is a word of its own, which an option with a value before it takes, as HTTPie does: a body item writes.
  httpie: { p: 'http', write: [], at: (u) => [u, 'title=x'], long: (n) => `--${n}` },
  ps: { p: 'irm', write: ['-Method', 'Put'], at: (u) => [u], long: (n) => `-${n}` },
  az: { p: 'az', write: ['--method', 'put'], at: (u) => ['--uri', u], long: (n) => `--${n}`, before: ['rest'] },
};
const VALUE = { M: ['PUT'], B: ['x'], U: [OTHER], L: ['urls.txt'], E: ['tries=3'], V: ['v'], F: [], N: [] };
const run = (prog, words) => webRequestChange(PROGRAMS[prog].p, [...(PROGRAMS[prog].before ?? []), ...words]);

test('W4-17, W4-18: every listed option, with its value, keeps a pull request write refused and an unrelated write allowed', () => {
  const wrong = [];
  for (const [prog, { long, short }] of Object.entries(WEB_OPTIONS)) {
    const P = PROGRAMS[prog];
    const options = [...Object.entries(long).map(([n, k]) => [P.long(n), k]), ...Object.entries(short).map(([c, k]) => [`-${c}`, k])];
    for (const [opt, kind] of options) {
      const given = [opt, ...VALUE[kind]];
      for (const order of [[...given, ...P.write, ...P.at(PR)], [...P.write, ...P.at(PR), ...given]]) if (run(prog, order) !== 'pr') wrong.push(`allowed: ${P.p} ${order.join(' ')}`);
      if (kind !== 'L') for (const order of [[...given, ...P.write, ...P.at(OTHER)], [...P.write, ...P.at(OTHER), ...given]]) if (run(prog, order) !== null) wrong.push(`refused: ${P.p} ${order.join(' ')}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('W4-18: an option that takes no value, and any shortened name, never swallows the method, a pull request path or a variable', () => {
  const wrong = [];
  for (const [prog, { long }] of Object.entries(WEB_OPTIONS)) {
    const P = PROGRAMS[prog];
    const names = new Set(); for (const n of Object.keys(long)) for (let l = 1; l <= n.length; l++) names.add(n.slice(0, l));
    for (const n of names) {
      if (long[n] && 'MBULEV'.includes(long[n])) continue; // the full name of an option with a value takes the next word, as the program does
      const opt = P.long(n);
      const cases = [[opt, ...P.write, ...P.at(PR)]];
      if (!(prog === 'curl' && n === 'next')) { // after --next, curl makes a new request
        cases.push([...P.write, opt, ...P.at(PR)]);
        // PowerShell gives an unambiguous shortened name the next word, so there the request is left without an address.
        if (prog === 'curl' || prog === 'wget') cases.push([...P.write, opt, '$U'], [...P.write, opt, PR]);
      }
      for (const words of cases) if (run(prog, words) !== 'pr') wrong.push(`allowed: ${P.p} ${words.join(' ')}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('W4-18: the cases the review found', () => {
  const U = 'https://api.github.com/repos/o/r/pulls';
  for (const flag of ['--netrc', '--ssl', '--parallel', '--head', '--ftp-ssl-ccc', '--compressed', '-n']) assert.equal(webRequestChange('curl', [flag, '-X', 'PUT', `${U}/3/merge`]), 'pr', flag);
  assert.equal(webRequestChange('curl', ['-X', 'POST', '--netrc', '$U']), 'pr');
  assert.equal(webRequestChange('curl', ['-d', '@b', '--ssl', '$U']), 'pr');
  assert.equal(webRequestChange('curl', ['--netrc', '$U']), null, 'a read stays allowed');
  // W4-21: wget's switches that take a value only as --name=value; W4-22: PowerShell's -Name: value.
  for (const flag of ['--backups', '--report-speed', '--restrict-file-names']) assert.equal(webRequestChange('wget', [flag, '--method=PUT', `${U}/3/merge`]), 'pr', flag);
  assert.equal(webRequestChange('irm', ['-Method:', 'Post', U]), 'pr');
  assert.equal(webRequestChange('irm', ['-Method:', 'Get', U]), null);
});

test('W4-20: each request of a curl command is judged on its own; splatting and xargs leave the request unreadable', () => {
  const U = 'https://api.github.com/repos/o/r/pulls';
  assert.equal(webRequestChange('curl', ['-X', 'POST', U, '-d', '@b', '--next', '-X', 'GET', 'https://example.com']), 'pr');
  assert.equal(webRequestChange('curl', ['-X', 'PUT', `${U}/3/merge`, '-:', '-X', 'GET', 'https://example.com']), 'pr');
  assert.equal(webRequestChange('curl', ['https://example.com', '--next', '-X', 'PUT', `${U}/3/merge`]), 'pr');
  assert.equal(webRequestChange('curl', ['-X', 'POST', 'https://example.com/a', '--next', 'https://example.com/b']), null);
  assert.equal(webRequestChange('irm', ['@p']), 'pr');
  assert.equal(webRequestChange('irm', ['-Method', 'Post', '@p']), 'pr');
  assert.equal(webRequestChange('curl', ['-X', 'PUT'], { fed: true }), 'pr', 'xargs adds the address');
  assert.equal(webRequestChange('curl', ['-X', 'PUT', 'https://example.com/api'], { fed: true }), null);
  // W4-19: in a reading the lexer was unsure of, a request with an address of its own is judged by it.
  assert.equal(webRequestChange('irm', ['-Method', 'Post', 'https://example.com/api', '-Body'], { unsure: true }), null);
  assert.equal(webRequestChange('irm', ['-Method', 'Post', '-Uri'], { unsure: true }), 'pr');
  assert.equal(webRequestChange('irm', ['-Method', 'Post'], { unsure: true }), 'pr');
});
