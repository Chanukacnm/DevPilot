// Built-in static checks of the project's own files, without any tool to install:
//
//   sast    insecure code in JavaScript and TypeScript, Python, Go, C# and Java
//   iac     container and infrastructure configuration: Dockerfiles, Compose, Kubernetes manifests and Terraform
//   config  insecure application configuration: debugging on in production settings, cookies without Secure or HttpOnly
//   auth    operations that the approved OpenAPI document protects, served by a handler with no authentication in front
//
// The rules are few and look at one line, or a small window of lines, at a time. Every regular expression has bounded
// repetition, and lines are read only up to LINE characters, so the time grows linearly with the size of the files. A rule
// that cannot tell from the text stays silent: these checks miss things, and say so in docs/security-scanning.md.
// A finding keeps no secret: its evidence is the line with every value that looks secret replaced, and its ID is a hash of
// the rule, the file and that redacted line, so it stays the same when the line moves.
import fs from 'node:fs';
import path from 'node:path';
import { clip, hashOf, redact, sha256, toPosix, uniq } from './util.mjs';
import { approvedOpenApi, routeShape, scanRoutes } from './contract.mjs';

const MAX_FILE = 1024 * 1024; const MAX_FILES = 20_000; const LINE = 2000; const WINDOW = 15;
const LANGS = [[/\.(?:m?[jt]sx?|c[jt]s)$/i, 'js'], [/\.py$/i, 'py'], [/\.go$/i, 'go'], [/\.cs$/i, 'cs'], [/\.java$/i, 'java']];
export const languageOf = (file) => LANGS.find(([re]) => re.test(file))?.[1] ?? null;
// Tests, fixtures and generated or third-party folders are not the project's running code.
const TEST = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|cypress|playwright|fixtures?|testdata|mocks?|__mocks__|src\/test)\/|\.(?:test|spec|e2e|stories)\.[^/]+$|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$|_test\.go$|Tests?\.(?:cs|java)$/i;
const SKIP = /(?:^|\/)(?:node_modules|dist|build|out|target|obj|\.next|\.nuxt|coverage|vendor|\.venv|venv|__pycache__|\.devpilot|site-packages|\.git|\.terraform)\/|\.min\.[cm]?js$/i;
export const isTestPath = (f) => TEST.test(toPosix(f));
const DOCKER = /(?:^|\/)(?:Dockerfile|Containerfile)(?:\.[^/]*)?$|\.dockerfile$/i;
const COMPOSE = /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/i;
const YAML = /\.ya?ml$/i;
const PROD = /(?:^|[/._-])prod(?:uction)?(?=[/._-]|$)/i;
const CONFIG_EXT = /\.(?:json|ya?ml|env|ini|toml|properties|conf|cfg|config|xml|py)$|(?:^|\/)\.env(?:\.[\w-]+)?$/i;
// Application settings read whatever their name: ASP.NET, Spring Boot and .NET Core.
const APP_CONFIG = /(?:^|\/)(?:web\.config|application[\w.-]{0,40}\.(?:properties|ya?ml)|appsettings[\w.-]{0,40}\.json)$/i;
// Generated lists of packages: large, and never settings.
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|yarn\.lock|composer\.lock|Pipfile\.lock|poetry\.lock|packages\.lock\.json|[^/]*\.lock)$/i;

// ---- what each rule means ------------------------------------------------------------------------------------------------

/** Every rule: kind, severity, CWE where one clearly applies, title and remedy. */
export const RULES = {
  'code-eval': { kind: 'sast', severity: 'high', cwe: 'CWE-95', title: 'Code is evaluated from a value that is not a fixed string', fix: 'Do not evaluate text as code. Parse the data (JSON.parse, ast.literal_eval) or look the operation up in a fixed table' },
  'command-concat': { kind: 'sast', severity: 'high', cwe: 'CWE-78', title: 'A shell command is built by joining text', fix: 'Pass the program and its arguments as a list without a shell (execFile, spawn, subprocess.run([...]), exec.Command with separate arguments, ProcessStartInfo.ArgumentList), and check the values against an allow-list' },
  'sql-concat': { kind: 'sast', severity: 'high', cwe: 'CWE-89', title: 'An SQL statement is built by joining or formatting text', fix: 'Use parameters (placeholders) for every value and keep the statement text fixed' },
  'weak-password-hash': { kind: 'sast', severity: 'high', cwe: 'CWE-916', title: 'A password is hashed with MD5 or SHA-1', fix: 'Hash passwords with a slow, salted algorithm made for them: Argon2id, scrypt, bcrypt or PBKDF2 with many iterations' },
  'tls-verification-off': { kind: 'sast', severity: 'high', cwe: 'CWE-295', title: 'TLS certificate or host name verification is turned off', fix: 'Keep certificate verification on. For a private certificate authority, add its certificate to the trusted ones instead' },
  'cors-any-origin-credentials': { kind: 'sast', severity: 'high', cwe: 'CWE-942', title: 'CORS allows every origin together with credentials', fix: 'List the allowed origins explicitly when credentials are allowed, or turn credentials off' },
  'jwt-unverified': { kind: 'sast', severity: 'high', cwe: 'CWE-347', title: 'A JSON Web Token is accepted without a verified signature (algorithm "none" or verification off)', fix: 'Verify every token with the expected algorithm and key, and never allow the "none" algorithm' },
  'insecure-random-token': { kind: 'sast', severity: 'medium', cwe: 'CWE-338', title: 'A token or secret is made with a random generator that is not for security', fix: 'Use a cryptographic generator: crypto.randomBytes or crypto.randomUUID, secrets.token_urlsafe, crypto/rand, RandomNumberGenerator, SecureRandom' },
  'path-from-request': { kind: 'sast', severity: 'high', cwe: 'CWE-22', title: 'A file path comes from the request', fix: 'Do not build a path from request input. Map the input to a known file, or reduce it to a base name and check that the resolved path stays inside the allowed folder' },
  'container-root-user': { kind: 'iac', severity: 'medium', cwe: 'CWE-250', title: 'The container runs as root', fix: 'Add a USER instruction with an unprivileged user to the final stage' },
  'container-latest-tag': { kind: 'iac', severity: 'medium', cwe: null, title: 'A base image has no fixed version (no tag, or "latest")', fix: 'Name a fixed version tag, or better a digest (image@sha256:...)' },
  'container-add-url': { kind: 'iac', severity: 'medium', cwe: 'CWE-494', title: 'ADD downloads a file from a URL without checking it', fix: 'Download with a tool that checks a known checksum, or use ADD --checksum=sha256:...' },
  'container-secret-variable': { kind: 'iac', severity: 'high', cwe: 'CWE-798', title: 'A secret is set in an ENV or ARG instruction, which keeps it in the image or its history', fix: 'Pass secrets at run time, or use build secrets (RUN --mount=type=secret) instead of ENV or ARG' },
  'container-privileged': { kind: 'iac', severity: 'high', cwe: 'CWE-250', title: 'A container runs privileged', fix: 'Remove privileged mode and grant only the capabilities the container needs (cap_add, securityContext.capabilities)' },
  'container-host-namespace': { kind: 'iac', severity: 'high', cwe: 'CWE-668', title: 'A container shares the host network or process space', fix: 'Remove hostNetwork, hostPID or network_mode: host, and publish only the ports that are needed' },
  'container-privilege-escalation': { kind: 'iac', severity: 'medium', cwe: 'CWE-250', title: 'A container may gain more privileges, or runs as user 0', fix: 'Set allowPrivilegeEscalation: false and runAsNonRoot: true with a non-zero runAsUser' },
  'container-no-limits': { kind: 'iac', severity: 'medium', cwe: 'CWE-770', title: 'A container has no resource limits', fix: 'Set memory and CPU limits (resources.limits in Kubernetes, deploy.resources.limits or mem_limit in Compose)' },
  'public-storage': { kind: 'iac', severity: 'high', cwe: 'CWE-732', title: 'Storage is readable by the public', fix: 'Make the bucket or container private, block public access, and share single objects through signed URLs when needed' },
  'open-admin-port': { kind: 'iac', severity: 'high', cwe: 'CWE-284', title: 'An administration or database port is open to the whole internet (0.0.0.0/0)', fix: 'Allow the port only from known address ranges, a bastion host or a VPN' },
  'debug-in-production': { kind: 'config', severity: 'medium', cwe: 'CWE-489', title: 'Debugging is on in a production configuration', fix: 'Turn debugging off in production settings and keep detailed errors to development' },
  'cookie-flags-off': { kind: 'config', severity: 'medium', cwe: 'CWE-614', title: 'A cookie is sent without the Secure or HttpOnly flag', fix: 'Set Secure and HttpOnly on session and authentication cookies (and SameSite)' },
  'auth-missing': { kind: 'auth', severity: 'high', cwe: 'CWE-306', title: 'An operation that the API contract protects has no authentication in front of its handler', fix: 'Put the project\'s authentication middleware, guard or dependency on the route, or change the contract if the operation is meant to be public' },
};

// ---- small text helpers (each one linear) ----------------------------------------------------------------------------------

/** The arguments of a call whose "(" ends just before `start`: up to the matching ")", at most 600 characters. */
export function callArgs(line, start) {
  let depth = 0; const end = Math.min(line.length, start + 600);
  for (let i = start; i < end; i++) {
    const c = line[i];
    if (c === '"' || c === "'" || c === '`') { const q = c; for (i++; i < end && line[i] !== q; i++) if (line[i] === '\\') i++; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return line.slice(start, i); depth--; }
  }
  return line.slice(start, end);
}
/** Top-level arguments of an argument list. */
export function splitArgs(args) {
  const out = []; let depth = 0; let from = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (c === '"' || c === "'" || c === '`') { const q = c; for (i++; i < args.length && args[i] !== q; i++) if (args[i] === '\\') i++; continue; }
    if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--; else if (c === ',' && depth === 0) { out.push(args.slice(from, i)); from = i + 1; }
  }
  out.push(args.slice(from)); return out.map((a) => a.trim()).filter(Boolean);
}
const stripStrings = (s) => s.replace(/'(?:[^'\\\n]|\\.){0,500}'|"(?:[^"\\\n]|\\.){0,500}"/g, '""');
/** A value made of more than fixed strings: a name, a call, an interpolation or a join. */
function dynamic(arg, lang) {
  const a = String(arg ?? '').trim(); if (!a) return false;
  if (lang === 'js' && /`/.test(a)) { if (a.includes('${')) return true; }
  if (lang === 'py' && /^[rRbBuU]?[fF][rRbB]?['"]/.test(a) && a.includes('{')) return true;
  if (lang === 'cs' && /^(?:\$@?|@\$)"/.test(a) && a.includes('{')) return true;
  return /[A-Za-z_$]/.test(stripStrings(a).replace(/`[^`]{0,500}`/g, '""').replace(/^[rRbBuUfF]{1,2}""/, ''));
}
/** A value joined or formatted from parts, as opposed to a single name (which says nothing about how it was made). */
function joined(arg, lang) {
  const a = String(arg ?? '').trim(); if (!a) return false;
  if (lang === 'js' && /`[^`]{0,500}\$\{/.test(a)) return true;
  if (lang === 'py' && /^[rRbBuU]?[fF][rRbB]?['"]/.test(a) && a.includes('{')) return true;
  if (lang === 'cs' && /(?:\$@?|@\$)"[^"]{0,500}\{/.test(a)) return true;
  const rest = stripStrings(a);
  return /\+/.test(rest) || (lang === 'py' && /%|\.format\(/.test(rest)) || /\b(?:Sprintf|String\.format|String\.Format|string\.Format)\s{0,3}\(/.test(rest);
}
/** Text that may hold a secret value, with the value replaced. Used for every evidence line. */
const SECRET_NAME = /((?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|pwd)[\w-]{0,30}["']?[ \t]{0,3}(?:[:=]|[ \t])[ \t]{0,3}["']?)([^\s"',;)]{1,200})/gi;
export const redactLine = (text) => redact(clip(String(text ?? '').trim(), 300)).replace(SECRET_NAME, (all, name, value) => (/^\[redacted|^\$\{?\w|^process\.env|^os\.(?:environ|getenv)|^\(/.test(value) ? all : `${name}[redacted]`));
const normal = (s) => redactLine(s).replace(/\s+/g, ' ').trim();
const commentLine = (t, lang) => /^(?:\/\/|\/\*|\*)/.test(t) || ((lang === 'py' || !lang) && t.startsWith('#'));

// ---- code rules (one line, or a small window) --------------------------------------------------------------------------------

const PASSWORD_WORD = /pass(?:word|wd|phrase)|\bpwd\b/i;
const TOKEN_WORD = /token|secret|passw|nonce|salt|\botp\b|session[_-]?id|sessionid|api[_-]?key|apikey|reset[_-]?code|csrf/i;
const REQUEST_JS = /\b(?:req|request)\.(?:params|query|body)\b|\bctx\.(?:params|query|request\.body)\b/;
const near = (lines, i, re, span = 2) => lines.slice(Math.max(0, i - span), i + span + 1).some((l) => re.test(l.slice(0, LINE)));
const argsAt = (c) => callArgs(c.line, c.m.index + c.m[0].length);

/** [rule, languages, pattern, check]. The pattern finds a place cheaply; the check decides from the call's arguments. */
const CODE = [
  ['code-eval', ['js'], /(?<![\w$.])eval\s{0,5}\(/, (c) => dynamic(splitArgs(argsAt(c))[0], 'js')],
  ['code-eval', ['js'], /(?<![\w$.])new\s{1,5}Function\s{0,5}\(/, (c) => splitArgs(argsAt(c)).some((a) => dynamic(a, 'js'))],
  ['code-eval', ['py'], /(?<![\w.])(?:eval|exec)\s{0,5}\(/, (c) => dynamic(splitArgs(argsAt(c))[0], 'py')],
  ['command-concat', ['js'], /(?:(?<![\w$.])|\b(?:cp|child_process|childProcess)\s{0,3}\.\s{0,3})(?:exec|execSync)\s{0,5}\(/, (c) => joined(splitArgs(argsAt(c))[0], 'js')],
  ['command-concat', ['py'], /\bos\.(?:system|popen)\s{0,5}\(/, (c) => joined(splitArgs(argsAt(c))[0], 'py')],
  ['command-concat', ['py'], /\bsubprocess\.(?:run|call|Popen|check_output|check_call)\s{0,5}\(/, (c) => { const a = argsAt(c); return /\bshell\s{0,3}=\s{0,3}True\b/.test(a) && joined(splitArgs(a)[0], 'py'); }],
  ['command-concat', ['go'], /\bexec\.Command(?:Context)?\s{0,5}\(/, (c) => { const a = splitArgs(argsAt(c)); return a.some((x) => /^"(?:\/bin\/)?(?:sh|bash|zsh|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)"$/.test(x)) && a.some((x) => joined(x, 'go')); }],
  ['command-concat', ['cs'], /\b(?:Process\.Start|new\s{1,5}ProcessStartInfo)\s{0,5}\(/, (c) => splitArgs(argsAt(c)).some((x) => joined(x, 'cs'))],
  ['command-concat', ['java'], /\bgetRuntime\(\)\s{0,5}\.\s{0,5}exec\s{0,5}\(/, (c) => joined(splitArgs(argsAt(c))[0], 'java')],
  ['command-concat', ['java'], /\bnew\s{1,5}ProcessBuilder\s{0,5}\(/, (c) => { const a = splitArgs(argsAt(c)); return a.some((x) => /^"(?:-c|\/c)"$/.test(x)) && a.some((x) => joined(x, 'java')); }],
  ['sql-concat', ['js', 'py', 'go', 'cs', 'java'], /(['"`])\s{0,5}(?:SELECT\b[^'"`\n]{0,300}?\bFROM\b|INSERT\s{1,10}INTO\b|UPDATE\s{1,10}[\w."[\]]{1,80}\s{1,10}SET\b|DELETE\s{1,10}FROM\b)/i, (c) => sqlBuilt(c.line, c.m.index, c.m[1], c.lang)],
  ['weak-password-hash', ['js'], /\bcreateHash\s{0,5}\(\s{0,5}['"](?:md5|sha1)['"]/i, (c) => near(c.lines, c.i, PASSWORD_WORD)],
  ['weak-password-hash', ['py'], /\bhashlib\.(?:md5|sha1)\s{0,5}\(|\bhashlib\.new\s{0,5}\(\s{0,5}['"](?:md5|sha1)['"]/i, (c) => near(c.lines, c.i, PASSWORD_WORD)],
  ['weak-password-hash', ['go'], /\b(?:md5|sha1)\.(?:Sum|New)\s{0,5}\(/, (c) => near(c.lines, c.i, PASSWORD_WORD)],
  ['weak-password-hash', ['cs'], /\b(?:MD5|SHA1)(?:CryptoServiceProvider|Managed)?\s{0,5}(?:\.\s{0,5}(?:Create|HashData)\s{0,5}\(|\()/, (c) => near(c.lines, c.i, PASSWORD_WORD)],
  ['weak-password-hash', ['java'], /\bMessageDigest\.getInstance\s{0,5}\(\s{0,5}"(?:MD5|SHA-?1)"/i, (c) => near(c.lines, c.i, PASSWORD_WORD)],
  ['tls-verification-off', ['js'], /\brejectUnauthorized\s{0,5}:\s{0,5}false\b|\bNODE_TLS_REJECT_UNAUTHORIZED['"\]]{0,2}\s{0,5}=\s{0,5}['"]0['"]/],
  ['tls-verification-off', ['py'], /\bverify\s{0,5}=\s{0,5}False\b|\bssl\._create_unverified_context\b|\bCERT_NONE\b|\bcheck_hostname\s{0,5}=\s{0,5}False\b/],
  ['tls-verification-off', ['go'], /\bInsecureSkipVerify\s{0,5}:\s{0,5}true\b/],
  ['tls-verification-off', ['cs'], /\bServerCertificate(?:Custom)?ValidationCallback\s{0,5}\+?=\s{0,5}[^;\n]{0,200}?=>\s{0,5}true\b|\bDangerousAcceptAnyServerCertificateValidator\b/],
  ['tls-verification-off', ['java'], /\bNoopHostnameVerifier\b|\bALLOW_ALL_HOSTNAME_VERIFIER\b|\bTrustAllStrategy\b|\bsetHostnameVerifier\s{0,5}\(\s{0,5}\([^)\n]{0,60}\)\s{0,5}->\s{0,5}true\b/],
  ['jwt-unverified', ['js'], /\balgorithms?\s{0,5}:\s{0,5}\[?\s{0,5}['"]none['"]/i],
  ['jwt-unverified', ['py'], /\balgorithms\s{0,5}=\s{0,5}\[[^\]\n]{0,100}['"]none['"]|['"]verify_signature['"]\s{0,5}:\s{0,5}False\b|\bjwt\.decode\s{0,5}\([^\n]{0,300}?\bverify\s{0,5}=\s{0,5}False\b/i],
  ['jwt-unverified', ['go'], /\bSigningMethodNone\b|\bUnsafeAllowNoneSignatureType\b|\.ParseUnverified\s{0,5}\(/],
  ['jwt-unverified', ['cs'], /\bRequireSignedTokens\s{0,5}=\s{0,5}false\b|\bValidateIssuerSigningKey\s{0,5}=\s{0,5}false\b/],
  ['jwt-unverified', ['java'], /\.parseClaimsJwt\s{0,5}\(|\.parseUnsecuredClaims\s{0,5}\(|\bAlgorithm\.none\s{0,5}\(/],
  ['insecure-random-token', ['js', 'java'], /\bMath\.random\s{0,5}\(/, (c) => TOKEN_WORD.test(c.line.slice(0, LINE))],
  ['insecure-random-token', ['py'], /(?<![\w.])random\.(?:random|randint|randrange|choice|choices|getrandbits|sample)\s{0,5}\(/, (c) => TOKEN_WORD.test(c.line.slice(0, LINE))],
  ['insecure-random-token', ['go'], /\brand\.(?:Int|Intn|Int31|Int31n|Int63|Int63n|Uint32|Uint64|Float64|Read|IntN|N)\s{0,5}\(/, (c) => TOKEN_WORD.test(c.line.slice(0, LINE)) && c.facts().mathRand && !c.facts().cryptoRand],
  ['insecure-random-token', ['cs', 'java'], /\bnew\s{1,5}Random\s{0,5}\(/, (c) => TOKEN_WORD.test(c.line.slice(0, LINE))],
  ['path-from-request', ['js'], /\b(?:readFile|readFileSync|createReadStream|createWriteStream|writeFile|writeFileSync|appendFile|unlink|unlinkSync|readdir|readdirSync|rm|rmSync|sendFile|download)\s{0,5}\(/, (c) => { const a = argsAt(c); return REQUEST_JS.test(a) && !/\bbasename\s{0,3}\(|\broot\s{0,3}:/.test(a); }],
  ['path-from-request', ['py'], /(?<![\w.])(?:open|send_file|FileResponse)\s{0,5}\(/, (c) => { const a = argsAt(c); return /\brequest\.(?:args|form|values|GET|POST|query_params|path_params|files)\b/.test(a) && !/\b(?:secure_filename|basename)\s{0,3}\(/.test(a); }],
  ['path-from-request', ['go'], /\b(?:os\.(?:Open|OpenFile|ReadFile|Create|Remove|RemoveAll|WriteFile)|ioutil\.ReadFile|http\.ServeFile)\s{0,5}\(/, (c) => { const a = argsAt(c); return /\br\.(?:URL\.Query\(\)|FormValue\(|PostFormValue\(|PathValue\(|URL\.Path\b)|\bc\.(?:Param|Query)\(/.test(a) && !/\bfilepath\.Base\(/.test(a); }],
  ['path-from-request', ['cs'], /\b(?:File\.(?:ReadAllText|ReadAllBytes|ReadAllLines|OpenRead|OpenWrite|Open|Delete|WriteAllText|WriteAllBytes)|PhysicalFile|new\s{1,5}FileStream)\s{0,5}\(/, (c) => { const a = argsAt(c); return /\bRequest\.(?:Query|Form|RouteValues)\b/.test(a) && !/\bGetFileName\s{0,3}\(/.test(a); }],
  ['path-from-request', ['java'], /\bnew\s{1,5}(?:File|FileInputStream|FileReader|FileOutputStream)\s{0,5}\(|\bPaths\.get\s{0,5}\(|\bPath\.of\s{0,5}\(/, (c) => /\bgetParameter\s{0,3}\(/.test(argsAt(c))],
];
/** Cookie flags turned off explicitly. Checked in code and configuration; a flag that is only missing is not reported. */
const COOKIE = [
  [['js'], /\b(?:httpOnly|httponly|secure)\s{0,5}:\s{0,5}false\b/, true],
  [['py'], /\b(?:SESSION|CSRF|REMEMBER)_COOKIE_(?:SECURE|HTTPONLY)\s{0,5}=\s{0,5}False\b|\bset_cookie\s{0,5}\([^\n]{0,300}?\b(?:secure|httponly)\s{0,5}=\s{0,5}False\b/, false],
  [['cs'], /\b(?:HttpOnly|Secure)\s{0,5}=\s{0,5}false\b/, true],
  [['cs', 'config'], /\bCookieSecurePolicy\.None\b|\brequireSSL\s{0,3}=\s{0,3}"false"|\bhttpOnlyCookies\s{0,3}=\s{0,3}"false"/i, false],
  [['java'], /\.set(?:HttpOnly|Secure)\s{0,5}\(\s{0,5}false\s{0,5}\)/, true],
  [['config'], /^\s{0,10}server\.servlet\.session\.cookie\.(?:secure|http-only)\s{0,5}[=:]\s{0,5}false\b/, false],
  [['go'], /\b(?:HttpOnly|Secure)\s{0,5}:\s{0,5}false\b/, true],
];
const CORS_ANY = /\borigin\s{0,5}:\s{0,5}['"]\*['"]|Access-Control-Allow-Origin['"]?\s{0,5}[,:]\s{0,5}['"]\*['"]|\ballow_origins\s{0,5}=\s{0,5}\[\s{0,5}['"]\*['"]|\bAllowAnyOrigin\s{0,5}\(|\b[aA]llowedOrigins?\s{0,5}\(\s{0,5}"\*"|\bAllowOrigins\s{0,5}:\s{0,5}\[\]string\{\s{0,5}"\*"|\bCORS_(?:ALLOW_ALL_ORIGINS|ORIGIN_ALLOW_ALL)\s{0,5}=\s{0,5}True\b|\borigins\s{0,5}=\s{0,5}['"]\*['"]/;
const CORS_CRED = /\bcredentials\s{0,5}:\s{0,5}true\b|Access-Control-Allow-Credentials['"]?\s{0,5}[,:]\s{0,5}['"]?true|\ballow_credentials\s{0,5}=\s{0,5}True\b|\bAllowCredentials\s{0,5}(?:\(|:\s{0,5}true)|\ballowCredentials\s{0,5}\(\s{0,5}true|\bCORS_ALLOW_CREDENTIALS\s{0,5}=\s{0,5}True\b|\bsupports_credentials\s{0,5}=\s{0,5}True\b/;

/** Is the SQL text that starts with the quote at `at` joined or formatted with values? */
function sqlBuilt(line, at, q, lang) {
  let end = -1; const stop = Math.min(line.length, at + LINE);
  for (let i = at + 1; i < stop; i++) { if (line[i] === '\\') { i++; continue; } if (line[i] === q) { end = i; break; } }
  const body = line.slice(at + 1, end < 0 ? stop : end); const before = line.slice(Math.max(0, at - 3), at);
  if (q === '`' && body.includes('${')) return true;
  if (lang === 'py' && /(?:^|[^\w])[rR]?[fF][rR]?$/.test(before) && /\{[^}]/.test(body)) return true;
  if (lang === 'cs' && /(?:\$@?|@\$)$/.test(before) && /\{[^}]/.test(body)) return true;
  if (end < 0) return false;
  const after = line.slice(end + 1, end + 60).trimStart();
  if (after.startsWith('+')) return true;
  if (lang === 'py' && (/^%\s{0,3}[\w(]/.test(after) || after.startsWith('.format('))) return true;
  return /%[sdvq]/.test(body) && /\b(?:Sprintf|String\.format|format)\s{0,3}\(\s{0,3}$/.test(line.slice(Math.max(0, at - 60), at));
}

/** A hit: { rule, line (1-based), text (the line), key (what makes it unique when the line says too little), severity, cwe }. */
function codeHits(file, text, lang, lines) {
  const out = []; const isConfig = !lang;
  // Facts of the whole file, worked out once when a rule first asks, so a rule never searches the file for each line.
  let known = null; const facts = () => (known ??= { mathRand: /"math\/rand(?:\/v2)?"/.test(text), cryptoRand: text.includes('"crypto/rand"') });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].length > LINE ? lines[i].slice(0, LINE) : lines[i]; const t = line.trim(); if (!t || commentLine(t, lang)) continue;
    if (lang) {
      const done = new Set();
      for (const [rule, langs, re, check] of CODE) {
        if (done.has(rule) || !langs.includes(lang)) continue;
        const m = re.exec(line); if (!m) continue;
        if (check && !check({ line, m, lines, i, text, lang, file, facts })) continue;
        done.add(rule); out.push({ rule, line: i + 1, text: line });
      }
    }
    for (const [langs, re, needsCookie] of COOKIE) {
      if (!langs.includes(lang ?? 'config')) continue;
      const m = re.exec(line); if (!m) continue;
      if (needsCookie && !near(lines, i, /cookie|session/i, 4)) continue;
      out.push({ rule: 'cookie-flags-off', line: i + 1, text: line, cwe: /secure|ssl/i.test(m[0]) && !/http/i.test(m[0]) ? 'CWE-614' : 'CWE-1004' }); break;
    }
  }
  if (!isConfig) {
    // CORS: an origin of "*" with credentials allowed within a few lines of it.
    const any = []; const cred = [];
    for (let i = 0; i < lines.length; i++) { const l = lines[i].slice(0, LINE); if (CORS_ANY.test(l)) any.push(i); if (CORS_CRED.test(l)) cred.push(i); }
    // Both lists are in line order, so one pass finds the nearest credentials line for each origin line.
    let k = 0;
    for (const i of any) { while (k < cred.length && cred[k] < i - WINDOW) k++; if (k < cred.length && cred[k] <= i + WINDOW) out.push({ rule: 'cors-any-origin-credentials', line: i + 1, text: lines[i].slice(0, LINE) }); }
  }
  return out;
}

// ---- infrastructure and container configuration -------------------------------------------------------------------------

// A variable named like a secret, but not one that only points to it (DB_PASSWORD_FILE, TOKEN_URL).
const SECRET_VAR = /(?:^|[_.-])(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)(?:$|[_.-])/i;
const POINTER = /[_.-](?:url|uri|path|file|dir|name|host|port|user|endpoint|type|length|ttl|expiry|header)$/i;
const indent = (l) => l.length - l.trimStart().length;

function dockerHits(lines) {
  const out = []; const stages = new Set(); let lastFrom = null; let user = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].slice(0, LINE); const t = l.trim(); if (!t || t.startsWith('#')) continue;
    const m = /^([A-Za-z]+)\s{1,20}(.*)$/.exec(t); if (!m) continue; const op = m[1].toUpperCase(); const rest = m[2];
    if (op === 'FROM') {
      const parts = rest.split(/\s+/).filter((p) => !p.startsWith('--')); const image = parts[0] ?? ''; const alias = /^as$/i.test(parts[1] ?? '') ? parts[2] : null;
      lastFrom = { line: i, image }; user = null; if (alias) stages.add(alias.toLowerCase());
      if (image && !/^scratch$/i.test(image) && !stages.has(image.toLowerCase()) && !image.includes('$') && !image.includes('@')) {
        const name = image.slice(image.lastIndexOf('/') + 1); const tag = name.includes(':') ? name.slice(name.indexOf(':') + 1) : '';
        if (!tag || tag === 'latest') out.push({ rule: 'container-latest-tag', line: i + 1, text: l, key: image });
      }
    } else if (op === 'USER') user = { line: i, name: rest.trim() };
    else if (op === 'ADD' && /(?:^|\s)https?:\/\//i.test(rest) && !/--checksum=/.test(rest)) out.push({ rule: 'container-add-url', line: i + 1, text: l });
    else if (op === 'ENV' || op === 'ARG') {
      for (const v of rest.matchAll(/([A-Za-z_][\w.-]{0,80})(?:(=)("[^"]{0,500}"|'[^']{0,500}'|\S{1,500})?|\s{1,10}(\S[^\n]{0,500}))?/g)) {
        if (!SECRET_VAR.test(v[1]) || POINTER.test(v[1])) continue; const value = (v[3] ?? v[4] ?? '').replace(/^["']|["']$/g, '');
        if (op === 'ENV' && (!value || /^\$\{?\w+\}?$/.test(value))) continue;
        out.push({ rule: 'container-secret-variable', line: i + 1, text: `${op} ${v[1]}${value ? '=[redacted]' : ''}`, key: `${op} ${v[1]}`, severity: value ? 'high' : 'medium' });
      }
    }
  }
  if (lastFrom && (!user || /^(?:root|0)(?::(?:root|0))?$/i.test(user.name))) out.push({ rule: 'container-root-user', line: (user ?? lastFrom).line + 1, text: lines[(user ?? lastFrom).line].slice(0, LINE), key: `final stage ${lastFrom.image}` });
  return out;
}

const LIMIT_KEYS = /^\s{0,60}(?:mem_limit|memory|cpus|cpu|limits)\s{0,5}:/;
function composeHits(lines) {
  const out = []; let svcIndent = -1; let inServices = -1; let current = null;
  const close = () => { if (current && !current.limited) out.push({ rule: 'container-no-limits', line: current.line + 1, text: lines[current.line].slice(0, LINE), key: `service ${current.name}` }); current = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].slice(0, LINE); const t = l.trim(); if (!t || t.startsWith('#')) continue; const n = indent(l);
    if (/^services\s{0,5}:\s{0,5}$/.test(t)) { close(); inServices = n; svcIndent = -1; continue; }
    if (inServices >= 0 && n <= inServices) { close(); inServices = -1; }
    if (inServices >= 0) {
      if (svcIndent < 0 && n > inServices) svcIndent = n;
      if (n === svcIndent && /^[\w.-]{1,80}\s{0,5}:/.test(t)) { close(); current = { name: t.split(':')[0].trim(), line: i, limited: false }; continue; }
      if (current && LIMIT_KEYS.test(l)) current.limited = true;
    }
    if (/^privileged\s{0,5}:\s{0,5}(?:true|yes)\b/i.test(t)) out.push({ rule: 'container-privileged', line: i + 1, text: l });
    if (/^(?:network_mode|pid)\s{0,5}:\s{0,5}['"]?host\b/i.test(t)) out.push({ rule: 'container-host-namespace', line: i + 1, text: l });
  }
  close();
  return out;
}

function kubeHits(lines) {
  const out = []; let doc = { from: 0, containers: -1, limited: false };
  const end = () => { if (doc.containers >= 0 && !doc.limited) out.push({ rule: 'container-no-limits', line: doc.containers + 1, text: lines[doc.containers].slice(0, LINE), key: `document at line ${doc.from + 1}` }); };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].slice(0, LINE); const t = l.trim();
    if (/^---/.test(l)) { end(); doc = { from: i, containers: -1, limited: false }; continue; }
    if (!t || t.startsWith('#')) continue;
    if (doc.containers < 0 && /^containers\s{0,5}:/.test(t)) doc.containers = i;
    if (/^limits\s{0,5}:/.test(t)) doc.limited = true;
    if (/^privileged\s{0,5}:\s{0,5}true\b/.test(t)) out.push({ rule: 'container-privileged', line: i + 1, text: l });
    if (/^(?:hostNetwork|hostPID|hostIPC)\s{0,5}:\s{0,5}true\b/.test(t)) out.push({ rule: 'container-host-namespace', line: i + 1, text: l });
    if (/^allowPrivilegeEscalation\s{0,5}:\s{0,5}true\b|^runAsUser\s{0,5}:\s{0,5}0\s{0,5}$|^runAsNonRoot\s{0,5}:\s{0,5}false\b/.test(t)) out.push({ rule: 'container-privilege-escalation', line: i + 1, text: l });
  }
  end();
  return out;
}

const ADMIN_PORTS = [22, 23, 445, 1433, 1521, 2375, 2376, 3306, 3389, 5432, 5601, 5900, 6379, 9200, 9300, 11211, 27017];
const WORLD = /"(?:0\.0\.0\.0\/0|::\/0)"|source_address_prefix[ \t]{0,40}=[ \t]{0,10}"(?:\*|Internet|0\.0\.0\.0\/0|Any)"/i;
function terraformHits(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].slice(0, LINE).trim();
    if (/^acl[ \t]{0,40}=[ \t]{0,10}"(?:public-read|public-read-write|authenticated-read)"/.test(t) || /^(?:members?)[ \t]{0,40}=[ \t]{0,10}\[?[^\n]{0,200}?"(?:allUsers|allAuthenticatedUsers)"/.test(t) || /^(?:allow_blob_public_access|allow_nested_items_to_be_public)[ \t]{0,40}=[ \t]{0,10}true\b/.test(t) || /^container_access_type[ \t]{0,40}=[ \t]{0,10}"(?:blob|container)"/.test(t)) out.push({ rule: 'public-storage', line: i + 1, text: lines[i] });
    if (/^(?:block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)[ \t]{0,40}=[ \t]{0,10}false\b/.test(t)) out.push({ rule: 'public-storage', line: i + 1, text: lines[i], severity: 'medium' });
  }
  // Blocks that allow traffic in: ingress { }, aws_security_group_rule, aws_vpc_security_group_ingress_rule, security_rule { }.
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].slice(0, LINE).trim();
    if (!/^(?:ingress\s{0,5}\{|security_rule\s{0,5}\{|resource\s{1,5}"(?:aws_security_group_rule|aws_vpc_security_group_ingress_rule|azurerm_network_security_rule)")/.test(t)) continue;
    let depth = 0; let j = i; const body = [];
    for (; j < lines.length && j < i + 200; j++) { const l = lines[j].slice(0, LINE); body.push(l); for (const c of l.replace(/"(?:[^"\\]|\\.){0,500}"/g, '""')) { if (c === '{') depth++; else if (c === '}') depth--; } if (depth <= 0 && j > i) break; if (depth <= 0 && l.includes('{') && l.includes('}')) break; }
    const start = i; i = Math.max(i, j); // the block is read once; the next search starts after it
    const text = body.join('\n'); const num = (k) => { const m = new RegExp(`\\b${k}[ \\t]{0,40}=[ \\t]{0,10}"?(-?\\d{1,5})"?`).exec(text); return m ? Number(m[1]) : null; };
    if (/\btype[ \t]{0,40}=[ \t]{0,10}"egress"|\bdirection[ \t]{0,40}=[ \t]{0,10}"Outbound"|\baccess[ \t]{0,40}=[ \t]{0,10}"Deny"/i.test(text) || !WORLD.test(text)) continue;
    let from = num('from_port'); let to = num('to_port');
    const range = /\bdestination_port_ranges?[ \t]{0,40}=[ \t]{0,10}\[?\s{0,5}"(\*|\d{1,5})(?:-(\d{1,5}))?"/.exec(text);
    if (range) { if (range[1] === '*') { from = 0; to = 65535; } else { from = Number(range[1]); to = Number(range[2] ?? range[1]); } }
    const all = /\b(?:ip_)?protocol[ \t]{0,40}=[ \t]{0,10}"(?:-1|all|\*)"/i.test(text) && (from === null || (from === 0 && (to === 0 || to === 65535)));
    const open = all ? ADMIN_PORTS : ADMIN_PORTS.filter((p) => from !== null && p >= from && p <= (to ?? from));
    if (open.length) out.push({ rule: 'open-admin-port', line: start + 1, text: lines[start], key: `${t} ports ${open.join(',')}`, detail: `port(s) ${open.slice(0, 6).join(', ')}${open.length > 6 ? ', ...' : ''}` });
  }
  return out;
}

function productionConfigHits(file, lines) {
  if (!PROD.test(file) && !/(?:^|\/)web\.config$/i.test(file)) return [];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].slice(0, LINE); const t = l.trim(); if (!t || t.startsWith('#') || t.startsWith('//')) continue;
    if (/^["']?(?:DEBUG|APP_DEBUG|FLASK_DEBUG|DJANGO_DEBUG|debug)["']?\s{0,5}[:=]\s{0,5}["']?(?:true|1|on|yes)["']?\s{0,3}[,;]?$/i.test(t) || /<compilation\b[^>\n]{0,200}\bdebug\s{0,3}=\s{0,3}"true"/i.test(t)) out.push({ rule: 'debug-in-production', line: i + 1, text: l });
  }
  return out;
}

// ---- running the checks --------------------------------------------------------------------------------------------------

const KINDS = ['sast', 'iac', 'config'];
/** Which kinds look at a file, or none. Tests, fixtures and third-party folders are left out. */
export function kindsFor(file) {
  const f = toPosix(file); if (SKIP.test(f) || TEST.test(f) || LOCKFILE.test(f)) return [];
  const out = [];
  if (languageOf(f)) out.push('sast', 'config');
  if (DOCKER.test(f) || COMPOSE.test(f) || /\.tf$/i.test(f) || (YAML.test(f) && !/(?:^|\/)\.github\//.test(f))) out.push('iac');
  if (!languageOf(f) && ((CONFIG_EXT.test(f) && PROD.test(f)) || APP_CONFIG.test(f))) out.push('config');
  return uniq(out);
}

/**
 * The hits of every built-in check in one file's text: [{ rule, kind, line, text, key, severity, cwe, detail }].
 * `kinds` limits which kinds are looked for.
 */
export function scanText(file, text, { kinds = KINDS } = {}) {
  const f = toPosix(file); const lang = languageOf(f); const lines = String(text ?? '').split('\n'); const out = [];
  const want = new Set(kinds);
  if (want.has('sast') || want.has('config')) out.push(...codeHits(f, text, lang, lines));
  if (!lang && want.has('config')) out.push(...productionConfigHits(f, lines));
  if (lang === 'py' && want.has('config')) out.push(...productionConfigHits(f, lines));
  if (want.has('iac')) {
    if (DOCKER.test(f)) out.push(...dockerHits(lines));
    else if (COMPOSE.test(f)) out.push(...composeHits(lines));
    else if (YAML.test(f) && /^apiVersion\s{0,5}:/m.test(text) && /^kind\s{0,5}:/m.test(text)) out.push(...kubeHits(lines));
    else if (/\.tf$/i.test(f)) out.push(...terraformHits(lines));
  }
  return out.map((h) => ({ ...h, kind: RULES[h.rule].kind })).filter((h) => want.has(h.kind));
}

/** Turns hits into findings with stable IDs: the rule, the file and a hash of the redacted, normalised line (or its key). */
export function hitFindings(file, hits, idOf) {
  const seen = new Map(); const out = [];
  for (const h of hits) {
    const r = RULES[h.rule]; const snippet = h.key ? `key:${normal(h.key)}` : normal(h.text);
    const base = `${file}#${sha256(snippet).slice(0, 16)}`; const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    const location = n > 1 ? `${base}#${n}` : base; const severity = h.severity ?? r.severity; const cwe = h.cwe ?? r.cwe;
    out.push({
      id: idOf(r.kind, h.rule, location), kind: r.kind, tool: 'devpilot', rule: h.rule, subject: file, component: file, location: file, scope: file, file, line: h.line, severity, cwe,
      title: clip(`${file}:${h.line}: ${r.title}${h.detail ? ` (${h.detail})` : ''}`, 300), evidence: clip(`${file}, line ${h.line}: ${redactLine(h.text)}`, 600),
      remediation: `${r.fix}. Then run: devpilot security scan --only ${r.kind}`,
    });
  }
  return out;
}

/**
 * Runs the built-in sast, iac and config checks over the given files (paths relative to root, as Git lists them).
 * Returns one result per kind: { findings, covered, complete, summary }. A file larger than 1 MB is not read, which makes
 * the result incomplete; a file that is no longer listed counts as covered, because it is not part of the project now.
 */
export function codeScan(root, files, { idOf, read = (f) => fs.readFileSync(path.join(root, f)) } = {}) {
  const list = files.map(toPosix); const scanned = { sast: new Set(), iac: new Set(), config: new Set() }; const skipped = []; const found = { sast: [], iac: [], config: [] };
  const relevant = list.map((f) => [f, kindsFor(f)]).filter(([, k]) => k.length);
  const over = relevant.length > MAX_FILES ? relevant.slice(MAX_FILES) : [];
  for (const [f, kinds] of relevant.slice(0, MAX_FILES)) {
    let buf; try { const st = fs.statSync(path.join(root, f)); if (!st.isFile()) continue; if (st.size > MAX_FILE) { skipped.push([f, kinds]); continue; } buf = read(f); } catch { continue; }
    for (const k of kinds) scanned[k].add(f);
    if (buf.subarray(0, 8000).includes(0)) continue; // binary
    for (const x of hitFindings(f, scanText(f, buf.toString('utf8'), { kinds }), idOf)) found[x.kind].push(x);
  }
  // A file that was not read leaves only the kinds that would have read it incomplete.
  const listed = new Set(list); const mine = (k, l) => l.filter(([, kinds]) => kinds.includes(k)).length;
  return Object.fromEntries(KINDS.map((k) => [k, {
    findings: found[k], covered: { has: (f) => scanned[k].has(f) || !listed.has(f) }, complete: mine(k, skipped) + mine(k, over) === 0,
    summary: `${scanned[k].size} file(s) checked by ${Object.values(RULES).filter((r) => r.kind === k).length} built-in rule(s)${mine(k, skipped) ? `, ${mine(k, skipped)} larger than 1 MB not read` : ''}${mine(k, over) ? `, ${mine(k, over)} over the limit of ${MAX_FILES} files not read` : ''}`,
  }]));
}

/**
 * Hits on the lines a change adds, for reviewers: sast and config rules only, because container and infrastructure rules
 * need the whole file. Test files are left out. At most `max` hits.
 */
export function addedLineHits(added, { max = 30 } = {}) {
  const out = [];
  for (const [file, text] of added) {
    const f = toPosix(file); if (!kindsFor(f).some((k) => k === 'sast' || k === 'config') || !text) continue;
    for (const h of scanText(f, text, { kinds: ['sast', 'config'] })) { out.push({ file: f, rule: h.rule, severity: h.severity ?? RULES[h.rule].severity, cwe: h.cwe ?? RULES[h.rule].cwe, title: RULES[h.rule].title, text: redactLine(h.text) }); if (out.length >= max) return out; }
  }
  return out;
}

/** A mark of what the code scans looked at: the tree of the checked-out commit. A later commit makes the scan out of date. */
export function treeMark(git) { try { const h = git.head(); return h ? `tree:${git.tree(h)}` : null; } catch { return null; } }

// ---- authentication of protected operations ---------------------------------------------------------------------------------

const OPS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const AUTH_NAME = /(?:auth|jwt|passport|guard|protect|permission|role|verify|ensure|require(?:s)?User|admin|isLogged|signedIn|bearer|login|session)/i;
const join = (...parts) => `/${parts.map((p) => String(p ?? '').replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;

/** Operations whose contract asks for a security requirement: their own non-empty `security`, or the document's. */
export function protectedOperations(doc) {
  const globalReq = Array.isArray(doc?.security) && doc.security.some((s) => s && Object.keys(s).length);
  const bases = uniq((Array.isArray(doc?.servers) ? doc.servers : []).map((s) => { try { return new URL(s?.url ?? '', 'http://host.invalid').pathname.replace(/\/$/, ''); } catch { return ''; } }).filter((b) => b && b !== '/'));
  const out = [];
  for (const [p, item] of Object.entries(doc?.paths ?? {})) for (const [m, op] of Object.entries(item ?? {})) {
    if (!OPS.has(m.toLowerCase()) || !op || typeof op !== 'object') continue;
    const own = Array.isArray(op.security) ? op.security : null;
    const needs = own ? own.length > 0 && own.every((s) => s && Object.keys(s).length) : globalReq;
    if (needs) out.push({ method: m.toUpperCase(), path: p, text: `${m.toUpperCase()} ${p}`, shapes: uniq([routeShape(p), ...bases.map((b) => routeShape(`${b}${p}`))]) });
  }
  return out;
}

/** The .use() and .addHook() calls of a file that name authentication, in line order: { k (0-based line), mount, text }. */
function authUses(lines) {
  const out = [];
  for (let k = 0; k < lines.length; k++) {
    const m = /\.\s{0,3}(?:use|addHook)\s{0,3}\(([^\n]{0,300})/.exec(lines[k].slice(0, LINE)); if (!m || !AUTH_NAME.test(m[1])) continue;
    out.push({ k, mount: /^\s{0,3}['"`](\/[^'"`]*)/.exec(m[1])?.[1] ?? null, text: m[0].trim() });
  }
  return out;
}

/** The middleware named between a JavaScript route's path and its handler, and the file-wide or global .use() calls. */
function jsProtection(route, lines, globals, uses = authUses(lines)) {
  const line = (lines[route.line - 1] ?? '').slice(0, LINE); const at = line.search(/['"`]\//); if (at < 0) return null;
  const close = line.indexOf(line[at], at + 1); let rest = close < 0 ? '' : line.slice(close + 1);
  // A call that goes on over the next lines: its arguments are read from them too.
  for (let k = route.line; k < Math.min(lines.length, route.line + 3) && /[,(]\s{0,5}$/.test(rest); k++) rest += ` ${lines[k].slice(0, 300)}`;
  const stop = rest.search(/\(\s{0,3}(?:req|request|ctx|c|context)\b|\basync\b|\bfunction\b|=>/);
  const args = splitArgs((stop < 0 ? rest : rest.slice(0, stop)).replace(/^\s{0,5},/, '').replace(/\)\s{0,5};?\s{0,5}$/, ''));
  if (stop < 0) args.pop(); // a named handler is the last argument, and is not middleware
  const named = args.find((a) => AUTH_NAME.test(a)); if (named) return `middleware ${clip(named, 60)}`;
  // router.use(auth) or router.use('/admin', auth) earlier in the same file.
  for (const u of uses) { if (u.k >= route.line - 1) break; if (!u.mount || route.path.startsWith(u.mount)) return `${clip(u.text, 60)} earlier in the same file`; }
  return globals.length ? `${globals[0]} (applied to every route)` : null;
}
function pyProtection(lines, route, fileWide) {
  // The decorators stacked on the route's function, and the function's signature up to its colon.
  const at = route.line - 1; let top = at; while (top > 0 && /^\s{0,40}@/.test(lines[top - 1])) top--;
  let def = at; while (def < Math.min(lines.length - 1, at + 8) && !/^\s{0,40}(?:async\s{1,5})?def\s/.test(lines[def])) def++;
  let end = def; while (end < Math.min(lines.length - 1, def + 6) && !/\)\s{0,5}(?:->[^:\n]{0,80})?:\s{0,5}$/.test(lines[end])) end++;
  const text = lines.slice(top, end + 1).map((l) => l.slice(0, LINE)).join('\n');
  const deco = /@\s{0,3}[\w.]{0,60}(?:login_required|auth\w{0,30}|jwt_required|token_required|requires_auth|permission\w{0,30}|roles?_required|roles_accepted)\b/i.exec(text);
  if (deco) return `decorator ${deco[0].replace(/\s+/g, '')}`;
  for (const m of text.matchAll(/\b(?:Depends|Security)\s{0,3}\(\s{0,3}([\w.]{0,80})/g)) if (m[0].startsWith('Security') || AUTH_NAME.test(m[1]) || /current_?user|token|user/i.test(m[1])) return `dependency ${clip(m[0], 60)}`;
  return fileWide;
}

/**
 * The auth check: every operation the approved OpenAPI document protects, found among the routes a static scan sees, must
 * have authentication in front of its handler (middleware, a guard, a decorator or a dependency). Returns
 * { findings, covered, complete, summary, checked }. With no approved contract or no supported framework nothing is checked,
 * which is never a pass. An operation whose route a static scan does not find is listed as not checked.
 */
export function authFindings(root, files, { idOf, dir = root, openapi = null, source = null } = {}) {
  const none = (reason) => ({ findings: [], covered: { has: () => false }, complete: false, checked: false, summary: `not checked: ${reason}` });
  const c = openapi ? { doc: openapi, source: source ?? 'the given OpenAPI document' } : approvedOpenApi(root); if (c.reason) return none(c.reason);
  const ops = protectedOperations(c.doc);
  if (!ops.length) return { findings: [], covered: { has: () => true }, complete: true, checked: true, summary: `${c.source} names no operation with a security requirement, so there was nothing to check` };
  const scan = scanRoutes(dir, files.map(toPosix));
  if (!scan.frameworks.length) return none('no supported server framework was found (Express, Fastify, Koa router, Hono, Restify, NestJS, Flask, FastAPI)');
  const texts = new Map(); const textOf = (f) => { if (!texts.has(f)) { let t = ''; try { const p = path.join(dir, f); if (fs.statSync(p).size <= MAX_FILE) t = fs.readFileSync(p, 'utf8'); } catch { /* unreadable */ } texts.set(f, t); } return texts.get(f); };
  // Authentication applied to every route: app.use(auth) without a path, a global NestJS guard, a FastAPI app with dependencies.
  const globals = [];
  for (const f of uniq([...scan.files, ...files.filter((x) => languageOf(x) && !isTestPath(x) && !SKIP.test(toPosix(x)))]).slice(0, 2000)) {
    const t = textOf(f); if (!t) continue;
    for (const m of t.matchAll(/\b(?:app|server|fastify)\s{0,3}\.\s{0,3}(?:use|addHook)\s{0,3}\(([^\n]{0,300})/g)) if (!/^\s{0,3}['"`]\//.test(m[1]) && AUTH_NAME.test(m[1])) globals.push(`${f}: ${clip(m[0].trim(), 60)}`);
    if (/\buseGlobalGuards\s{0,3}\(|\bAPP_GUARD\b/.test(t)) globals.push(`${f}: a global guard`);
    if (/\bFastAPI\s{0,3}\([^\n]{0,300}?dependencies\s{0,3}=\s{0,3}\[[^\]\n]{0,200}(?:auth|token|user|verify)/i.test(t)) globals.push(`${f}: app-wide dependencies`);
  }
  // Each route's candidate paths (its own, and under every mount prefix) are shaped once, into a map from shape to routes, so
  // each operation is a lookup, not a pass over every route and prefix. Each file is split and searched once.
  const prefixes = uniq(scan.prefixes.map((p) => p.prefix)); const byShape = new Map();
  scan.routes.forEach((r, n) => { for (const sh of uniq([r.path, ...prefixes.map((p) => join(p, r.path))].map(routeShape))) { const l = byShape.get(sh) ?? []; if (l.at(-1) !== n) l.push(n); byShape.set(sh, l); } });
  const facts = new Map(); const factsOf = (file) => {
    if (facts.has(file)) return facts.get(file);
    const t = textOf(file); const lines = t.split('\n'); const cls = t.search(/\bclass\s/); const x = { lines, head: cls < 0 ? '' : t.slice(0, cls) };
    if (languageOf(file) === 'py') x.fileWide = /\bAPIRouter\s{0,3}\([^\n]{0,300}?dependencies\s{0,3}=\s{0,3}\[[^\]\n]{0,200}(?:auth|token|user|verify)/i.test(t) ? 'router dependencies' : /@\s{0,3}\w{0,40}\.before_request[\s\S]{0,400}?(?:auth|login|token|abort\(\s{0,3}401)/i.test(t.slice(0, 200_000)) ? 'a before_request check' : globals[0] ?? null;
    else x.uses = authUses(lines);
    facts.set(file, x); return x;
  };
  const findings = []; const checked = new Set(); const notFound = [];
  for (const op of ops) {
    const at = new Set(); for (const sh of op.shapes) for (const n of byShape.get(sh) ?? []) at.add(n);
    const routes = [...at].sort((a, b) => a - b).map((n) => scan.routes[n]).filter((r) => !r.method || r.method === op.method);
    if (!routes.length) { notFound.push(op.text); continue; }
    checked.add(op.text);
    for (const r of routes) {
      const { lines, head, fileWide, uses } = factsOf(r.file); let how = null;
      if (languageOf(r.file) === 'py') how = pyProtection(lines, r, fileWide);
      else if (/@(?:Get|Post|Put|Patch|Delete|Head|Options|All)\s{0,3}\(/.test(lines[r.line - 1] ?? '')) {
        const above = lines.slice(Math.max(0, r.line - 8), r.line + 3).join('\n');
        how = /@UseGuards\s{0,3}\(/.test(above) ? 'a guard on the method' : /@UseGuards\s{0,3}\(/.test(head) ? 'a guard on the controller' : globals[0] ?? null;
        if (/@Public\s{0,3}\(/.test(above)) how = null;
      } else how = jsProtection(r, lines, globals, uses);
      if (how) continue;
      const rule = RULES['auth-missing'];
      findings.push({ id: idOf('auth', 'auth-missing', op.text), kind: 'auth', tool: 'devpilot', rule: 'auth-missing', subject: op.text, component: r.file, location: op.text, scope: op.text, file: r.file, line: r.line, severity: rule.severity, cwe: rule.cwe,
        title: clip(`${op.text}: ${rule.title}`, 300), evidence: clip(`${c.source} gives ${op.text} a security requirement. The route in ${r.file}, line ${r.line} has no authentication middleware, guard, decorator or dependency that a static scan can see: ${redactLine(lines[r.line - 1] ?? '')}`, 600),
        remediation: `${rule.fix}. Then run: devpilot security scan --only auth` });
      break;
    }
  }
  return { findings, covered: { has: (s) => checked.has(s) }, complete: notFound.length === 0, checked: true,
    summary: `${ops.length} protected operation(s) in ${c.source}; ${checked.size} checked against a static scan of ${scan.frameworks.join(', ')} routes${notFound.length ? `; not checked, no route found by a static scan: ${clip(notFound.join(', '), 300)}` : ''}` };
}

/** A mark of what the auth check looked at: the code and the approved contract. */
export function authMark(root, git) { const c = approvedOpenApi(root); return hashOf([treeMark(git), c.source ?? null, c.doc ? hashOf(c.doc) : c.reason]); }
