// Test impact analysis: which files can change the result of a test?
//
// The answer for each test is its "closure": the test file, everything it imports directly or indirectly, the settings
// of its test runner, and any project file it names (fixtures, templates, scripts it starts). When something cannot be worked out, the
// closure is marked uncertain and then covers the whole project, so doubt always means more testing, never less.
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { globToRegExp, matchesAny, sha256, toPosix, uniq } from './util.mjs';

// Prose that programs do not read: documentation and notices. Notice files count only without an extension or with a text
// one (src/Notice.tsx is code). Other plain .txt files (requirements.txt) and MDX (compiled) are left out, and so are files
// that programs read as text: examples, samples, fixtures, snippets, templates, prompts, site content, skills, agents,
// commands, translations, contracts and schemas.
const PROSE = /\.(?:md|markdown|rst|adoc|asciidoc)$|(?:^|\/)(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS)(?:\.(?:md|txt|rst))?$/i;
const NOT_PROSE = /(?:^|\/)(?:examples?|samples?|fixtures?|__fixtures__|testdata|test-data|snippets?|templates?|prompts?|content|_posts|posts|skills?|agents?|commands?|locales?|i18n|translations?|contracts?)\/|(?:^|\/)(?:openapi|swagger|asyncapi)\b|schema|(?:^|\/)(?:SKILL|AGENT)\.md$/i;
export const isProse = (f) => PROSE.test(f) && !NOT_PROSE.test(f);
// Documentation a test or type check takes in only because its closure covers the whole project (inputs "**", the default,
// or a closure that is uncertain only because an import could not be found or is loaded by a computed name) is left out, so
// editing it neither selects the check nor makes its result invalid, when two things hold.
// - The check runs nothing but known test runners and type checkers (runsOnly): its command, with package scripts written out.
//   A command that runs anything else, such as a formatter or spelling checker over the project, make or a shell script, keeps
//   all documentation, because it may read it in ways no analysis sees. So does a command for several packages (workspaces,
//   --prefix, --filter, -r).
// - Nothing could read the document. The text of every project file that could read one (READS_NOTHING lists those that
//   cannot) and of the check's command is looked at; web addresses in it do not count. A document stays in when that
//   text mentions its file name or the name of a folder above it, or when a document that stays in mentions it. All
//   documentation stays in when any such text starts programs (a test could run a formatter or site generator that way), lists
//   folders or reads files by a pattern, mentions a documentation ending
//   ('.md', *.{md,mdx}, /\.mdx?$/, 'md'), runs documentation (doctests and similar tools), or is code in a language that is
//   not analysed (Rust, Go, Java and others can embed a document), or when the closure is uncertain for any other reason.
// A name put together only from data while the program runs is not seen. Documents that tests.mappings, the command or an input
// pattern other than the whole project give stay in. Lint, build, end-to-end and other checks keep everything.
const skipsProse = (unit) => ['test', 'types'].includes(unit.kind ?? 'test');
const WHOLE_PROJECT = /^(?:\.\/)?\*\*(?:\/\*)?$/;
const DOCTEST = /doctest(?!-modules\b|_optionflags|_encoding|-continue-on-failure|-report)|--doc\b|include_str|go:embed|sybil|markdown-docs|mktestdocs|phmdoctest|readme-assert|typescript-docs-verifier|embedme|codeblocks|byexample|pytest-examples|find_examples|markdown-exec|check-links|markdown-link/i;
const LISTING = /\b(?:readdirp?(?:Sync)?|readDir(?:Sync)?|opendir(?:Sync)?|listdir|scandir|iterdir|i?glob(?:Sync)?|rglob|walkSync|globby|fast-glob|fdir|klaw|ls-files)\b|\.walk\s*\(|\bos\.walk\b|\brequire\.context\b|\bDir\.(?:entries|children|each_child)\b|\bFiles\.(?:walk|list|newDirectoryStream)\b|\bfind\s+\.\s|\bgit\s+(?:ls|grep)\b|\bgrep\s+-\w*[rR]|\brg\s/i;
const STARTS = /\b(?:child_process|execa|tinyexec|nano-spawn|shelljs|cross-spawn|zx|Popen|pexpect|os\.(?:system|popen|spawn\w*|exec\w*|posix_spawn\w*)|pty\.spawn|Bun\.spawn(?:Sync)?|Deno\.(?:run|Command))\b|subprocess|(?<![\w$])\$\s*`/;
const SHELL_GLOB = /(?:^|[\s=(])["']?[\w./@-]*\*{1,2}(?:\/\*{1,2})?["']?(?=[\s;)]|$)/m; // a word ending in * or /**: it lists a folder; **/*.test.mjs does not
const ANY_DOC = /(?:(?<![\w$-])|%\(?\w*\)?s|\$\{?\w+\}?|\}|\$\d)\.(?:md|markdown|rst|adoc|asciidoc)x?\b|@\((?:\w+\|)*(?:md|markdown|rst|adoc|asciidoc)x?\b|\.\((?:\?:)?(?:\w+\|)*(?:md|markdown|rst|adoc|asciidoc)x?\b|\.\{[^}\n]*\b(?:md|markdown|rst|adoc|asciidoc)\b|['"`](?:md|mdx|markdown|rst|adoc|asciidoc)['"`]/i;
const NOTICE = /^(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS)$/i;
/**
 * Files that read nothing (documentation itself is skipped by isProse; Markdown that programs read is looked at): media, archives, lock files, ignore, attribute and editor settings, and the settings of
 * CI services, which CI runs and tests do not. Scripts in the folders of CI services are read.
 */
const READS_NOTHING = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|avi|wasm|exe|dll|so|dylib|class|pyc)$|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|uv\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|\.gitlab-ci\.yml|azure-pipelines\.ya?ml|\.travis\.yml|bitbucket-pipelines\.yml|Jenkinsfile|\.editorconfig|\.gitattributes|\.[\w-]*ignore|CODEOWNERS)$|^\.github\/(?:workflows\/[^/]+|dependabot|FUNDING|ISSUE_TEMPLATE\/[^/]+)\.ya?ml$|^\.circleci\/config\.ya?ml$|^\.gitlab\/ci\/[^/]+\.ya?ml$/i;
/** Test runners and type checkers that read only the code, settings and tests they are given (see runsOnly). */
const TEST_TOOLS = new Set(['jest', 'vitest', 'mocha', 'ava', 'tap', 'tape', 'uvu', 'jasmine', 'karma', 'pytest', 'py.test', 'tsc', 'vue-tsc', 'svelte-check', 'mypy', 'pyright', 'nose2']);
/** The command that a coverage or environment wrapper (c8, nyc, dotenv, env) runs after its own flags; w itself when there is none. A flag value that looks like a command makes it unknown. */
const unwrapped = (w) => {
  if (!['c8', 'nyc', 'dotenv', 'env'].includes(path.posix.basename(w[0].replace(/\\/g, '/')).replace(/\.(?:cmd|exe|ps1)$/i, ''))) return w;
  let k = 1; while (k < w.length && w[k] !== '--' && (w[k].startsWith('-') || /^[A-Za-z_]\w*=/.test(w[k]))) k++;
  if (w[k] === '--') k++;
  return k < w.length ? unwrapped(w.slice(k)) : [];
};
const testTool = (w) => {
  const name = path.posix.basename(w[0].replace(/\\/g, '/')).replace(/\.(?:cmd|exe|ps1)$/i, '');
  if (TEST_TOOLS.has(name)) return true;
  const inner = unwrapped(w); if (inner !== w) return inner.length > 0 && testTool(inner);
  if (['uv', 'poetry', 'pipenv', 'hatch', 'pdm', 'rye'].includes(name)) return w[1] === 'run' && w.length > 2 && testTool(w.slice(2));
  if (name === 'node' || name === 'tsx') { const valued = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader', '--env-file', '--conditions', '-C']); const arg = w.findIndex((x, k) => k > 0 && !x.startsWith('-') && !valued.has(w[k - 1])); const t = w.indexOf('--test'); return t > 0 && (arg < 0 || t < arg); } // --test for node, not for a script
  if (name === 'deno') return ['test', 'check'].includes(w[1]);
  if (/^(?:python[\d.]*|py)$/.test(name)) return w[1] === '-m' && ['pytest', 'unittest', 'mypy', 'pyright'].includes(w[2]);
  return false;
};
const UNANALYSED = /\.(?:rs|go|java|kt|kts|scala|groovy|cs|fs|vb|rb|php|lua|pl|swift|c|cc|cpp|cxx|h|hh|hpp|m|mm|ex|exs|erl|hs|clj|dart|zig|nim|jl|r|ml|elm|cr|coffee|ipynb)$/i;
const IMPORT_DOUBT = /loads modules by a computed name|imports ".*", which could not be found/;

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const PY = /\.pyi?$/i;
const MARKUP = /\.(?:html?|css|svg|xml|md|ya?ml)$/i; // can name other files
const SHELL = /\.(?:sh|bash|ps1|psm1|bat|cmd)$/i; // names files literally, unless a path is built from a variable
const OPAQUE = /\.(?:s[ac]ss|less|styl|rb|php|go|rs|java|kt|cs|lua|pl)$/i; // loads others in ways that are not worked out here
/** A script's own folder, written in the ways shells know. It is the same as a path beside the script. */
const HERE = /%~dp0\\?|\$PSScriptRoot[\\/]?|"?\$\(\s*dirname\s+(?:--\s+)?"?\$(?:0|\{BASH_SOURCE\[0\]\}|BASH_SOURCE)"?\s*\)"?\/?|\$\{0%\/\*\}\/?/g;
const JS_TRY = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.vue', '.svelte', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs', '/index.cjs'];
const BUILTIN = new Set(builtinModules);
/** Settings of test runners. They name setup files and plugins that every test depends on. */
const RUNNER = /(^|\/)(?:(?:vite|vitest|jest|playwright|cypress|babel|webpack|karma|ava|wdio)(?:\.[\w-]+)*\.config\.(?:[cm]?[jt]s|json)|\.mocharc(?:\.[cm]?js|\.json|\.ya?ml)?|\.babelrc(?:\.[cm]?js|\.json)?|package\.json)$/;
const MAX_TEXT = 2 * 1024 * 1024;

/**
 * Two copies of the source with the same length, so that positions match: `code` without comments, and `bare` without
 * comments and without the content of strings. Imports are looked for in `bare`, so an import written inside a string (a
 * fixture that a test writes) does not count, and their names are read from `code`. `open` says that the text ended
 * inside a comment or string, which means that something was misread.
 */
function stripJs(src) {
  const code = []; const bare = []; let i = 0; let open = false; let last = ''; const parts = []; // parts: the ${} parts of templates, [from, to)
  const keep = (from, to, blankBare) => { for (let k = from; k < to; k++) { const c = src[k]; code.push(c); bare.push(blankBare && c !== '\n' ? ' ' : c); } };
  const blank = (from, to) => { for (let k = from; k < to; k++) { const c = src[k] === '\n' ? '\n' : ' '; code.push(c); bare.push(c); } };
  const stringEnd = (from, q) => { // position behind the closing quote
    for (let k = from; k < src.length; k++) {
      if (src[k] === '\\') { k++; continue; }
      if (src[k] === q) return k + 1;
      if (src[k] === '\n' && q !== '`') return k;
      // Inside ${...} a template, a quoted string or a regular expression can hold any character, a backtick or a brace too.
      // A quote or a slash starts one only where an expression can start.
      if (q === '`' && src[k] === '$' && src[k + 1] === '{') {
        let depth = 1; let prev = '{'; k += 2; const at = k;
        while (k < src.length && depth) {
          const c = src[k]; const starts = /[(,=:[!&|?{};+\-*%~^<>]/.test(prev);
          if (c === '`' || ((c === '"' || c === "'") && starts)) { k = stringEnd(k + 1, c); prev = c; continue; }
          if (c === '/' && starts && src[k + 1] !== '/' && src[k + 1] !== '*') { let j = k + 1; let set = false; for (; j < src.length && src[j] !== '\n'; j++) { if (src[j] === '\\') { j++; continue; } if (src[j] === '[') set = true; else if (src[j] === ']') set = false; else if (src[j] === '/' && !set) break; } if (src[j] === '/') { k = j + 1; prev = '/'; continue; } }
          if (c === '{') depth++; else if (c === '}') depth--;
          if (!/\s/.test(c)) prev = c; k++;
        }
        if (!depth) parts.push([at, k - 1]);
        k--;
      }
    }
    open = true; return src.length;
  };
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1];
    if (c === '/' && n === '/') { const end = src.indexOf('\n', i); blank(i, end < 0 ? src.length : end); i = end < 0 ? src.length : end; continue; }
    if (c === '/' && n === '*') { const end = src.indexOf('*/', i + 2); if (end < 0) open = true; const to = end < 0 ? src.length : end + 2; blank(i, to); i = to; continue; }
    if (c === '/' && (/[(,=:[!&|?{};+\-*%~^<>]/.test(last) || !last || /\b(?:return|typeof|case|in|of|do|else|void|delete|await|yield)\s*$/.test(code.slice(-12).join('')))) {
      let j = i + 1; let set = false;
      for (; j < src.length && src[j] !== '\n'; j++) { if (src[j] === '\\') { j++; continue; } if (src[j] === '[') set = true; else if (src[j] === ']') set = false; else if (src[j] === '/' && !set) break; }
      if (src[j] === '/') { keep(i, j + 1, true); i = j + 1; last = '/'; continue; }
    }
    if (c === '"' || c === "'" || c === '`') { const end = stringEnd(i + 1, c); code.push(c); bare.push(c); keep(i + 1, Math.max(i + 1, end - 1), true); if (end - 1 > i) { code.push(src[end - 1]); bare.push(src[end - 1]); } i = Math.max(end, i + 1); last = c; continue; }
    if (!/\s/.test(c)) last = c;
    code.push(c); bare.push(c); i++;
  }
  return { code: code.join(''), bare: bare.join(''), open, parts };
}

/** The arguments of a call, split at the top level. `at` is the position behind the opening bracket. */
function callArgs(text, at) {
  const out = []; let depth = 0; let quote = null; let from = at;
  for (let i = at; i < text.length && i < at + 2000; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (c === ')' && !depth) { out.push(text.slice(from, i).trim()); return out.filter(Boolean); } else if (')]}'.includes(c)) depth--;
    else if (c === ',' && !depth) { out.push(text.slice(from, i).trim()); from = i + 1; }
  }
  return null;
}
/** Template texts with every changing part replaced by a star. Parts can hold templates of their own. */
function templates(code) {
  const out = [];
  const read = (i) => { // i is behind the opening quote. Returns the position behind the closing one
    let text = '';
    while (i < code.length) {
      const c = code[i];
      if (c === '\\') { text += code[i + 1] ?? ''; i += 2; continue; }
      if (c === '`') { out.push(text); return i + 1; }
      if (c !== '$' || code[i + 1] !== '{') { text += c; i++; continue; }
      let depth = 1; let quote = null; i += 2; text += '*';
      while (i < code.length && depth) {
        const x = code[i];
        if (quote) { if (x === '\\') i++; else if (x === quote || x === '\n') quote = null; i++; continue; }
        if (x === '`') { i = read(i + 1); continue; }
        if (x === '"' || x === "'") quote = x; else if (x === '{') depth++; else if (x === '}') depth--;
        i++;
      }
    }
    return i;
  };
  let quote = null;
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (quote) { if (c === '\\') i++; else if (c === quote || c === '\n') quote = null; i++; continue; }
    if (c === '`') { i = read(i + 1); continue; }
    if (c === '"' || c === "'") quote = c;
    i++;
  }
  return out;
}
/** bare with the ${} parts of templates (stripJs parts) put back from code: they are code, not text. Their own strings stay blank. */
function withTemplateCode(code, bare, parts) {
  const b = bare.split('');
  for (const [from, to] of [...parts].sort((x, y) => x[0] - y[0])) { const s = stripJs(code.slice(from, to)); if (s.bare.length === to - from) for (let k = from; k < to; k++) b[k] = s.bare[k - from]; } // a part inside a part comes later
  return b.join('');
}
/** Could this text be the name of a file? Sentences and addresses are left out. */
const pathLike = (x) => /[/\\]|\.\w+$/.test(x) && x.length <= 240 && !/[\n<>|"':;=,!#&]/.test(x) && (!/\s/.test(x) || /\.\w+$/.test(x));
// Top-level names of the Python standard library that projects most often also use for their own files.
const PY_STD = new Set(('__future__ abc argparse array ast asyncio base64 bisect builtins calendar cmd code codecs collections concurrent configparser contextlib contextvars copy csv ctypes curses dataclasses datetime dbm decimal difflib dis email encodings enum errno faulthandler filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib gzip hashlib heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox math mimetypes mmap multiprocessing netrc numbers operator optparse os pathlib pdb pickle pkgutil platform plistlib poplib posixpath pprint profile pstats queue quopri random re readline reprlib resource sched secrets select selectors shelve shlex shutil signal site smtplib socket socketserver sqlite3 ssl stat statistics string struct subprocess sys sysconfig tarfile tempfile textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc types typing unicodedata unittest urllib uuid venv warnings wave weakref webbrowser winreg wsgiref xml xmlrpc zipapp zipfile zipimport zlib zoneinfo').split(' '));
const literal = (a) => /^(['"`])((?:(?!\1)[^\\$]|\\.)*)\1$/.exec(a)?.[2] ?? null;

/** Runner settings as text with quoted names: <rootDir>, YAML values, list items and flow lists. */
const unq = (x) => x.trim().replace(/^(['"])(.*)\1$/, '$2');
const settingsText = (src) => src.replace(/<rootDir>\/?/g, './').replace(/(?:^|[ \t]+)#[^\n'"]*$/gm, '').replace(/\[[^\]]*\]/g, (m) => m.replace(/\s*\n\s*/g, ' '))
  .replace(/^([ \t]*-?[ \t]*[\w-]+[ \t]*:[ \t]*)\[([^\]\n]*)\][ \t]*$/gm, (m, k, l) => `${k}${l.split(',').map((x) => `"${unq(x)}"`).join(', ')}`)
  .replace(/^([ \t]*-?[ \t]*[\w-]+[ \t]*:[ \t]*)([^'"\s[{][^\n#]*)$/gm, '$1"$2"')
  .replace(/^([ \t]*-[ \t]+)([^'"\s][^\n#:]*)$/gm, '$1"$2"');
/** Names of files in strings: whole paths, paths put together from parts, and paths with a changing part as a pattern. */
// A text with spaces is a command when its first word is a program or a file; otherwise it is a sentence, such as a message or a
// usage line. File names in a sentence are only mentioned: nothing is read or run because of them.
const COMMAND_WORD = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:(?:exec|env|cross-env|time|nohup|sudo|c8|nyc|npx|xvfb-run)\s+(?:-\S+\s+)*)*(?:[A-Za-z_]\w*=\S*\s+)*(?:node|nodejs|npm|npx|pnpm|yarn|bun|bunx|deno|tsx|ts-node|python[\d.]*|py|pip\d?|pytest|uv|poetry|pdm|bash|sh|zsh|dash|pwsh|powershell|cmd|git|make|docker|code|go|cargo|dotnet|java|ruby|php|perl|[\w@.~-]*[\\/][\w@.\\/-]*|[\w@.-]+\.(?:[cm]?[jt]s|py|sh|bash|ps1|cmd|bat|exe))(?:\s|$)/;
// Each part of a command line counts (cd tools && node run.mjs), and so do node's options that load a module (NODE_OPTIONS).
const COMMAND = { test: (s) => /(?:^|\s)--(?:import|require|loader|experimental-loader)[\s=]|(?:^|\s)-r\s+\S/.test(s) || s.split(/&&|\|\||[;|]/).some((x) => COMMAND_WORD.test(x.replace(/^\s*cd\s+\S+\s*$/, ''))) };
// Calls that run what they are given. Every name in their arguments is run, or used by what runs.
// Calls that list a folder.
const LISTS = /(?<![\w$])(?:[\w$]+\.)*(?:readdirp?(?:Sync)?|opendir(?:Sync)?|i?glob(?:Sync)?|globby(?:Sync)?|fastGlob|fg|walk(?:Sync)?|listdir|scandir|rglob|iterdir)\s*\(/g;
const RUNS = /(?<![\w$])(?:(?:[\w$]+\.)*(?:exec(?:Sync|File|FileSync)?|spawn(?:Sync)?|fork|execa(?:Sync|Command|Node)?|Worker|Popen)|(?:subprocess|os)\.(?:run|call|check_call|check_output|system|popen))\s*\(/g;
// bare: the same text with strings blanked (JavaScript), so that a call written inside a string, such as a fixture a test
// writes, is not taken for one the file makes.
function fileNames(code, { python = false, bare = code } = {}) {
  const names = new Set(); const patterns = new Set(); let everything = false; const run = new Set(); const said = new Set(); const listed = new Set();
  // A pattern says something only with a fixed folder or a fixed start of the name. "*/*.md" fits nearly any file of that
  // kind, and such names are mostly made for writing. They are left to the full run before delivery.
  const specific = (x) => x.split('/').some((s) => s && !/[*?]/.test(s) && !/^\.{1,2}$/.test(s)) || /^[^*?.][^*?]*[*?]/.test(x.split('/').at(-1));
  const add = (v) => { const x = v.replace(/\\\\/g, '/'); if (!/[*?]/.test(x)) names.add(x); else if (specific(x)) patterns.add(x); };
  for (const m of code.matchAll(/(['"])((?:(?!\1)[^\\\n]|\\.){2,240})\1/g)) if (/[./\\]/.test(m[2]) && !/[<>|{}]/.test(m[2])) {
    if (!/\s/.test(m[2])) { add(m[2]); continue; }
    const command = COMMAND.test(m[2]);
    for (const w of m[2].split(/\s+/)) if (pathLike(w) && /\w/.test(w)) { if (command) { add(w); run.add(w.replace(/\\\\/g, '/')); } else said.add(w.replace(/\\\\/g, '/')); }
  }
  // Names in the arguments of a call that lists a folder, also through a constant of the same file.
  const exprs = new Map([...code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]{1,300})/g)].map((m) => [m[1], m[2]]));
  for (const m of bare.matchAll(LISTS)) { const at = m.index + m[0].length; const end = callArgsEnd(code, at); if (end < 0) continue; const text = code.slice(at, end); const more = [...text.matchAll(/[A-Za-z_$][\w$]*/g)].map((x) => exprs.get(x[0]) ?? '').join('\n'); for (const s of `${text}\n${more}`.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.){1,240})\1/g)) listed.add(s[2].replace(/\\\\/g, '/')); }
  // Names in the arguments of a call that runs something.
  // Quoted texts anywhere in them count, also those inside the ${} parts of a template (`node ${path.join(root, 'tools')}`).
  // A constant of the file in them counts like its expression (const CLI = `${root}/bin/${name}.mjs`; spawn(node, [CLI])).
  for (const m of bare.matchAll(RUNS)) { const at = m.index + m[0].length; const end = callArgsEnd(code, at); if (end < 0) continue; const args = code.slice(at, end); const text = `${args}\n${[...args.matchAll(/[A-Za-z_$][\w$]*/g)].map((x) => exprs.get(x[0]) ?? '').join('\n')}`; for (const s of [...text.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.){1,240})\1/g), ...text.matchAll(/(['"])((?:(?!\1)[^\\\n]|\\.){1,240})\1/g)]) { for (const w of s[2].split(/\s+/)) if (pathLike(w) || /^[\w@.-]+$/.test(w)) run.add(w.replace(/\\\\/g, '/')); if (s[1] === '`') for (const x of templates(s[0])) for (const w of x.split(/\s+/)) if (pathLike(w)) run.add(w.replace(/\\\\/g, '/')); } }
  if (!python) for (const x of templates(code)) if (pathLike(x) && /\w/.test(x)) add(x);
  if (python) for (const m of code.matchAll(/\b[fF](['"])((?:(?!\1)[^\\\n]|\\.){2,240})\1/g)) { const x = m[2].replace(/\{[^}]*\}/g, '*'); if (pathLike(x) && /\w/.test(x)) add(x); }
  // Names kept in a constant of the same file count like the text itself.
  const consts = new Map([...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\n]{1,200})\2\s*[;\n]/g)].map((m) => [m[1], m[3]]));
  // path.join(here, 'fixtures', name): the known parts are kept, an unknown one in between can be anything.
  for (const m of bare.matchAll(/\b(?:exec(?:Sync)?|join|resolve|joinpath|readdir(?:Sync)?|opendir(?:Sync)?|listdir|scandir|readFile(?:Sync)?|createReadStream|openSync|open|existsSync|Path|URL|spawn(?:Sync)?|execFile(?:Sync)?|fork|globSync|glob)\s*\(/g)) {
    const args = callArgs(code, m.index + m[0].length); if (!args?.length) continue;
    const listing = /^(?:readdir|opendir|listdir|scandir)/.test(m[0]); if (listing && /^(?:__dirname|import\.meta\.dirname|process\.cwd\(\)|os\.getcwd\(\)|(['"])\.?\/?\1)$/.test(args[0])) everything = true;
    const parts = args.map((x) => literal(x) ?? consts.get(x) ?? (/^`/.test(x) ? templates(x)[0] ?? null : null)); const known = parts.findIndex((x) => x !== null); if (known < 0) continue;
    const joined = /^(?:join|resolve|joinpath)/.test(m[0]) ? parts.slice(known).map((x) => x ?? '*').join('/').replace(/(?:\/\*)+$/, '/') : parts[known];
    // A command line names its programs and files as words.
    if (joined && /^(?:exec|spawn)/.test(m[0]) && /\s/.test(joined)) { for (const w of joined.split(/\s+/)) if (pathLike(w) && /\w/.test(w)) { add(w); run.add(w.replace(/\\\\/g, '/')); } continue; }
    if (joined && /^(?:exec|spawn|execFile|fork)/.test(m[0])) run.add(joined.replace(/\/{2,}/g, '/'));
    if (joined && joined !== '.' && joined !== '..' && !/[\n<>|:]/.test(joined)) add(joined.replace(/\/{2,}/g, '/'));
  }
  if (python) for (const m of code.matchAll(/(?:\/\s*[fr]?(['"])[^'"\n]+\1\s*)+/g)) add([...m[0].matchAll(/(['"])([^'"\n]+)\1/g)].map((x) => x[2]).join('/').replace(/\{[^}]*\}/g, '*'));
  for (const w of said) if (names.has(w)) said.delete(w);
  return { names: [...names], patterns: [...patterns], everything, run, listed, said: [...said] };
}

// Calls that write, make or remove files. A path given to them, and text they write, is output: no file is read through it.
const WRITES = /(?<![\w$])(?:[\w$]+\.)*(?:write\w*|append\w*|mkdir\w*|mkdtemp\w*|rm|rmSync|rmdir\w*|unlink\w*|outputFile\w*|outputJson\w*|ensureDir\w*|emptyDir\w*)\s*\(/g;
// An argument that is only a path or a text: a literal, a template with plain names in it, a name, or path.join/resolve of those.
// Anything else, such as a call that reads a file to write its content, stays.
const SIMPLE = String.raw`(?:'[^'\n]*'|"[^"\n]*"|\`[^\`$]*(?:\$\{[\w$.]+\}[^\`$]*)*\`|[\w$.]+)`;
const PLAIN_ARG = new RegExp(`^(?:${SIMPLE}|(?:path\\.(?:posix\\.)?)?(?:join|resolve)\\(\\s*${SIMPLE}(?:\\s*,\\s*${SIMPLE})*\\s*\\))$`);
/** code and bare with the plain arguments of calls that write blanked, so that their names are not taken for files read. */
function withoutOutput(code, bare) {
  const c = code.split(''); const b = bare.split('');
  for (const m of bare.matchAll(WRITES)) {
    const at = m.index + m[0].length; const end = callArgsEnd(code, at); if (end < 0) continue;
    let from = at; const args = callArgs(code, at) ?? [];
    for (const a of args) { const i = code.indexOf(a, from); if (i < 0 || i > end) break; from = i + a.length; if (PLAIN_ARG.test(a)) for (let k = i; k < i + a.length; k++) if (c[k] !== '\n') { c[k] = ' '; b[k] = ' '; } }
  }
  return { code: c.join(''), bare: b.join('') };
}
const LOADER = /(?<![\w$.])(?:import|require|require\.resolve|import\.meta\.resolve|jest\.(?:mock|doMock|unstable_mockModule|requireActual|requireMock)|vi\.(?:mock|doMock|importActual|importMock)|createRequire\s*\([^)]*\))\s*\(/g;
function parseJs(src, file = 'x.mjs') {
  const specs = new Set(); const patterns = new Set(); let dynamic = false; const computed = []; let scope = null;
  const stripped = stripJs(src); const { code, open } = stripped; if (open) dynamic = true;
  const bare = withTemplateCode(code, stripped.bare, stripped.parts); // the ${} parts of templates are code
  const env = () => ({ dir: path.posix.dirname(file), file, scope: (scope ??= pathScope(code, bare)) });
  const quoted = (at) => /^(['"])((?:(?!\1)[^\\\n]|\\.)*)\1/.exec(code.slice(at, at + 400))?.[2];
  for (const m of bare.matchAll(/\b(?:from|import)\s*(?=['"])/g)) { const name = quoted(m.index + m[0].length); if (name) specs.add(name); }
  // A module is known only when its name is one complete text. A template with changing parts is a pattern of files.
  // Everything else is worked out while the program runs.
  for (const m of bare.matchAll(LOADER)) {
    const args = callArgs(code, m.index + m[0].length); if (args && !args.length) continue;
    const name = args && literal(args[0]); const shape = !name && args && /^`[^`]*`$/.test(args[0]) ? templates(args[0])[0] : null;
    if (name) { specs.add(name); continue; }
    if (shape && /^\.{1,2}\/.+\w/.test(shape)) { patterns.add(shape); continue; }
    const values = args?.length ? loaderValues(code, bare, args[0], m.index, env()) : null;
    if (!values) { dynamic = true; continue; }
    for (const v of values) if (v.lit !== undefined) specs.add(v.lit); else computed.push(v);
  }
  if (/\bimport\.meta\.glob\b|\brequire\.context\b/.test(bare)) dynamic = true;
  for (const m of bare.matchAll(/(?:(?:const|let|var)\s+([\w$]+)\s*=\s*)?(?:[\w$]+\.)?createRequire\s*\(/g)) { const end = callArgsEnd(bare, m.index + m[0].length); if (m[1] !== 'require' && !(end >= 0 && /^\s*\(/.test(bare.slice(end + 1)))) dynamic = true; }
  const out = withoutOutput(code, bare); const named = fileNames(out.code, { bare: out.bare });
  // A module in a folder outside the project is not the project's, unless the file copies files there (a copy call, or git or
  // tar in a command it runs): then it may be a copy of a project file, which cannot be told.
  if (computed.some((v) => v.outside) && (/(?<![\w$])(?:[\w$]+\.)*(?:cpSync|cp|copyFileSync|copyFile|copySync|copy|symlinkSync|symlink|linkSync|link)\s*\(/.test(bare) || ['archive', 'clone', 'worktree', 'tar', 'checkout-index', 'read-tree', 'cp', 'rsync', 'robocopy', 'xcopy', 'ditto', 'Copy-Item', 'copy'].some((w) => named.run.has(w)))) dynamic = true;
  return { specs: [...specs], ...named, imported: [...patterns], dynamic, computed };
}

// Paths that a module builds for import() or require() from parts that can be worked out: its own folder, fixed names, path
// functions, constants of the same file, and a wrapper function called with fixed names. A value is
//   { at: 'a/b' }    exactly this path, from the top of the project ('..' at the start: outside it)
//   { tail: 'a/b' }  a path that ends like this; what comes before is not known
//   { lit: 'x' }     a fixed text
//   { outside: true } somewhere outside the project: a temporary folder
// or null when it cannot be worked out. Anything not understood is null, so the import stays a doubt.
const ID = '[A-Za-z_$][\\w$]*';
function exprEnd(bare, from) { // the end of an expression: a ; , or line end outside brackets
  let depth = 0;
  for (let i = from; i < bare.length; i++) {
    const c = bare[i]; if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) { if (!depth) return i; depth--; }
    else if (!depth && c === '\n' && (/[-+*/%&|^?:.,=<>!~]\s*$/.test(bare.slice(Math.max(from, i - 40), i)) || /^\s*(?:[-+*/%&|^?:.,=<>]|\?\?|instanceof\b|in\b)/.test(bare.slice(i + 1, i + 40)))) continue;
    else if (!depth && (c === ';' || c === ',' || c === '\n')) return i;
  }
  return bare.length;
}
function blockEnd(bare, open) { let depth = 0; for (let i = open; i < bare.length; i++) { if (bare[i] === '{') depth++; else if (bare[i] === '}' && --depth === 0) return i; } return bare.length; }
/** What a module's text says about its names: constants with their expressions, names bound in other ways, and wrapper functions. */
function pathScope(code, bare) {
  const consts = new Map(); const bound = new Set(); const wrappers = [];
  for (const m of bare.matchAll(new RegExp(`\\bconst\\s+(${ID})\\s*=\\s*`, 'g'))) { const from = m.index + m[0].length; (consts.get(m[1]) ?? consts.set(m[1], []).get(m[1])).push(code.slice(from, exprEnd(bare, from)).trim()); }
  const names = (t) => { for (const w of t.match(new RegExp(ID, 'g')) ?? []) bound.add(w); };
  for (const m of bare.matchAll(new RegExp(`\\b(?:let|var)\\s+(${ID})`, 'g'))) bound.add(m[1]);
  for (const m of bare.matchAll(/\b(?:const|let|var)\s*[{[]([^}\]]*)[}\]]/g)) names(m[1]);
  for (const m of bare.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) names(m[1]);
  // Parameter lists with brackets inside, such as a default value (dir = process.cwd()): every name in them counts as bound.
  for (const m of bare.matchAll(/\)\s*(?:=>|\{)/g)) { let depth = 0; let i = m.index; for (; i >= 0; i--) { if (bare[i] === ')') depth++; else if (bare[i] === '(' && --depth === 0) break; } if (i >= 0 && /[()]/.test(bare.slice(i + 1, m.index))) names(bare.slice(i + 1, m.index)); } // strings are blanked in bare
  for (const m of bare.matchAll(/\bimport\s+([\w$\s{},*]+?)\s+from\b/g)) names(m[1].replace(/\bas\b/g, ''));
  const pathFns = new Set(); for (const m of code.matchAll(/\b(?:import\s*\{([^}]*)\}\s*from\s*|(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*)(['"])(?:node:)?path(?:\/posix)?\3|(?:const|let|var)\s*\{([^}]*)\}\s*=\s*path\b(?!\s*[.(])/g)) for (const x of (m[1] ?? m[2] ?? m[4]).split(',')) { const n = x.trim().split(/\s+as\s+|\s*:\s*/).map((y) => y.trim()); if (n[0]) pathFns.add(`${n.at(-1)}=${n[0]}`); }
  for (const m of bare.matchAll(new RegExp(`(${ID})\\s*=>`, 'g'))) bound.add(m[1]);
  for (const m of bare.matchAll(new RegExp(`\\b(?:catch|for)\\s*(?:await\\s*)?\\(\\s*(?:const|let|var)?\\s*(${ID})`, 'g'))) bound.add(m[1]);
  for (const m of bare.matchAll(new RegExp(`\\bfunction\\b\\s*${ID}?\\s*\\(([^()]*)\\)`, 'g'))) names(m[1]);
  for (const m of bare.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:async\\s+)?(?:\\(\\s*(${ID})\\s*\\)|(${ID}))\\s*=>\\s*`, 'g'))) {
    const at = m.index + m[0].length; const end = bare[at] === '{' ? blockEnd(bare, at) : exprEnd(bare, at); wrappers.push({ name: m[1], param: m[2] ?? m[3], def: m.index + m[0].indexOf(m[1], 5), from: at, to: end, open: /\bexport\s*$/.test(bare.slice(Math.max(0, m.index - 20), m.index)) });
  }
  // A function that is exported, or written where a value goes (a callback, module.exports = function), can be called from
  // elsewhere: its calls here are not all of them.
  for (const m of bare.matchAll(new RegExp(`\\b(?:async\\s+)?function\\s+(${ID})\\s*\\(\\s*(${ID})\\s*\\)\\s*\\{`, 'g'))) { const open = m.index + m[0].length - 1; const before = bare.slice(0, m.index).trimEnd().slice(-40); wrappers.push({ name: m[1], param: m[2], def: m.index + m[0].indexOf(m[1], 8), from: open, to: blockEnd(bare, open), open: /\bexport(?:\s+default)?(?:\s+async)?$/.test(before) || !(before === '' || /[;{}]$/.test(before)) }); }
  for (const w of wrappers) { const p = w.param.replace(/\$/g, '\\$'); w.changed = new RegExp(`(?<![\\w$.])${p}\\s*(?:[-+*/%&|^]|\\*\\*|\\?\\?|&&|\\|\\|)?=(?![=>])|(?<![\\w$.])${p}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${p}(?![\\w$])|\\b(?:const|let|var)\\s+${p}(?![\\w$])`).test(bare.slice(w.from, w.to)); }
  return { consts, bound, wrappers, pathFns };
}
const TMP = /^(?:await\s+)?(?:os\.tmpdir|tmpdir|(?:fs\.|fsp\.|fs\.promises\.)?mkdtemp(?:Sync)?)\s*\(/;
const tailOf = (x) => { const n = path.posix.normalize(x); return n === '.' ? '' : n.replace(/^(?:\.\.(?:\/|$))+/, ''); };
function joinValue(parts, resolve) {
  let v = null;
  for (const [i, p] of parts.entries()) {
    if (!p) { v = { tail: '' }; continue; } // an unknown part: what came before no longer matters
    if (p.outside) { v = p; continue; }
    if (p.at !== undefined) { if (i === 0 || resolve) { v = { at: p.at }; continue; } return null; }
    if (p.tail !== undefined) { v = v?.outside && !resolve ? v : { tail: p.tail }; continue; }
    const abs = /^(?:\/|[A-Za-z]:[\\/])/.test(p.lit);
    if (i === 0) { if (abs) return null; v = { tail: tailOf(p.lit) }; continue; } // relative to the working folder: only its end is known
    if (abs) { if (resolve) return null; }
    if (v.outside) continue;
    v = v.at !== undefined ? { at: path.posix.join(v.at, p.lit) } : { tail: tailOf(v.tail ? `${v.tail}/${p.lit}` : p.lit) };
  }
  return v;
}
function pathValue(expr, env, depth = 0) {
  if (depth > 12 || expr == null) return null;
  let e = expr.trim().replace(/^await\s+/, '');
  while (e.startsWith('(') && callArgsEnd(e, 1) === e.length - 1) e = e.slice(1, -1).trim();
  const lit = literal(e); if (lit !== null) return { lit: lit.replace(/\\\\/g, '/') };
  const next = (x) => pathValue(x, env, depth + 1);
  let m;
  if ((m = /^`file:\/\/\/?\$\{([\s\S]*)\}`$/.exec(e)) && !/\$\{/.test(m[1])) return next(m[1]);
  if ((m = /^([\s\S]+?)\s*\.\s*(?:href|pathname|toString\(\s*\))$/.exec(e))) return next(m[1]);
  if ((m = /^([\s\S]+?)\s*\.\s*replace(?:All)?\(\s*(?:\/\\\\\/g|'\\\\'|"\\\\")\s*,\s*(['"])\/\2\s*\)$/.exec(e))) return next(m[1]);
  const own = (x) => env.scope.consts.has(x) || env.scope.bound.has(x);
  if (/^(?:__dirname|import\.meta\.dirname)$/.test(e) && !own(e)) return { at: env.dir };
  if (/^(?:__filename|import\.meta\.filename|import\.meta\.url)$/.test(e) && !own(e)) return { at: env.file };
  if (/^(?:os\.)?tmpdir\s*\(\s*\)$/.test(e)) return { outside: true };
  if ((m = /^(?:(?:fs|fsp|fs\.promises)\.)?mkdtemp(?:Sync)?\s*\(/.exec(e))) { const args = callArgs(e, m[0].length); return args?.length && callArgsEnd(e, m[0].length) === e.length - 1 && next(args[0])?.outside ? { outside: true } : null; }
  if ((m = new RegExp(`^(${ID})$`).exec(e))) {
    if (env.params?.has(m[1])) return env.params.get(m[1]);
    const defs = env.scope.consts.get(m[1]); if (!defs || env.scope.bound.has(m[1])) return null;
    const vals = defs.map(next); if (vals.length === 1) return vals[0];
    return vals.every((v) => v?.outside) ? { outside: true } : null;
  }
  if ((m = /^new\s+URL\s*\(/.exec(e))) {
    const args = callArgs(e, m[0].length); if (!args || callArgsEnd(e, m[0].length) !== e.length - 1) return null;
    if (args.length === 1) return next(args[0]);
    const a = literal(args[0]); return a !== null && /^import\.meta\.url$/.test(args[1]) ? { at: path.posix.join(env.dir, a) } : null;
  }
  if ((m = new RegExp(`^((?:${ID}\\.)*${ID})\\s*\\(`).exec(e))) {
    const at = m[0].length; const args = callArgs(e, at); if (!args || callArgsEnd(e, at) !== e.length - 1) return null;
    const fn = m[1].split('.').at(-1); const owner = m[1].split('.').slice(0, -1).join('.');
    if (['pathToFileURL', 'fileURLToPath', 'String', 'normalize', 'toNamespacedPath'].includes(fn) && args.length === 1) return next(args[0]);
    const pathFn = (name) => (owner ? /^path(?:\.posix)?$/.test(owner) && fn === name : env.scope.pathFns.has(`${fn}=${name}`));
    if (pathFn('join') || pathFn('resolve')) return joinValue(args.map(next), pathFn('resolve'));
    if (pathFn('dirname') && args.length === 1) { const v = next(args[0]); if (!v) return null; if (v.outside) return v; if (v.at !== undefined) return { at: path.posix.dirname(v.at) }; const t = v.tail ?? v.lit; return t && t.includes('/') ? { tail: path.posix.dirname(t) } : { tail: '' }; }
  }
  return null;
}
/** The end of a call's arguments: the position of its closing bracket. */
function callArgsEnd(text, at) {
  let depth = 0; let quote = null;
  for (let i = at; i < text.length; i++) { const c = text[i]; if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; } if (c === '"' || c === "'" || c === '`') quote = c; else if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) { if (!depth) return i; depth--; } }
  return -1;
}
/**
 * The value of the argument of a loader call at `pos`, with a wrapper's parameter worked out from the calls of that wrapper.
 * Returns a list of values (one per call of a wrapper), or null when it cannot be worked out.
 */
function loaderValues(code, bare, arg, pos, env) {
  const w = env.scope.wrappers.filter((x) => pos >= x.from && pos <= x.to).sort((a, b) => a.to - a.from - (b.to - b.from))[0];
  if (!w || !new RegExp(`(?<![\\w$.])${w.param.replace(/\$/g, '\\$')}(?![\\w$])`).test(arg)) { const v = pathValue(arg, env); return v ? [v] : null; }
  if (w.open || w.changed) return null;
  // The parameter only in the loader's argument: anywhere else in the body it could be bound again or changed (an inner
  // parameter, a for head, a destructuring assignment).
  const uses = (s) => (s.match(new RegExp(`(?<![\\w$.])${w.param.replace(/\$/g, '\\$')}(?![\\w$])`, 'g')) ?? []).length;
  if (uses(bare.slice(w.from, w.to)) !== uses(bare.slice(pos, callArgsEnd(bare, bare.indexOf('(', pos) + 1) + 1))) return null;
  const out = [];
  for (const m of bare.matchAll(new RegExp(`(?<![\\w$.])${w.name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'))) {
    if (m.index === w.def) continue; // its definition
    const after = bare.slice(m.index + m[0].length);
    if (!/^\s*\(/.test(after)) return null; // passed on as a value: its calls are not all known
    const open = m.index + m[0].length + /^\s*\(/.exec(after)[0].length; const args = callArgs(code, open); if (!args?.length) return null;
    const p = pathValue(args[0], env); if (!p) return null;
    const v = pathValue(arg, { ...env, params: new Map([[w.param, p]]) }); if (!v) return null; out.push(v);
  }
  return out.length ? out : null; // no call here: it is called from elsewhere, or not at all
}

function parsePy(src) {
  const specs = new Set(); const code = src.replace(/^\s*#.*$/gm, '');
  for (const m of code.matchAll(/(?:^|[;:])[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#;]+)/gm)) {
    specs.add(m[1]);
    for (const n of m[2].replace(/[()]/g, '').split(',')) { const name = n.trim().split(/\s+as\s+/)[0].trim(); if (/^\w+$/.test(name)) specs.add(`${m[1]}${m[1].endsWith('.') ? '' : '.'}${name}`); }
  }
  for (const m of code.matchAll(/(?:^|[;:])[ \t]*import[ \t]+([^\n#;]+)/gm)) for (const n of m[1].split(',')) { const name = n.trim().split(/\s+as\s+/)[0].trim(); if (/^[\w.]+$/.test(name)) specs.add(name); }
  return { specs: [...specs], ...fileNames(code, { python: true }), dynamic: /\b(?:import_module|__import__|spec_from_file_location|run_path|run_module)\s*\(/.test(code) };
}

/** Files that change what a user sees, when a visual check does not name its own inputs. */
export const FRONTEND_GLOBS = ['**/*.{tsx,jsx,vue,svelte,astro,html,htm,css,scss,sass,less,styl}', '**/{components,pages,views,screens,layouts,styles,public,assets}/**'];
/**
 * The changed files that can change a screen, for a visual check. Its own inputs are the project's frontend patterns;
 * without them (or with the default "**") the patterns above are used. Data files and Markdown are left out either way.
 */
export function frontendChanges(changed, unit = {}) {
  const own = Array.isArray(unit.inputs) && unit.inputs.length && !(unit.inputs.length === 1 && unit.inputs[0] === '**') ? unit.inputs : FRONTEND_GLOBS;
  return changed.filter((f) => matchesAny(f, own) && !/\.(?:md|mdx|txt)$/i.test(f) && !/(^|\/)\.devpilot\//.test(f));
}

const uniqList = (l) => [...new Set(l)];
/** JSON with comments to plain JSON: comments outside strings are removed, and commas before a closing bracket. */
function stripJsonc(src) {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') { let j = i + 1; while (j < src.length && src[j] !== '"' && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1; out += src.slice(i, j + 1); i = j; }
    else if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; out += '\n'; }
    else if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 1; }
    else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}
export class ImpactGraph {
  /** files: every project file, as forward-slash paths relative to dir. */
  constructor(dir, files, { mappings = [], broadTriggers = [] } = {}) {
    this.dir = dir;
    this.files = new Set(files);
    this.sorted = [...files].sort();
    this.mappings = mappings;
    this.triggers = this.sorted.filter((f) => matchesAny(f, broadTriggers));
    this.parsed = new Map(); this.hashes = new Map(); this.stamps = new Map(); this.closures = new Map(); this.folders = new Set();
    for (const f of files) { let d = path.posix.dirname(f); while (d !== '.' && !this.folders.has(d)) { this.folders.add(d); d = path.posix.dirname(d); } }
    this.base = new Map(); this.folderBase = new Map();
    const index = (m, p) => { const k = path.posix.basename(p); if (m.has(k)) m.get(k).push(p); else m.set(k, [p]); }; for (const f of this.sorted) index(this.base, f); for (const f of this.folders) index(this.folderBase, f);
    // Where Python looks for top-level packages: the top, src, folders with manage.py and the configured pythonpath.
    this.pyDirs = new Set(this.sorted.filter((f) => PY.test(f)).flatMap((f) => { const out = []; let d = path.posix.dirname(f); while (d !== '.') { out.push(d); d = path.posix.dirname(d); } return out; }));
    this.pyRoots = uniqList(['.', 'src', ...this.sorted.filter((f) => /(^|\/)manage\.py$/.test(f)).map((f) => path.posix.dirname(f)), ...this.pythonPath()]);
    this.loadPackages();
    // package.json counts as runner settings only where it has a section for a test runner.
    this.runners = this.sorted.filter((f) => RUNNER.test(f) && (!/(^|\/)package\.json$/.test(f) || /"(?:jest|mocha|ava|vitest|c8|nyc)"\s*:/.test(this.text(f) ?? '')));
  }

  text(f) { try { const p = path.join(this.dir, f); return fs.statSync(p).size > MAX_TEXT ? null : fs.readFileSync(p, 'utf8'); } catch { return null; } }
  /** A JSON file, also with comments and trailing commas (tsconfig). Plain JSON is read as it is, so text in strings is never taken for a comment. */
  json(f) { const src = (this.text(f) ?? '').replace(/^\uFEFF/, ''); try { return JSON.parse(src); } catch { /* perhaps comments */ } try { return JSON.parse(stripJsonc(src)); } catch { return null; } }
  hash(f) {
    if (!this.hashes.has(f)) { this.stamps.set(f, this.stamp(f)); let h; try { h = sha256(fs.readFileSync(path.join(this.dir, f))); } catch { h = 'missing'; } this.hashes.set(f, h); }
    return this.hashes.get(f);
  }

  /**
   * The text of a file for the documentation scan. The same read gives its content hash, as hash() would work it out, so the
   * fingerprint does not read the file again. null for a file that is too large or cannot be read.
   */
  scanText(f) {
    const p = path.join(this.dir, f); let buf;
    try { const st = fs.statSync(p); if (st.size > MAX_TEXT) return null; buf = fs.readFileSync(p); if (!this.hashes.has(f)) { this.stamps.set(f, `${st.mtimeMs}:${st.size}`); this.hashes.set(f, sha256(buf)); } } catch { return null; }
    return buf.toString('utf8');
  }

  stamp(f) { const s = fs.statSync(path.join(this.dir, f), { throwIfNoEntry: false }); return s ? `${s.mtimeMs}:${s.size}` : 'missing'; }
  /** Files of a check that are different from when its fingerprint was made. */
  moved(unit) {
    return [...this.closure(unit).files].filter((f) => {
      if (!this.hashes.has(f) || this.stamp(f) === this.stamps.get(f)) return false;
      let h; try { h = sha256(fs.readFileSync(path.join(this.dir, f))); } catch { h = 'missing'; } return h !== this.hashes.get(f);
    });
  }

  loadPackages() {
    this.external = new Set(); this.local = new Map(); this.aliases = []; this.bases = []; this.needs = new Map();
    for (const f of this.sorted) {
      const name = path.posix.basename(f); const dir = path.posix.dirname(f);
      if (name === 'package.json') {
        const p = this.json(f); if (!p) continue;
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const d of Object.keys(p[k] ?? {})) this.external.add(d);
        // A VS Code extension gets the vscode module from the editor that runs it (engines.vscode), not from a package.
        if (p.engines && typeof p.engines === 'object' && p.engines.vscode) this.external.add('vscode');
        if (p.name) this.local.set(p.name, dir);
        this.needs.set(dir, Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.peerDependencies, ...p.optionalDependencies }));
        for (const [k, v] of Object.entries(p.imports ?? {})) for (const t of [v].flat().flatMap(function flat(x) { return x && typeof x === 'object' ? Object.values(x).flatMap(flat) : [x]; })) if (typeof t === 'string') this.aliases.push({ name: k, target: path.posix.join(dir, t), dir });
      } else if (/^(ts|js)config.*\.json$/.test(name)) {
        const o = this.json(f)?.compilerOptions; if (!o) continue;
        const base = path.posix.join(dir, toPosix(o.baseUrl ?? '.'));
        if (o.baseUrl) this.bases.push({ base, dir });
        for (const [k, v] of Object.entries(o.paths ?? {})) for (const t of [v].flat()) this.aliases.push({ name: k, target: path.posix.join(base, toPosix(t)), dir });
      }
    }
  }

  resolveFile(p) {
    const base = path.posix.normalize(p);
    for (const s of JS_TRY) if (this.files.has(base + s)) return [base + s];
    // TypeScript sources imported by their compiled name: "./a.js" for a.ts
    const swap = base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2');
    if (swap !== base) { if (this.files.has(swap)) return [swap]; if (this.files.has(swap.replace(/ts$/, 'tsx'))) return [swap.replace(/ts$/, 'tsx')]; }
    return null;
  }

  under(folder) { return this.sorted.filter((f) => folder === '.' || f.startsWith(`${folder}/`)); }

  resolveJs(from, spec) {
    const clean = spec.split(/[?#]/)[0] || spec;
    if (clean.startsWith('.')) return this.resolveFile(path.posix.join(path.posix.dirname(from), clean)) ?? 'unknown';
    if (clean.startsWith('/')) return this.resolveFile(clean.slice(1)) ?? 'unknown';
    if (/^[a-z]+:/i.test(clean)) return [];
    // Only settings above the importing file apply, the nearest first. Several targets can exist, so all of them count.
    const above = (dir) => dir === '.' || from.startsWith(`${dir}/`); let matched = false;
    const fits = this.aliases.filter((x) => above(x.dir)).map((x) => ({ ...x, star: x.name.indexOf('*') })).filter((x) => (x.star < 0 ? spec === x.name : spec.startsWith(x.name.slice(0, x.star)) && spec.endsWith(x.name.slice(x.star + 1)) && spec.length >= x.name.length - 1)).sort((x, y) => y.dir.length - x.dir.length);
    for (const dir of uniq(fits.map((x) => x.dir))) {
      matched = true; const found = fits.filter((x) => x.dir === dir).flatMap((x) => this.resolveFile(x.star < 0 ? x.target : x.target.replace('*', spec.slice(x.star, spec.length - (x.name.length - x.star - 1)))) ?? []);
      if (found.length) return uniq(found);
    }
    for (const b of this.bases.filter((x) => above(x.dir)).sort((x, y) => y.dir.length - x.dir.length)) { const found = this.resolveFile(path.posix.join(b.base, clean)); if (found) return found; }
    if (BUILTIN.has(clean)) return [];
    const root = clean.split('/').slice(0, clean.startsWith('@') ? 2 : 1).join('/');
    if (this.local.has(root)) return this.under(this.local.get(root));
    if (this.external.has(root)) return []; // versions are covered by the lockfile, a broad trigger
    return matched ? 'unknown' : fs.existsSync(path.join(this.dir, 'node_modules', root)) ? [] : 'unknown';
  }

  /** Folders named by the pythonpath setting of pytest, in pyproject.toml, pytest.ini, setup.cfg or tox.ini. */
  pythonPath() {
    const out = [];
    for (const f of this.sorted.filter((x) => /(^|\/)(?:pyproject\.toml|pytest\.ini|setup\.cfg|tox\.ini)$/.test(x))) {
      // In an ini file the value may go on over indented lines.
      const ini = !/\.toml$/.test(f); const m = (ini ? /^[ \t]*pythonpath[ \t]*=[ \t]*([^\n#]*(?:\n[ \t]+[^\s#][^\n#]*)*)/m : /^\s*pythonpath\s*=\s*(\[[^\]]*\]|[^\n#]*)/m).exec(this.text(f) ?? ''); if (!m) continue;
      for (const w of m[1].replace(/[[\]"',]/g, ' ').split(/\s+/).filter(Boolean)) out.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), w)).replace(/\/$/, ''));
    }
    return out;
  }

  /** Packages the project declares, by the name Python would import them as: lower case, with _ for - and . */
  declaredPy() {
    if (this.declared) return this.declared; const out = new Set(); const add = (n) => out.add(n.toLowerCase().replace(/[-.]/g, '_'));
    const head = /^\s*["']?([A-Za-z0-9][\w.-]*)/; const quoted = (t) => { for (const m of t.matchAll(/["']([A-Za-z0-9][\w.-]*)/g)) add(m[1]); };
    for (const f of this.sorted) {
      const b = path.posix.basename(f);
      if (/^requirements[\w-]*\.(?:txt|in)$/i.test(b)) { for (const l of (this.text(f) ?? '').split('\n')) if (!/^\s*[#-]/.test(l)) { const m = head.exec(l); if (m) add(m[1]); } }
      else if (b === 'setup.cfg') { const m = /^[ \t]*install_requires[ \t]*=([^\n]*(?:\n[ \t]+[^\n]*)*)/m.exec(this.text(f) ?? ''); for (const l of (m?.[1] ?? '').split('\n')) { const x = head.exec(l); if (x) add(x[1]); } }
      else if (b === 'pyproject.toml' || b === 'Pipfile') {
        // Arrays of requirements anywhere, and the keys of dependency tables (Poetry, Pipfile).
        let table = false;
        for (const l of (this.text(f) ?? '').replace(/=\s*\[[^\]]*\]/g, (a) => a.replace(/\n/g, ' ')).split('\n')) {
          const h = /^\s*\[([^\]]+)\]/.exec(l); if (h) { table = /(?:^|\.)(?:dependencies|dev-dependencies|packages|dev-packages|optional-dependencies)$/.test(h[1].trim()); continue; }
          const a = /^\s*([\w.-]+)\s*=\s*\[(.*)\]/.exec(l); if (a && (table || /^(?:dependencies|requires|dev-dependencies)$/.test(a[1]))) { quoted(a[2]); continue; }
          const k = /^\s*["']?([A-Za-z0-9][\w.-]*)["']?\s*=/.exec(l); if (k && table) add(k[1]);
        }
      }
    }
    return (this.declared = out);
  }

  resolvePy(from, spec) {
    const dots = /^\.+/.exec(spec)?.[0].length ?? 0;
    const rest = spec.slice(dots).split('.').filter(Boolean);
    const roots = [];
    if (dots) { let d = path.posix.dirname(from); for (let i = 1; i < dots; i++) d = path.posix.dirname(d); roots.push(d); } else {
      roots.push(...this.pyRoots); let d = path.posix.dirname(from); while (d !== '.') { roots.push(d, path.posix.join(d, 'src')); d = path.posix.dirname(d); }
    }
    const out = new Set();
    for (const r of roots) {
      for (let n = rest.length; n >= 0; n--) {
        const p = path.posix.join(r, ...rest.slice(0, n));
        const hits = [`${p}.py`, path.posix.join(p, '__init__.py')].filter((x) => this.files.has(x));
        if (n > 0 || dots) hits.forEach((h) => out.add(h));
        if (hits.length && n > 0) { for (let k = 1; k < n; k++) { const init = path.posix.join(r, ...rest.slice(0, k), '__init__.py'); if (this.files.has(init)) out.add(init); } break; }
      }
    }
    // Not found: a third-party package, covered by the dependency files, unless the project has a module or package of
    // that name where Python looks for top-level ones. Then the import is the project's and something is not understood.
    // A package elsewhere that looks like a top-level one (its folder above is no package) may be installed or put on the
    // path by other means, so it is a doubt too. So is a module or folder of that name anywhere else, unless the name is
    // part of the standard library or a package the project declares: then proj/celery.py is not what is imported.
    const top = (p) => this.files.has(`${p}/__init__.py`) && !this.files.has(`${path.posix.dirname(p)}/__init__.py`);
    const elsewhere = (n) => ((this.base.get(`${n}.py`) ?? []).length || (this.folderBase.get(n) ?? []).some((p) => this.pyDirs.has(p))) && !PY_STD.has(n) && !this.declaredPy().has(n.toLowerCase());
    const own = rest.length && (this.pyRoots.some((r) => { const p = path.posix.join(r, rest[0]); return this.files.has(`${p}.py`) || this.pyDirs.has(p); }) || (this.folderBase.get(rest[0]) ?? []).some(top) || elsewhere(rest[0]));
    return !out.size && rest.length && (dots || own) ? 'unknown' : [...out];
  }

  /** The files a name in a string can mean: beside the file that names it, from the top folder, or anywhere with this ending. */
  named(from, name) { const n = this.namedSplit(from, name); return uniq([...n.files, ...n.folders]); }
  /** named(), split into files named as files and files that are in a named folder. */
  namedSplit(from, name) {
    const none = { files: [], folders: [] };
    const rel = path.posix.normalize(toPosix(name).replace(/^file:\/*/, '')).replace(/\/$/, ''); if (!rel || rel === '.' || /^\.\.(\/\.\.)*$/.test(rel)) return none;
    const exact = [path.posix.join(path.posix.dirname(from), rel), path.posix.normalize(rel.replace(/^\//, ''))];
    const files = exact.filter((x) => this.files.has(x)); const dirs = exact.filter((x) => x !== '.' && !this.files.has(x) && this.folders.has(x));
    if (files.length || dirs.length) return { files: uniq(files), folders: uniq(dirs.flatMap((d) => this.under(d))) };
    const tail = rel.replace(/^(?:\.\.?\/|\/)+/, ''); const last = path.posix.basename(tail); const ends = (x) => x === tail || x.endsWith(`/${tail}`);
    return { files: uniq((this.base.get(last) ?? []).filter(ends)), folders: uniq((this.folderBase.get(last) ?? []).filter(ends).flatMap((d) => this.under(d))) };
  }
  /**
   * Files whose path ends with `tail`, for a module path of which only the end is known; with the endings an import may leave out.
   * A tail whose last part has no fixed name says nothing: null.
   */
  endingWith(tail) {
    const t = path.posix.normalize(tail); if (!t || t === '.' || !/[A-Za-z0-9_]/.test(path.posix.basename(t).replace(/\.[^.]*$/, ''))) return null;
    const out = []; for (const s of JS_TRY) { const x = t + s; for (const f of this.base.get(path.posix.basename(x)) ?? []) if (f === x || f.endsWith(`/${x}`)) out.push(f); }
    return uniq(out);
  }
  /** Files for a name with a changing part. null: the pattern says nothing, so it could be any file. */
  matching(from, pattern, { exact = false } = {}) {
    if (exact) { const re = globToRegExp(path.posix.normalize(pattern)); return pattern.startsWith('..') ? null : this.sorted.filter((f) => re.test(f)); }
    const tail = path.posix.normalize(toPosix(pattern)).replace(/^(?:\.\.?\/|\/)+/, ''); if (!/[\w]/.test(tail.replace(/\*/g, ''))) return /\//.test(pattern) ? null : [];
    const re = globToRegExp(`**/${tail.replace(/^(?:\*+\/)+/, '')}`); return this.sorted.filter((f) => re.test(f));
  }

  /** Files that `f` uses directly, and whether anything about it could not be worked out. */
  direct(f) {
    if (this.parsed.has(f)) return this.parsed.get(f);
    const res = { deps: new Set(), imports: new Set(), content: new Set(), present: new Set(), uncertain: null, reasons: [] };
    const note = (why, replace = false) => { res.reasons.push(why); if (replace || !res.uncertain) res.uncertain = why; }; // uncertain: the reason shown; reasons: all of them
    this.parsed.set(f, res);
    const isJs = JS.test(f); const isPy = PY.test(f);
    // Runner settings in JSON or YAML name setup files too. Of package.json only the sections of test runners count.
    if (RUNNER.test(f) && !isJs) { let src = this.text(f) ?? ''; if (/(^|\/)package\.json$/.test(f)) { try { const j = JSON.parse(src); src = JSON.stringify(['jest', 'mocha', 'ava', 'vitest', 'c8', 'nyc'].map((k) => j[k] ?? null), null, 1); } catch { src = ''; } } const p = fileNames(settingsText(src)); for (const s of p.names) this.named(f, s).forEach((x) => res.deps.add(x)); return res; }
    if (OPAQUE.test(f)) note(`what ${f} uses is not analysed`, true);
    const shell = SHELL.test(f);
    if (!isJs && !isPy && !shell && !MARKUP.test(f)) return res; // data files name nothing. Other languages are handled in closure()
    const src = RUNNER.test(f) ? this.text(f)?.replace(/<rootDir>\/?/g, './') ?? null : this.text(f); // settings of a runner written as code
    if (src === null) { note(`${f} could not be read`, true); return res; }
    const script = shell ? src.replace(HERE, './') : null; if (script && /(?:\$\{?[A-Za-z_]\w*\}?|%[A-Za-z_]\w*%)[\\/]/.test(script)) note(`${f} builds file names from variables`, true);
    const p = isJs ? parseJs(src, f) : isPy ? parsePy(src) : shell ? { specs: [], dynamic: false, ...fileNames(script.replace(/(^|[\s=])((?:\.{1,2}[\\/])?[\w@-][\w@.-]*(?:[\\/][\w@.-]+)+)(?=$|[\s;"'])/gm, '$1"$2"')) } : { specs: [], dynamic: false, ...fileNames(`${src}\n${[...src.matchAll(/url\(\s*([^'")\s]+)\s*\)/g)].map((m) => JSON.stringify(m[1])).join('\n')}`) };
    if (p.dynamic) note(`${f} loads modules by a computed name`, true);
    if (p.everything) note(`${f} reads whatever is in its folder`, true);
    for (const s of p.specs) {
      const r = isJs ? this.resolveJs(f, s) : this.resolvePy(f, s);
      if (r === 'unknown') note(`${f} imports "${s}", which could not be found`);
      else r.forEach((x) => { res.deps.add(x); res.imports.add(x); });
    }
    for (const s of p.imported ?? []) { const r = this.matching(f, path.posix.join(path.posix.dirname(f), s), { exact: true }); if (r?.length) r.forEach((x) => res.deps.add(x)); else note(`${f} loads modules by a computed name`); }
    // Modules loaded by a path built from parts that could be worked out (parseJs): exactly that file, or every file that ends
    // like it. A temporary folder is not the project's. Nothing found: a doubt, as before.
    for (const v of p.computed ?? []) {
      if (v.outside || (v.at !== undefined && /^\.\.(?:\/|$)/.test(path.posix.normalize(v.at)))) continue;
      const r = v.at !== undefined ? this.resolveFile(v.at) : this.endingWith(v.tail);
      if (r?.length) r.forEach((x) => { res.deps.add(x); res.imports.add(x); }); else note(`${f} loads modules by a computed name`);
    }
    // A named file is used, and what it uses counts too. Files that are only in a named folder, and files named in a sentence,
    // count by their content: they are read or mentioned, not run, so what they use does not count. A folder named in the
    // arguments of a call that runs something, or in a file that lists folders and starts programs, counts as used.
    const starts = STARTS.test(src) || /\b(?:spawn|exec|fork)\w*\s*\(/.test(src);
    const listedRun = (s) => starts && [...(p.listed ?? [])].some((x) => x === s || x.endsWith(`/${s}`) || s.endsWith(`/${x}`) || path.posix.join(...x.split('/').filter((y) => !/[*?]/.test(y)).concat('')) === `${s}/`);
    // Markdown only mentions what it names. A page, a style sheet or YAML settings can load or run what they name.
    const mentions = /\.(?:md|markdown)$/i.test(f);
    const used = (s) => !mentions && (shell || (!isJs && !isPy) || listedRun(toPosix(s)) || !!p.run?.has(toPosix(s)));
    // A folder or pattern that markdown mentions counts by the names of its files: a check that reads the page can see whether they
    // are there, not what they hold.
    for (const s of p.names) { const n = this.namedSplit(f, s); n.files.forEach((x) => (mentions ? res.content : res.deps).add(x)); n.folders.forEach((x) => (used(s) ? res.deps : mentions ? res.present : res.content).add(x)); }
    // A word in the arguments of a call that runs something names a file or folder even without a slash or an ending ("tool").
    const listedNames = new Set(p.names.map(toPosix));
    for (const s of p.run ?? []) if (!listedNames.has(s) && (/^[\w@][\w@.-]*(?:\/[\w@.-]+)*$/.test(s) || (pathLike(s) && !/[*?]/.test(s)))) { const n = this.namedSplit(f, s); n.files.concat(n.folders).forEach((x) => res.deps.add(x)); }
    for (const s of p.said ?? []) this.named(f, s).forEach((x) => res.content.add(x));
    // "npm run cli" runs what package.json says, so the files of that script count.
    // Only in strings: a comment that says "npm test" runs nothing.
    const strings = isJs || isPy ? [...src.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g), ...(isJs ? src.matchAll(/(`)((?:[^`\\]|\\.)*)`/g) : [])].map((m) => m[2]).join('\n') : '';
    for (const m of strings.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) for (const pkg of this.packagesAbove(f)) { let j = null; try { j = JSON.parse(this.text(pkg) ?? 'null'); } catch { /* not JSON */ } const cmd = j?.scripts?.[m[1]]; if (typeof cmd === 'string') for (const w of cmd.split(/\s+/)) if (pathLike(w) && /\w/.test(w)) this.named(pkg, w).forEach((x) => res.deps.add(x)); }
    // Files that fit a pattern are read or written, like the files of a folder, unless something runs them.
    // A name whose only changing part is its start (`${bin}/cli.mjs`) is one file of which the folder is not known: used like a
    // named file. Other patterns are read or written like the files of a folder, unless something runs them.
    for (const s of p.patterns) { const one = (/^\*(?:\/[^*?/]+)+$/.test(s) && /\.\w+$/.test(s)); const r = this.matching(f, s); if (r === null) note(`${f} reads files by the pattern "${s}"`); else r.forEach((x) => (one ? (mentions ? res.content : res.deps) : used(s) ? res.deps : mentions ? res.present : res.content).add(x)); }
    if (isPy) { let d = path.posix.dirname(f); for (;;) { const c = path.posix.join(d, 'conftest.py'); if (this.files.has(c) && c !== f) res.deps.add(c); if (d === '.') break; d = path.posix.dirname(d); } }
    return res;
  }

  /** package.json files in the folders above a file, nearest first. */
  packagesAbove(f) { const out = []; let d = path.posix.dirname(f); for (;;) { const p = d === '.' ? 'package.json' : `${d}/package.json`; if (this.files.has(p)) out.push(p); if (d === '.') break; d = path.posix.dirname(d); } return out; }

  /** The project's own packages that a package needs, also indirectly. */
  localNeeds(dir, seen = new Set()) {
    for (const n of this.needs.get(dir) ?? []) { const d = this.local.get(n); if (d !== undefined && !seen.has(d)) { seen.add(d); this.localNeeds(d, seen); } }
    return seen;
  }

  /** Everything that can change the result of a check. */
  closure(unit) {
    if (this.closures.has(unit.id)) return this.closures.get(unit.id);
    const files = new Set(); let uncertain = null; const cwd = path.posix.normalize(unit.cwd || '.');
    const doubts = []; const doubt = (why) => { if (why) { doubts.push(why); uncertain ??= why; } }; // every reason, not only the first
    const explicit = new Set(); const wholeOnly = new Set(); // documentation by how it came in
    const visited = new Set(); const contentOnly = new Set(); const present = new Set(); // present: files that count by their name only
    // What a file uses is followed; what it only reads or mentions counts by its content (direct().content), and is followed
    // only if something uses it too.
    const follow = (queue) => { while (queue.length) { const f = queue.pop(); explicit.add(f); contentOnly.delete(f); if (visited.has(f)) continue; visited.add(f); files.add(f); const d = this.direct(f); doubt(d.uncertain); doubts.push(...(d.reasons ?? [])); queue.push(...d.deps); for (const c of d.content ?? []) if (!visited.has(c)) { files.add(c); explicit.add(c); contentOnly.add(c); } for (const c of d.present ?? []) present.add(c); } }; // the shown reason as before; every reason counts for leavesDocs
    const whole = (f) => { if (isProse(f) && !files.has(f)) wholeOnly.add(f); files.add(f); };
    const mapped = this.mappings.filter((m) => m.units.some((u) => u === '*' || u === unit.id || (unit.file && matchesAny(unit.file, u))));
    if (unit.file) {
      follow([unit.file]);
      if (!JS.test(unit.file) && !PY.test(unit.file)) doubt(`dependencies of ${path.posix.extname(unit.file) || 'this kind of'} files are not analysed`);
      // Runner settings apply to the tests below their folder. What they name, such as setup files, belongs to every one of these tests.
      follow(this.runners.filter((f) => { const d = path.posix.dirname(f); return d === '.' || unit.file.startsWith(`${d}/`); }));
    } else {
      const inputs = unit.inputs ?? ['**']; const named = inputs.filter((p) => !WHOLE_PROJECT.test(p)); const all = named.length < inputs.length;
      for (const f of this.sorted) if (named.length && matchesAny(f, named)) { files.add(f); explicit.add(f); } else if (all) whole(f);
      if (cwd !== '.') for (const d of this.localNeeds(cwd)) this.under(d).forEach((f) => { files.add(f); explicit.add(f); });
    }
    // Project files in the command itself, for example a setup file or the script that runs the tests.
    follow((unit.command ?? []).flatMap((a) => [path.posix.join(cwd, toPosix(a).replace(/^--?[\w-]+=/, '')), path.posix.normalize(toPosix(a))]).filter((f) => this.files.has(f) && (!explicit.has(f) || contentOnly.has(f))));
    if (unit.kind === 'e2e' && !mapped.length) doubt('an end-to-end check uses the running product');
    for (const m of mapped) for (const f of this.sorted) if (matchesAny(f, m.paths)) { files.add(f); explicit.add(f); }
    if (uncertain) for (const f of this.sorted) whole(f);
    const run = wholeOnly.size && this.leavesDocs(unit, doubts);
    if (run) {
      // Documents that the checks' readers mention stay, and so do documents that a document staying in mentions, in turn.
      const index = this.docIndex(); const named = new Set(); const seen = new Set(); const queue = [];
      const take = (f) => { if (!seen.has(f)) { seen.add(f); queue.push(f); } };
      const mention = (t) => { if (!named.has(t)) { named.add(t); for (const d of index.get(t) ?? []) if (wholeOnly.has(d)) take(d); } };
      for (const f of files) if (isProse(f) && (!wholeOnly.has(f) || explicit.has(f))) take(f);
      for (const t of [...this.docReaders().hits, ...run.hits]) mention(t);
      while (queue.length) for (const t of this.docMentions(queue.pop())) mention(t);
      for (const f of wholeOnly) if (!seen.has(f)) files.delete(f);
    }
    for (const t of this.triggers) files.add(t);
    for (const f of files) present.delete(f);
    const res = { files, present, uncertain };
    this.closures.set(unit.id, res);
    return res;
  }

  /**
   * Whether documentation that only the whole-project part of a closure brought in can be left out (see skipsProse): null when
   * it cannot, or the names of documents and folders that the check's command mentions.
   */
  leavesDocs(unit, doubts) {
    if (!skipsProse(unit) || doubts.some((why) => !IMPORT_DOUBT.test(why))) return null;
    const run = this.runsOnly(unit); if (!run.known) return null;
    const scan = this.docScan(run.text, { shell: true }); if (scan.why || this.docReaders().why) return null;
    return scan;
  }

  /**
   * What a check runs: its command with the package scripts that it starts written out (with their pre and post scripts), and
   * whether every command in it is a known test runner or type checker. Anything else, a script that is not found, or more than
   * six levels of scripts makes it unknown.
   */
  runsOnly(unit) {
    const cwd = path.posix.normalize(unit.cwd || '.'); const texts = []; let known = (unit.command ?? []).length > 0;
    // Flags that run the scripts of other packages or folders, in any number of dashes and abbreviated as npm allows.
    const MANY_FLAGS = ['w', 'ws', 'workspace', 'workspaces', 'prefix', 'r', 'recursive', 'filter', 'F', 'C', 'dir', 'cwd', 'if-present', 'include-workspace-root'];
    const many = (x) => { if (['workspace', 'workspaces'].includes(x)) return true; if (!x.startsWith('-')) return false; const f = x.replace(/^-+/, '').split('=')[0]; return MANY_FLAGS.includes(f) || (f.length >= 3 && MANY_FLAGS.some((m) => m.length > 2 && m.startsWith(f))); };
    const visit = (line, depth) => {
      texts.push(line); if (depth > 6 || /\$\(|`|[<>]\(/.test(line)) { known = false; return; } // substituted commands run too
      for (const seg of line.split(/&&|\|\||;|\||&|\r?\n/)) {
        if (!known) return;
        let w = seg.trim().split(/\s+/).filter(Boolean);
        for (;;) {
          if (w.length && (/^[A-Za-z_]\w*=/.test(w[0]) || ['cross-env', '--'].includes(w[0]))) w = w.slice(1);
          else if (['npx', 'bunx'].includes(w[0]) || (w[0] === 'pnpm' && w[1] === 'exec')) { w = w.slice(w[0] === 'pnpm' ? 2 : 1); while (w[0]?.startsWith('-')) { if (['-p', '--package', '-c', '--call'].includes(w[0].split('=')[0])) { known = false; w = []; } else w = w.slice(1); } }
          else break;
        }
        if (!w.length) continue;
        const pm = ['npm', 'pnpm', 'yarn', 'bun'].includes(w[0]);
        if (!pm) { if (!testTool(w) || this.ownCommand(w, cwd)) known = false; continue; }
        const rest = w.slice(1); const dd = rest.indexOf('--'); const own = dd < 0 ? rest : rest.slice(0, dd); const words = own.filter((x) => !x.startsWith('-'));
        if (own.some(many)) { known = false; continue; }
        const [b, c] = words;
        if (w[0] === 'bun' && b === 'test') continue; // Bun's own test runner
        const name = ['test', 't'].includes(b) ? 'test' : ['run', 'run-script'].includes(b) ? c : w[0] !== 'npm' && b && !['exec', 'dlx', 'install', 'add', 'x'].includes(b) ? b : null;
        const body = name && this.script(cwd, name); if (!body) { known = false; continue; }
        for (const n of [`pre${name}`, name, `post${name}`]) { const x = this.script(cwd, n); if (x) visit(x, depth + 1); }
      }
    };
    visit((unit.command ?? []).join(' '), 0);
    return { known, text: texts.join('\n') };
  }

  /** A script of the package.json in a folder, or null. Each package.json is read once per graph. */
  script(dir, name) {
    const f = dir === '.' ? 'package.json' : `${dir}/package.json`; this._pkgs ??= new Map();
    if (!this._pkgs.has(f)) this._pkgs.set(f, this.files.has(f) ? this.json(f) : null);
    const v = this._pkgs.get(f)?.scripts?.[name]; return typeof v === 'string' ? v : null;
  }

  /**
   * Whether a command that looks like a runner is the project's own: a path to a project file (bin/pytest) rather than an installed
   * tool, or a name that the project's Python settings define as a script, which pdm, rye, hatch, pipenv and poetry run first.
   */
  ownCommand(w, cwd = '.') {
    w = unwrapped(w); if (!w.length) return false;
    // A file of the project, beside the check's folder or from the top (./bin/jest, bin\pytest); installed tools are not project files.
    const at = (x) => /[\\/]/.test(x) && [path.posix.join(cwd, toPosix(x)), path.posix.normalize(toPosix(x))].some((f) => this.files.has(f));
    if (at(w[0])) return true;
    const py = ['pdm', 'rye', 'hatch', 'pipenv', 'poetry', 'uv'].includes(w[0]) && w[1] === 'run' ? w[2] : null; if (!py) return false;
    if (at(py)) return true;
    const esc = py.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Keys in a section of scripts ([project.scripts], [tool.poetry.scripts], [tool.pdm.scripts], [scripts] of a Pipfile, a hatch.toml
    // environment), a dotted key (mypy.cmd = ...), or a section of the script itself ([tool.pdm.scripts.pytest]).
    const key = new RegExp(`^\\s*["']?${esc}["']?\\s*[=.]`); const own = new RegExp(`(?:^|\\.)scripts\\.["']?${esc}["']?$`);
    return this.sorted.filter((f) => /(?:^|\/)(?:pyproject\.toml|Pipfile|hatch\.toml)$/.test(f)).some((f) => {
      let inScripts = false;
      for (const l of (this.text(f) ?? '').split(/\r?\n/)) { const h = /^\s*\[\[?\s*([\w."'-]+)\s*\]\]?\s*$/.exec(l); if (h) { const name = h[1].trim(); if (own.test(name)) return true; inScripts = /(?:^|\.)scripts$/.test(name); } else if (inScripts && key.test(l)) return true; }
      return false;
    });
  }

  /** The names that point at a document, in lower case: its file name, a notice file's name without its ending, and each folder above it. */
  docTermsOf(d) {
    const b = path.posix.basename(d); const out = [b.toLowerCase()]; const stem = b.replace(/\.[^.]+$/, ''); if (NOTICE.test(stem)) out.push(stem.toLowerCase());
    for (let p = path.posix.dirname(d); p !== '.'; p = path.posix.dirname(p)) out.push(path.posix.basename(p).toLowerCase());
    return out;
  }

  /**
   * What a text says about documentation: why it could read any document (why), the document and folder names it mentions
   * (terms), and the same names unless it could read any document (hits).
   */
  docScan(text, { shell = false } = {}) {
    const why = DOCTEST.test(text) ? 'runs documentation' : STARTS.test(text) ? 'starts programs' : LISTING.test(text) || (shell && SHELL_GLOB.test(text)) ? 'lists folders or reads files by a pattern' : ANY_DOC.test(text) ? 'mentions a documentation ending' : null;
    // Names are looked up as words of the text (letters, digits, _, . and -), so a name inside a longer one does not count; the few
    // names with other characters are searched for as they are.
    if (this._docTerms === undefined) { const all = uniqList(this.sorted.filter(isProse).flatMap((d) => this.docTermsOf(d))); this._docTerms = { words: new Set(all.filter((t) => /^[\w.-]+$/.test(t))), odd: all.filter((t) => !/^[\w.-]+$/.test(t)) }; }
    const terms = new Set(); const { words, odd } = this._docTerms; const bare = text.replace(/\b(?!file:)[a-z][\w+.-]*:\/\/(?!localhost\b|127\.|0\.0\.0\.0\b|\[::1\]|\$|\{|%)[^\s'"`)<>]+/gi, ' '); // web addresses, not local ones
    if (words.size) for (const m of bare.matchAll(/\.?\w[\w.-]*/g)) { const k = m[0].replace(/\.+$/, '').toLowerCase(); if (words.has(k)) terms.add(k); const first = k.split('.')[0]; if (first !== k && words.has(first)) terms.add(first); }
    if (odd.length) { const low = bare.toLowerCase(); for (const t of odd) if (low.includes(t)) terms.add(t); }
    return { why, terms, hits: why ? new Set() : terms };
  }

  /**
   * The scan of every project file that could read documentation, once per graph. Of a package.json only the parts that resolve
   * code and the settings of test runners count, so dependency names and the settings of other tools do not. Code that starts a
   * package script starts programs, so it keeps everything anyway.
   */
  docReaders() {
    if (this._docReaders) return this._docReaders;
    const hits = new Set(); let why = null;
    for (const f of this.sorted) {
      if (isProse(f) || READS_NOTHING.test(f)) continue;
      if (UNANALYSED.test(f)) { why = `${f} is code in a language that is not analysed`; break; }
      let t = this.scanText(f);
      if (t === null) { if (JS.test(f) || PY.test(f) || SHELL.test(f) || !this.binary(f)) { why = `${f} could not be read or is too large to look through`; break; } continue; }
      if (t.slice(0, 8000).includes('\0')) continue; // binary
      if (/(?:^|\/)package\.json$/.test(f)) { const j = this.json(f); t = j ? JSON.stringify(['main', 'module', 'bin', 'exports', 'imports', 'files', 'jest', 'mocha', 'ava', 'vitest', 'tap', 'c8', 'nyc'].map((k) => j[k] ?? null)) : t; }
      const r = this.docScan(t, { shell: SHELL.test(f) }); if (r.why) { why = `${f} ${r.why}`; break; }
      r.hits.forEach((h) => hits.add(h));
    }
    return (this._docReaders = { why, hits });
  }

  /** Whether a file starts with a zero byte in its first 8,000 bytes (binary data names nothing). A file that cannot be read is not. */
  binary(f) { let fd; try { fd = fs.openSync(path.join(this.dir, f), 'r'); const b = Buffer.alloc(8000); const n = fs.readSync(fd, b, 0, 8000, 0); return b.subarray(0, n).includes(0); } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); } }

  /** Which documents each name points at (docTermsOf), once per graph. */
  docIndex() {
    if (!this._docIndex) { this._docIndex = new Map(); for (const d of this.sorted) if (isProse(d)) for (const t of this.docTermsOf(d)) { if (!this._docIndex.has(t)) this._docIndex.set(t, []); this._docIndex.get(t).push(d); } }
    return this._docIndex;
  }

  /** The document and folder names a document mentions, once per graph. */
  docMentions(d) {
    this._mentions ??= new Map();
    if (!this._mentions.has(d)) { const t = this.scanText(d); this._mentions.set(d, t ? this.docScan(t).terms : new Set()); }
    return this._mentions.get(d);
  }

  /** Files on the disk that code imports by a relative path although they are not part of the project, usually because of an ignore rule. */
  notTracked(list) {
    const out = new Set();
    for (const f of list) {
      if (!JS.test(f) || !this.files.has(f)) continue; const src = this.text(f); if (src === null) continue;
      for (const s of parseJs(src).specs) {
        if (!s.startsWith('.')) continue; const base = path.posix.join(path.posix.dirname(f), s.split(/[?#]/)[0]); if (base.startsWith('..') || this.resolveFile(base)) continue;
        const hit = JS_TRY.map((x) => base + x).find((x) => fs.statSync(path.join(this.dir, x), { throwIfNoEntry: false })?.isFile()); if (hit) out.add(hit);
      }
    }
    return [...out];
  }

  contentHash(unit) {
    const c = this.closure(unit); // files by content; files that count by their name, by being there
    return sha256([...[...c.files].map((f) => `${f}\0${this.hash(f)}`), ...[...c.present ?? []].map((f) => `${f}\0present`)].sort().join('\n'));
  }
}
