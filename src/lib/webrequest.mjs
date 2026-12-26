// Web requests that may make, change or merge a pull request: read by the hook while pull requests or pushing are
// restricted (DP-028). Each program is read from a table of its own options. Only the words of the command are read,
// never what a variable, a file or a substitution holds: an address that holds one counts as unreadable, and a write to
// an unreadable address counts as a write to a pull request.

/** Pull request paths of the hosting services' web interfaces (GitHub, GitLab, Azure DevOps). */
export const PR_PATH = /\/pulls(?:$|[/?])|\/merge_requests(?:$|[/?])|\/pullrequests(?:$|[/?])/i;
/** The web request programs that are read (az is read too, for az repos pr, az devops invoke and az rest). */
export const WEB_PROGRAMS = new Set(['curl', 'wget', 'http', 'https', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr']);

const table = (kinds) => Object.fromEntries(Object.entries(kinds).flatMap(([k, names]) => names.split(/\s+/).filter(Boolean).map((n) => [n, k])));
const letters = (kind, s) => Object.fromEntries([...s].map((c) => [c, kind]));
/**
 * The options of each program, by what they take: M a method, B a body (with a value), F a body (no value), U an
 * address, L a file of addresses, E wget's startup command, V any other value, N no value (wget's switches that take a
 * value only as --name=value among them). An option missing here is
 * unknown: it takes no value as far as the hook knows, so the word after it still counts as an address.
 */
export const WEB_OPTIONS = {
  curl: {
    short: { X: 'M', d: 'B', F: 'B', T: 'B', ...letters('V', 'AbcCDeEHKmoPQrtuUwxyYz') },
    long: table({
      M: 'request',
      U: 'url request-target',
      B: 'data data-ascii data-binary data-raw data-urlencode json form form-string upload-file',
      V: `abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config connect-timeout connect-to continue-at
        cookie cookie-jar create-file-mode crlfile curves delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url
        dump-header ech egd-file engine etag-compare etag-save expect100-timeout ftp-account ftp-alternative-to-user ftp-method
        ftp-port ftp-ssl-ccc-mode happy-eyeballs-timeout-ms haproxy-clientip header help hostpubmd5 hostpubsha256 hsts interface
        ip-tos ipfs-gateway keepalive-cnt keepalive-time key key-type krb libcurl limit-rate local-port login-options mail-auth
        mail-from mail-rcpt max-filesize max-redirs max-time netrc-file noproxy oauth2-bearer output output-dir parallel-max pass
        pinnedpubkey preproxy proto proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type
        proxy-ciphers proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey proxy-service-name
        proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 pubkey quote random-file range
        rate referer resolve retry retry-delay retry-max-time sasl-authzid service-name sigalgs socks4 socks4a socks5
        socks5-gssapi-service socks5-hostname speed-limit speed-time ssl-sessions stderr telnet-option tftp-blksize time-cond
        tls-max tls13-ciphers tlsauthtype tlspassword tlsuser trace trace-ascii trace-config unix-socket url-query user user-agent
        variable vlan-priority write-out`,
      N: `alpn anyauth append basic buffer ca-native cert-status clobber compressed compressed-ssh create-dirs crlf digest disable
        disable-eprt disable-epsv disallow-username-in-url doh-cert-status doh-insecure eprt epsv fail fail-early fail-with-body
        false-start form-escape ftp-create-dirs ftp-pasv ftp-pret ftp-skip-pasv-ip ftp-ssl ftp-ssl-ccc ftp-ssl-control
        ftp-ssl-reqd get globoff haproxy-protocol head http0.9 http1.0 http1.1 http2 http2-prior-knowledge http3 http3-only
        ignore-content-length include insecure ipv4 ipv6 junk-session-cookies keepalive list-only location location-trusted
        mail-rcpt-allowfails manual metalink mptcp negotiate netrc netrc-optional next npn ntlm ntlm-wb out-null parallel
        parallel-immediate path-as-is post301 post302 post303 progress-bar progress-meter proxy-anyauth proxy-basic
        proxy-ca-native proxy-digest proxy-http2 proxy-insecure proxy-negotiate proxy-ntlm proxy-ssl-allow-beast
        proxy-ssl-auto-client-cert proxytunnel raw remote-header-name remote-name remote-name-all remote-time remove-on-error
        retry-all-errors retry-connrefused sasl-ir sessionid show-error show-headers silent skip-existing socks5-basic
        socks5-gssapi socks5-gssapi-nec ssl ssl-allow-beast ssl-auto-client-cert ssl-no-revoke ssl-reqd ssl-revoke-best-effort
        sslv2 sslv3 styled-output suppress-connect-headers tcp-fastopen tcp-nodelay tftp-no-options tlsv1 tlsv1.0 tlsv1.1
        tlsv1.2 tlsv1.3 tr-encoding trace-ids trace-time use-ascii verbose version xattr`,
    }),
  },
  wget: {
    short: { e: 'E', i: 'L', ...letters('V', 'aABDIlnoOPQRtTUwX') },
    long: table({
      M: 'method',
      B: 'post-data post-file body-data body-file',
      L: 'input-file',
      E: 'execute',
      V: `accept accept-regex append-output base bind-address bind-dns-address ca-certificate ca-directory certificate
        certificate-type ciphers compression config connect-timeout crl-file cut-dirs default-page directory-prefix dns-servers
        dns-timeout domains egd-file exclude-directories exclude-domains follow-tags ftp-password ftp-user header hsts-file
        http-password http-user ignore-tags include-directories level limit-rate load-cookies local-encoding max-redirect
        output-document output-file password pinnedpubkey prefer-family private-key private-key-type progress proxy-password
        proxy-user quota random-file read-timeout referer regex-type reject reject-regex rejected-log remote-encoding
        retry-on-http-error save-cookies secure-protocol start-pos timeout tries use-askpass
        user user-agent wait waitretry warc-dedup warc-file warc-header warc-max-size warc-tempdir`,
      N: `adjust-extension ask-password auth-no-challenge background backup-converted backups cache check-certificate
        content-disposition content-on-error continue convert-file-only convert-links cookies debug delete-after directories
        dns-cache follow-ftp force-directories force-html glob help host-directories hsts html-extension http-keep-alive
        https-only if-modified-since ignore-case ignore-length inet4-only inet6-only iri keep-badhash keep-session-cookies
        mirror netrc page-requisites parent passive-ftp preserve-permissions protocol-directories quiet random-wait recursive
        relative remove-listing report-speed restrict-file-names retr-symlinks retry-connrefused save-headers server-response show-progress span-hosts spider
        strict-comments timestamping trust-server-names unlink use-server-timestamps verbose version warc-cdx warc-compression
        warc-digests warc-keep-log xattr`,
    }),
  },
  httpie: {
    short: { f: 'F', j: 'F', ...letters('V', 'aAopPs') },
    long: table({
      F: 'form json multipart',
      B: 'raw',
      V: `auth auth-type boundary cert cert-key cert-key-pass ciphers default-scheme format-options history-print max-headers
        max-redirects output pretty print proxy response-charset response-mime session session-read-only ssl style timeout verify`,
      N: `all body check-status chunked compress continue debug download follow headers help ignore-netrc ignore-stdin meta
        offline path-as-is quiet sorted stream traceback unsorted verbose version`,
    }),
  },
  // Invoke-RestMethod and Invoke-WebRequest, with the common parameters and their aliases. N here are switches.
  ps: {
    short: {},
    long: table({
      M: 'method custommethod',
      U: 'uri',
      B: 'body infile form',
      V: `authentication certificate certificatethumbprint connectiontimeoutseconds contenttype credential erroraction
        errorvariable headers httpversion informationaction informationvariable maximumfollowrellink maximumredirection
        maximumretrycount operationtimeoutseconds outbuffer outfile outvariable pipelinevariable progressaction proxy
        proxycredential responseheadersvariable retryintervalsec sessionvariable sslprotocol statuscodevariable timeoutsec token
        transferencoding unixsocket useragent warningaction warningvariable websession ea wa infa ev wv iv ov ob pv proga`,
      N: `allowinsecureredirect allowunencryptedauthentication debug disablekeepalive followrellink noproxy passthru
        preserveauthorizationonredirect preservehttpmethodonredirect proxyusedefaultcredentials resume skipcertificatecheck
        skipheadervalidation skiphttperrorcheck usebasicparsing usedefaultcredentials verbose vb db`,
    }),
  },
  az: {
    short: { m: 'M', u: 'U', b: 'B', o: 'V' },
    long: table({
      M: 'method', U: 'uri url', B: 'body',
      V: 'headers uri-parameters url-parameters resource output-file output query subscription',
      N: 'debug verbose only-show-errors help skip-authorization-header',
    }),
  },
};
const PROGRAM = { curl: 'curl', wget: 'wget', http: 'httpie', https: 'httpie', irm: 'ps', iwr: 'ps', 'invoke-restmethod': 'ps', 'invoke-webrequest': 'ps', az: 'az' };

/**
 * What an option is: its kind, and whether the name was given in full. A shortened name (PowerShell, HTTPie, wget and
 * older curl releases accept one; where one is not accepted the program refuses the command) has the kind of every
 * option it may stand for, when they all have one kind; otherwise it is unknown. --no-name turns a switch off.
 */
export function optionKind(long, name) {
  if (long[name]) return { kind: long[name], exact: true };
  const kinds = new Set(Object.keys(long).filter((k) => k.startsWith(name)).map((k) => long[k]));
  if (name && kinds.size === 1) return { kind: [...kinds][0], exact: false };
  return { kind: name.startsWith('no-') && name.length > 3 ? 'N' : null, exact: false };
}
// An address that holds a variable ($U, "https://host$P", %U%), a substitution (`cat url`, $(cat url)), a PowerShell
// expression (($b + "/pulls")), a curl template ({{u}}) or a curl file of addresses (@file) may be a pull request path.
const HIDDEN = /[$`(]|%\w+%|\{\{|^@/;
const OPTION_LIKE = /^-[A-Za-z-]/; // a value never starts so for HTTPie, PowerShell and az
// HTTPie's request items, by their separator (the first one in the word, the longest at that place): data, JSON and files
// make a body; Header:value, Header:@file and param==value do not.
const HTTPIE_ITEM = /(:=@|:=|==|=@|=|:@|:|@)/;

/**
 * Does this command make or change a pull request? `p` is the program and `rest` the words after it. A request whose
 * method or body cannot be read counts as a write. Read as PowerShell (`powershell`), curl and wget are also read as
 * Invoke-WebRequest, which they are in Windows PowerShell 5.1. `unsure` (the command's words could not be read exactly)
 * and `fed` (xargs or parallel adds words) make a request without an address of its own unreadable.
 */
export function webRequestChange(p, rest, { powershell = false, unsure = false, fed = false } = {}) {
  const low = rest.map((x) => String(x).toLowerCase());
  if (p === 'az' && low[0] !== 'rest') {
    const k = low.indexOf('pr'); if (low[k - 1] === 'repos' && ['create', 'update', 'reactivate'].includes(low[k + 1])) return 'pr';
    return low.includes('invoke') && low.some((x) => /pullrequest/.test(x)) && !low.some((x, j) => x === '--http-method' && low[j + 1] === 'get') ? 'pr' : null;
  }
  const prog = PROGRAM[p]; if (!prog) return null;
  const words = (p === 'az' ? rest.slice(1) : rest).map(String);
  // curl makes one request per part between --next (or -:): each part is judged on its own.
  const parts = [[]]; for (const w of words) { if (prog === 'curl' && (w === '--next' || w === '-:')) parts.push([]); else parts.at(-1).push(w); }
  const readings = [prog, ...(powershell && (p === 'curl' || p === 'wget') ? ['ps'] : [])];
  return parts.some((part) => readings.some((r) => webWrite(r, part, { unsure, fed }))) ? 'pr' : null;
}

/**
 * Whether a web request, read the way `prog` reads `words`, writes to a pull request path or an unreadable address. A
 * shortened option name is read both ways, with the next word as its value and without (older curl releases and wget take
 * it, curl 8 refuses it): a write in either reading counts. A command with more such names than can be tried counts too.
 */
export function webWrite(prog, words, flags = {}) {
  const tryFrom = (choices) => {
    const r = readOnce(prog, words, flags, choices);
    if (r.write) return true;
    if (r.open <= choices.length) return false;
    if (choices.length >= 10) return true;
    return tryFrom([...choices, false]) || tryFrom([...choices, true]);
  };
  return tryFrom([]);
}
function readOnce(prog, words, { unsure = false, fed = false }, choices) {
  const { short, long } = WEB_OPTIONS[prog]; const ps = prog === 'ps';
  let method = null; let body = false; let hidden = false; const addresses = []; const positional = []; let open = 0;
  // An option with a value: `value` given (--name=value, -Name:value, -XPUT) or the next word. curl and wget give the next
  // word to an option given in full whatever it is; HTTPie, PowerShell and az refuse a command where it looks like an
  // option, so there it is not taken. A shortened name takes it in one reading and not in the other (choices).
  const take = (kind, exact, value, k) => {
    if (kind === 'F') { body = true; return false; }
    if (kind === 'N') return false;
    const next = words[k + 1];
    const own = value !== undefined;
    const given = own || (next !== undefined && (exact || ps ? (prog === 'curl' || prog === 'wget') || !OPTION_LIKE.test(next) : (choices[open++] ?? false)));
    if (!given) {
      if (kind === 'B' || kind === 'L' || kind === 'E') { body ||= kind !== 'L'; hidden ||= kind === 'L'; }
      if (kind === 'U' && next === undefined) addresses.push('');
      return false;
    }
    const v = own ? value : next;
    if (kind === 'M') method = v;
    else if (kind === 'B') body = true;
    else if (kind === 'U') addresses.push(v);
    else if (kind === 'L') hidden = true;
    else if (kind === 'E') { const m = /^\s*method\s*=\s*(\S*)/i.exec(v); if (m) method = m[1]; else if (/post|body|method/i.test(v) || HIDDEN.test(v)) body = true; }
    return !own;
  };
  for (let k = 0; k < words.length; k++) {
    const x = words[k];
    if (!ps && /^--[^-]/.test(x)) { // --name or --name=value
      const eq = x.indexOf('='); let name = x.slice(2, eq < 0 ? undefined : eq).toLowerCase(); const value = eq < 0 ? undefined : x.slice(eq + 1);
      if (prog === 'curl' && name.startsWith('expand-')) name = name.slice(7); // --expand-url {{u}}: the value is a template
      const { kind, exact } = optionKind(long, name); if (kind && take(kind, exact, value, k)) k++;
      continue;
    }
    if (ps && /^-[A-Za-z]/.test(x)) { // PowerShell: -Name value or -Name:value, case-insensitive, shortened while unambiguous
      const colon = x.indexOf(':'); const name = x.slice(1, colon < 0 ? undefined : colon).toLowerCase(); const value = colon < 0 || colon === x.length - 1 ? undefined : x.slice(colon + 1); // -Method: Post
      const { kind, exact } = optionKind(long, name); if (kind && take(kind, exact, value, k)) k++;
      continue;
    }
    if (!ps && /^-[A-Za-z0-9]/.test(x)) { // short options, combined as these programs allow: -sX PUT, -sXPUT, -sd @b
      if (prog === 'az') { const kind = short[x.slice(1)]; if (kind && take(kind, true, undefined, k)) k++; continue; }
      for (let c = 1; c < x.length; c++) {
        const kind = short[x[c]]; if (!kind) continue;
        if (kind === 'F') { body = true; continue; }
        if (take(kind, true, c < x.length - 1 ? x.slice(c + 1) : undefined, k)) k++;
        break;
      }
      continue;
    }
    if (ps && /^@[\w:]+$/.test(x)) method = x; // splatting: any parameter may come from it
    positional.push(x);
  }
  if (prog === 'httpie') { // http [METHOD] URL [ITEM ...]: a first word of letters before another is the method
    let items = positional;
    if (positional.length >= 2 && (/^[a-zA-Z]+$/.test(positional[0]) || HIDDEN.test(positional[0]))) {
      method = positional[0]; addresses.push(...positional.slice(0, 2)); items = positional.slice(2);
    } else { addresses.push(...positional.slice(0, 1)); items = positional.slice(1); }
    for (const it of items) { const m = HTTPIE_ITEM.exec(it); if (m ? !/^(?::|:@|==)$/.test(m[1]) : HIDDEN.test(it)) body = true; }
  } else addresses.push(...positional);
  if ((unsure || fed) && !addresses.some((a) => a !== '')) hidden = true;
  if (ps && /^default$/i.test(method ?? '')) method = null;
  if (!hidden && !addresses.some((a) => a === '' || PR_PATH.test(a) || HIDDEN.test(a)) && !words.some((x) => PR_PATH.test(x))) return { write: false, open };
  return { write: (method ? !/^(?:get|head)$/i.test(method) : body) || HIDDEN.test(method ?? ''), open };
}
