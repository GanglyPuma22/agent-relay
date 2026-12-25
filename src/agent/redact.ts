/**
 * Runs on every text field before it leaves the node, again on the server
 * before a batch is stored, and on text the server sends to a model provider.
 * Two passes:
 *  1. `omitSensitiveToolResults` drops a tool_result's text entirely when
 *     its paired tool_call touched a `never_ship_paths` location.
 *  2. `redactText` replaces recognizable secrets with `[REDACTED:<kind>]`,
 *     plus a Shannon-entropy check for opaque key=value values.
 *
 * Text arrives plain or as JSON (tool inputs, raw transcripts), sometimes
 * JSON inside JSON, so quotes may carry backslashes and a line break may be a
 * literal `\n`. Redacting twice must give the same text as redacting once.
 *
 * Kept deliberately dependency-free (no extra npm package) since the
 * patterns are simple regexes and the entropy check is a few lines of math.
 */

export const OMITTED_MARKER = "[OMITTED: sensitive path]";

/**
 * Default paths whose tool results are never shipped, regardless of YAML config:
 * files that exist to hold credentials. Settings files that may also hold one
 * (openclaw.json, .claude.json) are left to the patterns below, so they stay searchable.
 */
export const DEFAULT_NEVER_SHIP_PATHS = [
  "~/.keys",
  ".env",
  "auth.json",
  "auth-profiles.json",
  "~/.ssh",
  "node.json",
  "id_rsa",
  "id_ecdsa",
  "id_ed25519",
  "~/.gnupg",
  "~/.aws",
  ".credentials.json", // Claude Code's login
  "credentials.json",
  "oauth_creds.json",
  "application_default_credentials.json",
  "~/.openclaw/credentials",
  "~/.git-credentials",
  "~/.config/gh/hosts.yml",
  "GitHub CLI/hosts.yml",
  "~/.docker/config.json",
  "~/.kube/config",
  "rclone.conf",
  ".netrc",
  "_netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  "claude-token.json",
];

/** Called once per secret replaced, with its kind only: the stored-secrets scan counts with it. */
export type OnSecret = (kind: string) => void;

interface PatternRule {
  kind: string;
  regex: RegExp;
  /** The replacement for a match, or the match itself to leave it alone. Default: the whole match. */
  replace?: (match: string, ...groups: string[]) => string;
}

const marker = (kind: string) => `[REDACTED:${kind}]`;

/**
 * Where a token may start: not inside a word ("task-…" isn't an "sk-" key), but right after a
 * literal `\n` or `\u0022` in JSON, a `%3D` in a URL, or a terminal color code.
 */
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=\\u[0-9a-fA-F]{4})|(?<=%[0-9a-fA-F]{2})|(?<=\[[0-9;]{0,12}[mK]))`;
const token = (source: string, flags = "g") => new RegExp(START + source, flags);

/**
 * Ordered so more specific prefixes are classified before the generic
 * catch-alls that would otherwise also match them (e.g. `sk-ant-...` must
 * be tagged "anthropic_key", not fall through to the generic "sk-" rule).
 */
const PATTERN_RULES: PatternRule[] = [
  { kind: "anthropic_key", regex: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "openrouter_key", regex: /sk-or-[A-Za-z0-9_-]{20,}/g },
  { kind: "openai_key", regex: token("sk-[A-Za-z0-9_-]{20,}") },
  { kind: "github_token", regex: /gh[po]_[A-Za-z0-9]{20,}|gh[usr]_[A-Za-z0-9_.-]{20,}/g },
  { kind: "github_token", regex: /github_pat_[A-Za-z0-9_]{20,}/g },
  { kind: "aws_key", regex: /AKIA[0-9A-Z]{16}/g },
  { kind: "aws_key", regex: token("ASIA[0-9A-Z]{16}(?![A-Za-z0-9])") },
  { kind: "google_key", regex: /AIza[0-9A-Za-z_-]{35}/g },
  // A node's own key (server/auth.ts): 32 random bytes as base64url, so both letter cases.
  { kind: "hub_token", regex: token(String.raw`hub_(?=[a-z0-9_-]{0,100}[A-Z])(?=[A-Z0-9_-]{0,100}[a-z])[A-Za-z0-9_-]{32,}`) },
  { kind: "slack_token", regex: token(String.raw`(?:xox[a-z](?:\.xox[a-z])?-|xapp-)[A-Za-z0-9-]{10,}`) },
  { kind: "slack_webhook", regex: /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{20,}/g },
  { kind: "discord_webhook", regex: /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{20,}/g },
  // Not pk_…: Stripe's publishable keys are meant to be public.
  { kind: "stripe_key", regex: token("(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{20,})") },
  { kind: "npm_token", regex: token("npm_[A-Za-z0-9]{36,}") },
  { kind: "tailscale_key", regex: token("tskey-[a-z]+-[A-Za-z0-9-]{10,}") },
  {
    // Other services whose keys carry a prefix of their own.
    kind: "service_token",
    regex: token(
      `(?:${[
        "glpat-[A-Za-z0-9_.-]{20,}", // GitLab
        "pypi-[A-Za-z0-9_-]{50,}",
        "hf_[A-Za-z0-9]{30,}", // Hugging Face
        "xai-[A-Za-z0-9]{40,}",
        "gsk_[A-Za-z0-9]{40,}", // Groq
        String.raw`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{30,}`, // SendGrid
        String.raw`ya29\.[A-Za-z0-9_.-]{20,}`, // Google OAuth access
        "1//0[A-Za-z0-9_-]{30,}", // Google OAuth refresh
        "GOCSPX-[A-Za-z0-9_-]{20,}", // Google OAuth client
        "re_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}", // Resend
        "lin_(?:api|oauth)_[A-Za-z0-9]{30,}", // Linear
        "ntn_[A-Za-z0-9]{40,}", // Notion
        "cf(?:k|ut|at)_[A-Za-z0-9]{40,}", // Cloudflare
        "dop_v1_[a-f0-9]{64}", // DigitalOcean
        "sbp_[a-f0-9]{40}|sb_secret_[A-Za-z0-9_-]{20,}", // Supabase
        "AGE-SECRET-KEY-1[0-9A-Z]{50,}",
      ].join("|")})`,
    ),
  },
  { kind: "jwt", regex: /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){0,2}/g },
  { kind: "pem", regex: /-----BEGIN [A-Z0-9 ]+-----[\s\S]{0,20000}?-----END [A-Z0-9 ]+-----/g },
  // No word boundary in front: Telegram's own URLs read /bot<token>/getMe.
  { kind: "telegram_token", regex: /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g },
  {
    kind: "bearer_token",
    regex: new RegExp(
      String.raw`((?:[Aa]uthorization|AUTHORIZATION)\\*["']?\s*[:=]\s*\\*["']?)?((?:Bearer|${START}(?:bearer|BEARER))\s+)([A-Za-z0-9_\-.=+/~]{10,})`,
      "g",
    ),
    // "bearer authentication", "Bearer credentials.": a word, not a token, unless it is in the header itself.
    replace: (match, header, scheme, value) =>
      !header && /^[a-z]{1,23}\.?$/.test(value!) ? match : (header ?? "") + scheme + marker("bearer_token"),
  },
  {
    kind: "auth_header",
    regex: /(authorization\\*["']?\s*[:=]\s*\\*["']?(?:basic|token|apikey)\s+)([A-Za-z0-9_\-.=+/~]{6,})/gi,
    replace: (_match, before) => before + marker("auth_header"),
  },
  {
    // scheme://user:password@host. A port is not a password: "localhost:3000/@scope" doesn't match.
    kind: "url_password",
    regex:
      /([A-Za-z][A-Za-z0-9+.-]{1,20}:\\?\/\\?\/[^\s:/?#@"'`<>\\]{0,200}:)(?!\d{1,5}[/?#])([^\s/"'`<>\\]{1,300})@(?=[A-Za-z0-9[$_%{.-])/g,
    replace: (match, before, value) =>
      isReference(value!) || isPlaceholder(value!) || /^(?:pass|passwd|password|pwd|secret|token)$/i.test(value!)
        ? match
        : `${before}${marker("url_password")}@`,
  },
  {
    // --token abc123, and the same as two items of a JSON argument list. (--token=abc123 is an assignment.)
    kind: "credential",
    regex:
      /((?<!-)--(?:[a-z0-9]{1,20}-){0,5}(?:password|passwd|passphrase|token|secret|api-?key|access-?key|secret-?key)(?:[ \t]+|\\*["'],\s*))(\\*["'])?([^\s"'\\]+)/gi,
    replace: (match, flag, quote, value) => {
      const plain = value!.replace(/[.,;:)\]}]+$/, "");
      const opaque = quote !== undefined || /[0-9]/.test(plain) || plain.length >= 16;
      if (!opaque || !/[A-Za-z0-9]/.test(plain) || /^[-=<[({|&>;]/.test(value!) || isMarked(value!)) return match;
      if (isReference(value!) || isPlaceholder(plain) || looksLikePath(plain) || ENV_NAME.test(plain)) return match;
      return `${flag}${quote ?? ""}${marker("credential")}`;
    },
  },
  {
    kind: "credential",
    regex: /(\bcurl\b[^\n|;&]{0,400}?\s(?:-u|--user|--proxy-user)[ =]?\\*["']?[^\s:"'\\]{1,100}:)([^\s"'\\]+)/g,
    replace: (match, before, value) => (isReference(value!) || isMarked(value!) ? match : before + marker("credential")),
  },
  {
    kind: "credential",
    regex:
      /(\bsshpass\s+-p\s*|\bdocker\s+login\b[^\n|;&]{0,200}?\s-p[ =]?|\bConvertTo-SecureString\s+(?:-String\s+)?|\bmachine\s+\S{1,200}\s+login\s+\S{1,200}\s+password\s+)(\\*["']?)([^\s"'\\]+)/g,
    replace: (match, before, quote, value) =>
      isReference(value!) || isMarked(value!) ? match : `${before}${quote}${marker("credential")}`,
  },
  {
    // <password>…</password>
    kind: "credential",
    regex: /(<(?:[\w:.-]{0,40}[:._-])?(?:password|passwd|secret|token|api-?key)>)([^<\s]{1,300})(?=<\/)/gi,
    replace: (match, tag, value) =>
      isReference(value!) || isPlaceholder(value!) || LITERAL.test(value!) || isMarked(value!) ? match : tag + marker("credential"),
  },
];

// ---- Values that are not secrets ----

/** Already hidden: a marker, then only what closes the value. "[REDACTED:aws_key]-rest" still has a rest to hide. */
const isMarked = (value: string) => /^\[REDACTED:[a-z_]+\][,;:.)}\]>]*(?:$|[\s"'`\\])/.test(value);

/**
 * A reference to a secret kept elsewhere ($DB_PASSWORD, ${{ secrets.X }}, process.env.X), not the secret.
 * The whole value has to be one: `$ABC-Tr0ub4dor` or `getenv("X","fallback")` may hold a secret of its own.
 */
const REFERENCE = new RegExp(
  `^(?:${[
    String.raw`\$?\{\{(?:\s*[A-Za-z_][A-Za-z_. ]*\}\})?(?=$|\W)`, // {{ x }}, ${{ secrets.X }}, or their first word
    String.raw`\$\{[A-Za-z_][^{}\s:|]{0,100}\}`,
    String.raw`\$env:[A-Za-z_]\w*`,
    String.raw`\$[A-Z_][A-Z0-9_]*`,
    String.raw`%[A-Z_][A-Z0-9_]*%`,
    String.raw`\{(?!(?:[^}]*\d){3})[A-Za-z_][\w.]*\}`,
    String.raw`(?:process\.env|import\.meta\.env|Bun\.env|Deno\.env|os\.environ|os\.getenv|std::env|env::var|System\.getenv)(?:(?:\.|::)[A-Za-z_]\w*)*(?:[([]\\*["'][A-Za-z_]\w*\\*["'][)\]]?)?`,
  ].join("|")})[!?,;:.)}\\]"'\`\\\\|]*$`,
);
const isReference = (value: string) => REFERENCE.test(value);
/** $HOME/keys/token.txt */
const isReferencePath = (value: string) => {
  const path = /^\$(?:\{\w+\}|\w+)(\/.*)$/.exec(value);
  return path !== null && looksLikePath(path[1]!);
};

const isPlaceholder = (value: string) =>
  /^(?:<[A-Za-z][\w .-]{0,40}>|\*+|[xX]{3,}|\.{2,}|…)$/.test(value) ||
  /^your[-_ ](?:[a-z]+[-_ ])*(?:password|token|key|secret)(?:[-_ ]here)?$/i.test(value);

/** A type or an empty value in code or a schema: `token: string`, `password = None`. */
const LITERAL =
  /^(?:null|undefined|none|nil|true|false|string|number|boolean|bool|any|unknown|never|void|object|str|int|bytes|uint8array|buffer|optional|required)$/i;

/** The name of an environment variable, as in `token_secret: HUB_TELEGRAM_BOT_TOKEN`. */
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:TOKEN|KEY|SECRET|PASSWORD|PASS|PWD)$/;

/** A file path or a plain web address. Base64 can hold slashes too, so no part may look random. */
function looksLikePath(value: string): boolean {
  if (/^https?:\/\/[^\s@]*$/.test(value)) return !/[?&#]/.test(value);
  if (!/^(?:~|\.{1,2}|[A-Za-z]:)?(?:[\\/]+[\w.@ -]+)+[\\/]*$/.test(value)) return false;
  return !value.split(/[\\/]+/).some((p) => p.length >= 10 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p));
}

/** Code that produces the value: `await getToken()`, `config.token`, `newPassword`. */
function isCode(rest: string, head: string, passwordLike: boolean): boolean {
  if (/^!*(?:await|new|typeof|function|async|class|import|require|lambda|return|not)(?:[\s(]|$)/.test(rest)) return true;
  if (/^!*[A-Za-z_$][\w$]{0,40}(?:(?:\?\.|\.|::|->)[A-Za-z_$][\w$]{0,40})*(?:\?\.)?[([]/.test(rest)) return true;
  if (/^[A-Za-z_$][\w$]{0,40}(?:(?:\?\.|\.|::|->)[A-Za-z_$][\w$]{0,40})+!?$/.test(head)) {
    return (head.match(/\d/g)?.length ?? 0) <= 2;
  }
  if (/^(?:password|passwd|pwd|passphrase|secret|token|key|value|input)$/.test(head)) return true;
  const compound = /^[a-z]+(?:[A-Z][a-z]+)+$/.test(head) || /^[a-z]+(?:_[a-z]+)+$/.test(head);
  return compound && (!passwordLike || /pass|pwd|secret|token|cred|hash|input|value/i.test(head));
}

// ---- name = value, "name": "value" ----

/**
 * A name that ends in a word for a secret (password, DB_PASSWORD, "clientSecret", aws_session_token),
 * then = or :. "max_tokens", "tokenizer" and "password_hint" don't end in one.
 */
const ASSIGNMENT =
  /(pass(?:word|wd|phrase|code)?|pwd|secret|token|(?:api|access|secret|private|auth|signing|encryption|master|service[_-]?role|webhook)[_-]?key|key)(\\*["'`]\]?)?(\s*(?:=>|:=|={1,3}|:(?!:))\s*)/gi;
/** The names this rule has always hidden, whatever the value: they win over the "is it code?" checks. */
const ALWAYS = /^(?:password|secret|token|api[_-]?key)$/i;
/** Keys of a store or a cache, not of a lock: S3_KEY=backups/x.gz */
const PLAIN_KEY = /(?:^|_)(?:S3|CACHE|OBJECT|PRIMARY|FOREIGN|SORT|PARTITION|ROW|GROUP|PUBLIC|REGISTRY)_$/;
/** Interface text: "forgot_password": "Forgot your password?" */
const UI_TEXT = /(?:forgot|reset|wrong|confirm|invalid|enter|change|missing|show|validate)[A-Za-z]*[_-]?$/i;
/** `password: string = "…"`: the type in front of the value. */
const TYPE_THEN_VALUE = /^&?(?:string|str|bytes|SecretStr|Optional\[str\])(?:\s*\|\s*(?:null|undefined|None))?\s*=\s*(?=[brf]?\\*["'`])/i;
/** Longer unquoted runs (minified code) are cut at the first separator, except after the names in ALWAYS. */
const MAX_UNQUOTED = 200;
/** A quoted value with spaces in it is taken whole up to this length. */
const MAX_QUOTED = 200;
/** `token=secret:[REDACTED:credential]`: an earlier pass hid the value of the second name. */
const HIDDEN_INSIDE = /^[^\w\s]{0,3}[\w.-]{1,50}(?:=>|[:=])\\*["'`]?\[REDACTED:[a-z_]+\][^\p{L}\p{N}]*$/u;
/** What follows the quote that ends a text, as opposed to the one that starts a value. */
const AFTER_TEXT = /^(?:[),;]|:(?:true|false|null|[\d[{-])|\+[A-Za-z_$]|[^\s\p{L}\p{N}"'`\\$+]{1,3}(?:[\s"'`\\]|$))/u;

/** End of a quoted value: the index of the closing quote's backslashes, or -1. `slashes`: how many the opening quote had. */
function closingQuote(text: string, from: number, quote: string, slashes: number): number {
  let checked = from;
  for (let i = text.indexOf(quote, from); i !== -1; i = text.indexOf(quote, i + 1)) {
    if (quote !== "`" && slashes === 0 && text.slice(checked, i).includes("\n")) return -1;
    checked = i;
    let n = 0;
    while (i - n - 1 >= from && text[i - n - 1] === "\\") n++;
    // Undo the JSON layers the opening quote sits in: an odd count left over means an escaped quote.
    let layers = Math.round(Math.log2(slashes + 1));
    let left = n;
    while (layers > 0 && left % 2 === 1) {
      left = (left - 1) / 2;
      layers--;
    }
    if (left % 2 === 0) return i - Math.min(n, slashes);
  }
  return -1;
}

function redactAssignments(text: string, onSecret?: OnSecret): string {
  let out = "";
  let done = 0;
  let read = 0;
  const quotes = new OpenQuotes();
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(text); m; m = ASSIGNMENT.exec(text)) {
    const [whole, word, nameQuote, sep] = m as unknown as [string, string, string | undefined, string];
    const at = m.index + whole.length;
    let prefix = /[A-Za-z0-9_$-]*$/.exec(text.slice(Math.max(0, m.index - 48), m.index))![0];
    // `\nTOKEN=` in JSON: the n belongs to the line break, not to the name.
    if (/^[nrt]/.test(prefix) && text[m.index - prefix.length - 1] === "\\") prefix = prefix.slice(1);
    const start = Math.max(read, m.index - prefix.length);
    quotes.read(text.slice(read, start));
    read = start;
    const hit = secretValue(text, at, { word, prefix, quoted: nameQuote !== undefined, sep, start }, quotes);
    if (!hit) {
      ASSIGNMENT.lastIndex = at; // the value may hold an assignment of its own
      continue;
    }
    out += text.slice(done, hit.start) + marker("credential");
    quotes.read(text.slice(read, hit.start) + marker("credential"));
    done = read = hit.end;
    ASSIGNMENT.lastIndex = hit.end;
    onSecret?.("credential");
  }
  return done === 0 ? text : out + text.slice(done);
}

/**
 * Which quotes are open on the current line, read once from left to right. A quote that is already open is closed,
 * with everything opened inside it, so the " in '"' doesn't count. It reads the text as it goes out, hidden values
 * already replaced, so a second pass comes to the same answer.
 */
class OpenQuotes {
  private open: string[] = [];
  private before = "";

  read(text: string): void {
    // A run of backslashes, and the quote or line break it escapes.
    for (const m of text.matchAll(/\\+["'`n]?|["'`\n]/g)) {
      const mark = m[0];
      const last = mark.at(-1)!;
      if (last === "\n") this.open = [];
      // An escaped line break ends what was opened inside the string it is in, not that string.
      else if (last === "n") this.open = this.open.filter((q) => q.length < mark.length);
      else if (last !== "\\") {
        if (mark === "'" && /[A-Za-z]/.test(text[m.index - 1] ?? this.before) && /[A-Za-z]/.test(text[m.index + 1] ?? "")) continue; // don't
        const at = this.open.indexOf(mark);
        if (at === -1) this.open.push(mark);
        else this.open.length = at;
      }
    }
    if (text !== "") this.before = text.at(-1)!;
  }

  has(mark: string): boolean {
    return this.open.includes(mark);
  }

  /** Where a text that was already open ends between `from` and `to`: a value (quoted with `mark`) can't run past it. */
  endOfText(text: string, from: number, to: number, mark: string): number {
    for (const outer of this.open) {
      if (outer === mark) break; // opened inside the same kind of quote: not nested in what follows
      for (let i = text.indexOf(outer, from); i !== -1 && i < to; i = text.indexOf(outer, i + 1)) {
        if (text[i - 1] !== "\\" && /^(?:[\s,:;)}\]]|$)/.test(text.slice(i + outer.length, i + outer.length + 1))) to = i;
      }
    }
    return to;
  }
}

function secretValue(
  text: string,
  at: number,
  name: { word: string; prefix: string; quoted: boolean; sep: string; start: number },
  quotes: OpenQuotes,
): { start: number; end: number } | undefined {
  const { word, prefix } = name;
  const always = ALWAYS.test(word) && !name.quoted && !/[A-Za-z0-9_]$/.test(prefix);
  const env = /^[A-Z0-9_]+$/.test(prefix + word);
  const passwordLike = /^pass|^pwd/i.test(word);
  const joined = /[a-z0-9]$/.test(prefix) && /^[A-Z]/.test(word);
  if (name.sep.includes(":")) at += TYPE_THEN_VALUE.exec(text.slice(at, at + 80))?.[0].length ?? 0;
  const quoted = /^[brf]?\\*["'`]/i.test(text.slice(at, at + 12));
  if (!always) {
    if (name.sep.includes("\n")) return undefined;
    const separate = /[_-]$/.test(prefix) || joined;
    // $PWD is a folder, but ";Pwd=" is part of a connection string.
    if (/^pwd$/i.test(word) && !separate && text[name.start - 1] !== ";") return undefined;
    // "bypass:" and "PASS: 12 tests" aren't passwords; SMTP_PASS=, SSHPASS= and pass: "…" are.
    if (/^pass$/i.test(word) && !separate && !(env && prefix) && !(prefix === "" && quoted)) return undefined;
    if (/^key$/i.test(word) && (!(env && /[A-Z0-9]_$/.test(prefix)) || PLAIN_KEY.test(prefix))) return undefined;
  }
  const minimum = /^(?:pass|secret)$/i.test(word) ? 4 : passwordLike ? 1 : /^key$/i.test(word) ? 16 : 8;

  let open = /^(?:[bBrRfFuU]{1,2}|[@$]{1,2})?(\\*)(["'`])/.exec(text.slice(at, at + 24));
  if (open) {
    const after = text.slice(at + open[0].length, at + open[0].length + 100);
    if (/^(?:\s|\\+[nrt])/.test(after)) return undefined;
    // The quote closes the text the name is in: grep 'token=' src, getpass("Password:"), "token="+value, "token="$VALUE
    const closes = !name.quoted && !name.sep.includes("\n") && /^\\*["'`]/.test(open[0]) && quotes.has(open[1]! + open[2]!);
    if (closes && (AFTER_TEXT.test(after) || isReference(/^[^\s"'`]*/.exec(after)![0]))) return undefined;
  }
  if (open && name.sep.includes("\n")) {
    // On the next line, a code block, a docstring or a sentence is no value. A short quoted phrase alone on its line is.
    const line = text.slice(at, at + 200).split("\n", 1)[0]!.trim();
    const last = line.indexOf(open[2]!, open[0].length);
    const phrase = last !== -1 && last <= 64 && /^[^\p{L}\p{N}]*(?:$|#)/u.test(line.slice(last + 1));
    if (text.startsWith(open[2]!.repeat(3), at) || (/\s/.test(line) && !phrase)) open = null;
  }
  if (open) {
    const start = at + open[0].length;
    let close = closingQuote(text, start, open[2]!, open[1]!.length);
    const lineEnd = () => {
      const newline = text.indexOf("\n", start);
      return newline === -1 ? text.length : newline;
    };
    const mark = open[1]! + open[2]!;
    if (close === start && text.startsWith(mark + mark, start)) {
      // """triple quoted"""
      const after = start + 2 * mark.length;
      const closed = text.indexOf(mark + mark + mark, after);
      const until = quotes.endOfText(text, after, closed !== -1 ? closed : lineEnd(), mark);
      return after < until && !isMarked(text.slice(after, until)) ? { start: after, end: until } : undefined;
    }
    if (close === start && text.startsWith(mark, close) && /[^\s,;:.)}\]"'`\\]/.test(text[start + mark.length] ?? " ")) {
      // ""doubled"" quotes, as in a CSV cell
      const from = start + mark.length;
      const stop = quotes.endOfText(text, from, runEnd(text, from), mark);
      const next = text.slice(from, from + MAX_QUOTED).split("\n", 1)[0]!.indexOf(mark);
      const until = next === -1 ? stop : quotes.endOfText(text, from, from + next, mark);
      return until - from < minimum || isMarked(text.slice(from, until)) || isReference(text.slice(from, until)) ? undefined : { start: from, end: until };
    }
    let end = close !== -1 ? close : lineEnd();
    const cut = quotes.endOfText(text, start, end, mark);
    if (cut < end) {
      // The quote never closes: {"text":"password='abc","next":…}
      end = cut;
      close = -1;
      if (!/[\p{L}\p{N}]/u.test(text.slice(start, end))) return undefined;
    }
    // Too long for a phrase: the other quote is probably another text's. Hide the first word only.
    const phrase = end - start <= MAX_QUOTED || !/\s/.test(text.slice(start, end));
    if (!phrase) end = runEnd(text, start);
    const value = text.slice(start, end);
    // Only punctuation: the "opening" quote closes the string around it, as in {"text":"password:","next":…}
    if (/^[\s,:{}[\]\\]*$/.test(value) || isMarked(value) || isPlaceholder(value) || LITERAL.test(value)) return undefined;
    if (isReference(value) || /^\$\{\{[^{}]*\}\}$|^\$\{(?![^{}]*:-[^}])[^{}]*\}$|^\$\([^()]*\)$/.test(value)) return undefined;
    if (open[2] === "`" && !/[A-Za-z0-9]/.test(value.replace(/\$\{[^{}]*\}/g, ""))) return undefined; // `${a}.${b}`
    if (!always) {
      if (HIDDEN_INSIDE.test(value)) return undefined;
      if (value.length < minimum || looksLikePath(value) || ENV_NAME.test(value)) return undefined;
      if (/^<\|.*\|>$/.test(value) || (/\s/.test(value) && UI_TEXT.test(prefix))) return undefined;
      if (/^pass$/i.test(word) && /\s/.test(value)) return undefined;
      if (/^[\^~]?\d+\.\d+\.\d+$/.test(value)) return undefined; // "some-password": "1.2.1" in package.json
      // A model's output token, or a sentence about tokens.
      if (!passwordLike && !/^secret$/i.test(word) && (/\s/.test(value) || /^[A-Za-z]{1,19}$/.test(value))) return undefined;
      if (/^key$/i.test(word) && !(/[0-9]/.test(value) && /[A-Za-z]/.test(value))) return undefined;
    }
    // Shell joins pieces: "abc"def and "abc"'def' are one value.
    const past = close === -1 ? end : close + open[1]!.length + 1;
    if (always && phrase && close !== -1 && text.startsWith(mark, close) && (open[1] === "" ? /[A-Za-z0-9"'$+]/ : /[A-Za-z0-9]/).test(text[past] ?? "")) {
      const joined = open[1] === "" ? runEnd(text, past) : past + /^(?:[^\s"'`\\]|\\(?![nrt"'`\\]))*/.exec(text.slice(past, past + 200))![0].length;
      const stop = quotes.endOfText(text, past, joined, mark);
      if (stop > past) return { start, end: stop };
    }
    return { start, end };
  }

  let rest = /^\S+/.exec(text.slice(at, at + 4096))?.[0];
  // Not a value but the start of a structure: `token: {`, `password =>`.
  if (!rest || !(/[\p{L}\p{N}*]/u.test(rest) || (always && /[^[\](){}<>,;:.=|&"'`\\/-]/.test(rest)))) return undefined;
  const head = /^(?:[^,;)}\]&|"'`<>\\]|\\(?![nrt"'`\\]))*/.exec(rest)![0];
  if (isMarked(rest) || isReference(rest.split(/\\+[nrt]/, 1)[0]!) || isPlaceholder(rest.replace(/[,;)}\]"'`\\]+$/, ""))) return undefined;
  if (LITERAL.test(head.replace(/[?.:!]+$/, "")) && !/[A-Za-z0-9]/.test(rest.slice(head.length))) return undefined;
  if (name.quoted && /^(?:null|true|false|\d{1,3})(?=[,}\]])/.test(rest)) return undefined; // {"password":null,"user":"a"}
  if (!always) {
    if (/^\[REDACTED:[a-z_]+\][|&,;<>]/.test(rest)) return undefined; // cut at a separator by an earlier pass
    if (HIDDEN_INSIDE.test(rest)) return undefined;
    // $(…): the output of a command. (After the names in ALWAYS it stays hidden, and so its approval refused, as before.)
    if (rest.startsWith("$(") || isReferencePath(head) || isReference(head)) return undefined;
    if (head.length < minimum || looksLikePath(head) || ENV_NAME.test(head)) return undefined;
    const spaced = /\s/.test(name.sep) || !name.sep.includes("=");
    if (env) {
      if (spaced && /^[A-Za-z_$][\w$.]*\(/.test(rest)) return undefined;
      if (/^(?:[({[<]|\/[\^([\\])/.test(rest) && spaced) return undefined; // an expression, a regex
    } else {
      if (/^[({[<&*!|>]/.test(rest) || isCode(rest, head, passwordLike)) return undefined;
      if (!passwordLike && /^[A-Za-z]{1,19}$/.test(head)) return undefined;
      if (/^\d{1,3}$/.test(head)) return undefined;
    }
    if (!passwordLike && /^[\d.]+$/.test(head)) return undefined;
    if (/^key$/i.test(word) && !(/[0-9]/.test(head) && /[A-Za-z]/.test(head))) return undefined;
  }
  if (always) {
    const end = quotes.endOfText(text, at, runEnd(text, at), "");
    // Leave the quote and brackets that close the JSON string or the code around it.
    const closers = /\\*["'`][)}\],;]*$/.exec(text.slice(Math.max(at + 1, end - 12), end));
    return { start: at, end: end - (closers?.[0].length ?? 0) };
  }
  // Inside a JSON string the value ends with the string or at an escaped line break, not at the next space;
  // an unquoted JSON value ends at the next comma or bracket.
  rest = rest.split(name.quoted ? /[,}\]]|\\*["'`]/ : /\\+[nrt"'`]|["'`](?=$|[,:;}\])])/, 1)[0]!;
  if (rest.length <= MAX_UNQUOTED) return { start: at, end: at + rest.length };
  VALUE_RUN.lastIndex = at;
  VALUE_RUN.test(text);
  return { start: at, end: VALUE_RUN.lastIndex };
}

/** From `at` to the next space. */
function runEnd(text: string, at: number): number {
  const space = /\s/g;
  space.lastIndex = at;
  return space.exec(text)?.index ?? text.length;
}
const VALUE_RUN = /[^\s,;)}\]&|"'`<>\\]*/y;

// ---- Private keys cut off by the size limits ----

const LINE_BREAK = String.raw`(?:\r?\n|\\+r\\+n|\\+n)`;
/** What a file viewer or a diff puts in front of a line. */
const LINE_PREFIX = String.raw`[ \t+>|-]{0,50}(?:\d{1,7}[→:|\t][ \t+>|-]{0,50})?`;
/** Blank and "Proc-Type: 4,ENCRYPTED" lines between the BEGIN line and the key. */
const PEM_HEADERS = `(?:${LINE_BREAK}${LINE_PREFIX}(?:[A-Z][A-Za-z-]{2,20}: [\\w,/ .+=-]{0,80})?){0,4}`;
const CUT_PEM_START = new RegExp(
  `-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----${PEM_HEADERS}(?:${LINE_BREAK}${LINE_PREFIX}[A-Za-z0-9+/=]{16,})+(?:${LINE_BREAK}${LINE_PREFIX}[A-Za-z0-9+/=]{1,15}(?![A-Za-z0-9+/=]))?`,
  "g",
);
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const LINE_START = new RegExp(`${LINE_BREAK}${LINE_PREFIX}$`);

/** A key whose END (or BEGIN) line was trimmed away: whole ones are already hidden by the "pem" rule. */
function redactCutPem(text: string, onSecret?: OnSecret): string {
  if (!text.includes("PRIVATE KEY")) return text;
  const source = text.replace(CUT_PEM_START, () => {
    onSecret?.("pem");
    return marker("pem");
  });
  let out = "";
  let done = 0;
  for (const end of source.matchAll(PEM_END)) {
    // Walk back over the lines of base64 in front of the END line.
    let start = end.index;
    while (start > done) {
      const br = LINE_START.exec(source.slice(Math.max(done, start - 120), start));
      if (!br) break;
      const stop = start - br[0].length;
      // The n of a literal \n in front of the line isn't part of it.
      const line = /(?:(?<=\\[nr])|(?<![A-Za-z0-9+/=\\]))[A-Za-z0-9+/=]+$/.exec(source.slice(Math.max(done, stop - 200), stop));
      if (!line) break;
      start = stop - line[0].length;
    }
    if (start === end.index) continue;
    out += source.slice(done, start) + marker("pem");
    done = end.index + end[0].length;
    onSecret?.("pem");
  }
  return done === 0 ? source : out + source.slice(done);
}

/** Values that look like hex commit SHAs or UUIDs are never entropy-flagged. */
const HEX_ONLY = /^[0-9a-fA-F]+$/;
const UUID_LIKE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function shannonEntropy(value: string): number {
  const freq = new Map<string, number>();
  for (const ch of value) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / value.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const ENTROPY_KV_PATTERN = /\b([A-Za-z0-9_.-]{2,40})\s*[=:]\s*["']?([A-Za-z0-9+/_.=-]{24,})["']?/g;
const ENTROPY_THRESHOLD = 4.0;
/**
 * Paths are high-entropy too: `cwd=/home/...`, the `//host/path` left of a
 * URL's "https:", `C:/Users/...` (value after "C:"), and relative file
 * paths like `src/agent/sources/codex.ts`. Base64 secrets can contain "/"
 * but don't start with one or end in a file extension.
 */
const ABSOLUTE_OR_DOTTED_PATH = /^(\/|\.{1,2}\/)/;
const RELATIVE_FILE_PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8}$/;

function redactHighEntropyValues(text: string, onSecret?: OnSecret): string {
  return text.replace(ENTROPY_KV_PATTERN, (whole, key: string, value: string) => {
    if (HEX_ONLY.test(value) || UUID_LIKE.test(value)) return whole;
    if (ABSOLUTE_OR_DOTTED_PATH.test(value) || RELATIVE_FILE_PATH.test(value)) return whole;
    if (shannonEntropy(value) <= ENTROPY_THRESHOLD) return whole;
    onSecret?.("high_entropy");
    return whole.slice(0, whole.indexOf(value)) + marker("high_entropy");
  });
}

/**
 * Compiles a YAML `redact.extra_patterns` string list into rules tagged
 * "custom", case-insensitive (as the config schema documents). Invalid
 * regex sources are skipped (not thrown) so one bad pattern in the config
 * doesn't take down ingestion. Cached: this runs for every event.
 */
const compiledExtra = new Map<string, PatternRule[]>();
function compileExtraPatterns(extraPatterns: string[]): PatternRule[] {
  if (extraPatterns.length === 0) return [];
  const cacheKey = JSON.stringify(extraPatterns);
  const cached = compiledExtra.get(cacheKey);
  if (cached) return cached;
  const rules: PatternRule[] = [];
  for (const source of extraPatterns) {
    try {
      rules.push({ kind: "custom", regex: new RegExp(source, "gi") });
    } catch {
      // skip an unparsable pattern; the agent should still ingest.
    }
  }
  compiledExtra.set(cacheKey, rules);
  return rules;
}

/** Redacts every built-in pattern, any YAML `extra_patterns`, then the entropy check. */
export function redactText(text: string, extraPatterns: string[] = [], onSecret?: OnSecret): string {
  let out = text;
  const apply = (rules: PatternRule[]) => {
    for (const { kind, regex, replace } of rules) {
      out = out.replace(regex, (match: string, ...groups: unknown[]) => {
        const next = replace ? replace(match, ...(groups as string[])) : marker(kind);
        if (next !== match) onSecret?.(kind);
        return next;
      });
    }
  };
  apply(PATTERN_RULES);
  out = redactAssignments(redactCutPem(out, onSecret), onSecret);
  apply(compileExtraPatterns(extraPatterns));
  return redactHighEntropyValues(out, onSecret);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A never-ship entry matches as whole path segments, with either slash:
 * "~/.ssh" matches ".ssh" under any home (`/home/u/.ssh/id_rsa`,
 * `C:\Users\u\.ssh`), ".env" matches `.env` and `.env.local` but not
 * `process.env` or `.environment`, "auth.json" doesn't match "oauth.json".
 * Over-matching only omits a tool result, so "~/" is not pinned to a home.
 */
const neverShipRegexes = new Map<string, RegExp>();
function neverShipRegex(entry: string): RegExp | undefined {
  let re = neverShipRegexes.get(entry);
  if (re) return re;
  const rel = entry.replace(/\\/g, "/").replace(/^~(\/|$)/, "").replace(/\/+$/, "");
  if (!rel) return undefined; // "~" alone would match everything
  const body = rel.split("/").filter(Boolean).map(escapeRegex).join("/+");
  let source = `(^|[^A-Za-z0-9_.])${body}(?![A-Za-z0-9_])`;
  // A bare ".ext" entry also matches it as a file extension ("prod.env",
  // "openai.env") when the name ends there, which "process.env.X" doesn't.
  if (/^\.[^/]+$/.test(rel)) source += `|[A-Za-z0-9_-]${body}(?=$|[\\s"'\`/,;)\\]}])`;
  re = new RegExp(source, "i");
  neverShipRegexes.set(entry, re);
  return re;
}

/** True if `haystack` (a tool_call's raw truncated input) mentions any never-ship path. */
export function touchesNeverShipPath(haystack: string, neverShipPaths: string[]): boolean {
  // Tool inputs are JSON, so a Windows path arrives as C:\\Users\\...; fold every backslash run to "/".
  const normalized = haystack.replace(/\\+/g, "/");
  return neverShipPaths.some((p) => neverShipRegex(p)?.test(normalized) ?? false);
}

/**
 * The full per-batch redaction pipeline, run on normalized events before
 * they're sent: first, any tool_result paired (by correlation_id) with a
 * tool_call that touched a never-ship path is replaced with
 * `OMITTED_MARKER` entirely; then every remaining event's text goes
 * through `redactText`. Import cycle note: NormalizedEvent is structural
 * (role/text/correlation_id), so this takes a minimal shape rather than
 * importing sources/types.ts, keeping redact.ts a leaf module.
 */
export interface RedactableEvent {
  role: string;
  text: string;
  correlation_id?: string;
  session_native_id?: string;
  /** A tool_call's whole input, when `text` holds only the start of it: a sensitive path can come later. */
  full_input?: string;
  /** The call hands a prompt to another agent: a path in it is a mention, not a file being read. */
  delegates?: boolean;
}

/** Sensitive tool calls to remember for results that come in a later batch: the newest ones. */
const MAX_REMEMBERED_CALLS = 5000;

export function scrubEvents<T extends RedactableEvent>(
  events: T[],
  options: {
    extraPatterns?: string[];
    neverShipPaths?: string[];
    /** Sensitive calls of earlier batches; this batch's are added. Without it, only pairs inside `events` match. */
    sensitiveCalls?: Set<string>;
  } = {},
): T[] {
  const neverShip = options.neverShipPaths ?? DEFAULT_NEVER_SHIP_PATHS;
  const extraPatterns = options.extraPatterns ?? [];
  const sensitive = options.sensitiveCalls ?? new Set<string>();
  const out = events.map((e) => {
    // Some harnesses number their calls, so an id means something only inside its session, and can come again.
    const id = e.correlation_id && `${e.session_native_id ?? ""} ${e.correlation_id}`;
    if (id && e.role === "tool_call") {
      sensitive.delete(id);
      if (!e.delegates && touchesNeverShipPath(e.full_input ?? e.text, neverShip)) sensitive.add(id);
    } else if (id && e.role === "tool_result" && sensitive.has(id)) {
      return { ...e, text: OMITTED_MARKER };
    }
    return { ...e, text: redactText(e.text, extraPatterns) };
  });
  for (const id of sensitive) {
    if (sensitive.size <= MAX_REMEMBERED_CALLS) break;
    sensitive.delete(id); // oldest first
  }
  return out;
}
