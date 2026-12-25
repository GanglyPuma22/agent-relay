import { describe, expect, test } from "bun:test";
import {
  DEFAULT_NEVER_SHIP_PATHS,
  OMITTED_MARKER,
  redactText,
  scrubEvents,
  shannonEntropy,
  touchesNeverShipPath,
} from "../src/agent/redact.ts";

describe("redactText: known secret patterns", () => {
  test("anthropic key", () => {
    const out = redactText("key is sk-ant-api03-abcdefghijklmnopqrstuvwx1234 end");
    expect(out).toContain("[REDACTED:anthropic_key]");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwx1234");
  });

  test("openrouter key", () => {
    const out = redactText("OPENROUTER=sk-or-v1-abcdefghijklmnopqrstuvwxyz123456");
    expect(out).toContain("[REDACTED:openrouter_key]");
  });

  test("generic openai-style key isn't mistaken for anthropic/openrouter", () => {
    const out = redactText("sk-proj-abcdefghijklmnopqrstuvwxyz1234567890");
    expect(out).toContain("[REDACTED:openai_key]");
  });

  test("github classic PAT", () => {
    const out = redactText("token: ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ");
    expect(out).toContain("[REDACTED:");
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ");
  });

  test("github fine-grained PAT", () => {
    const out = redactText(
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
    );
    expect(out).toContain("[REDACTED:github_token]");
  });

  test("AWS access key", () => {
    const out = redactText("AKIAABCDEFGHIJKLMNOP");
    expect(out).toBe("[REDACTED:aws_key]");
  });

  test("Google API key", () => {
    const out = redactText("AIzaSyD1234567890abcdefghijklmnopqrstu1");
    expect(out).toContain("[REDACTED:google_key]");
  });

  test("JWT", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const out = redactText(`Authorization payload: ${jwt}`);
    expect(out).toContain("[REDACTED:jwt]");
    expect(out).not.toContain(jwt);
  });

  test("PEM block", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBogIBAAKB\nmore\n-----END PRIVATE KEY-----";
    const out = redactText(`before ${pem} after`);
    expect(out).toContain("[REDACTED:pem]");
    expect(out).not.toContain("MIIBogIBAAKB");
  });

  test("Telegram bot token", () => {
    const out = redactText("bot token 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawX in use");
    expect(out).toContain("[REDACTED:telegram_token]");
  });

  test("Bearer token", () => {
    const out = redactText("curl -H 'Authorization: Bearer abcDEF123456.ghiJKL789'");
    expect(out).toContain("Bearer [REDACTED:bearer_token]");
  });

  test("password/secret/token/api_key = value", () => {
    expect(redactText("password=hunter2rocks123")).toContain("password=[REDACTED:credential]");
    expect(redactText("api_key: sekritvalue")).toContain("api_key: [REDACTED:credential]");
    expect(redactText("secret = topsecretvalue")).toContain("secret = [REDACTED:credential]");
  });

  test("extra_patterns from YAML", () => {
    const out = redactText("internal-id-42 is sensitive", ["internal-id-\\d+"]);
    expect(out).toContain("[REDACTED:custom]");
  });

  test("an invalid extra pattern is skipped, not thrown", () => {
    expect(() => redactText("hello", ["("])).not.toThrow();
  });

  test("extra_patterns match case-insensitively, as the schema documents", () => {
    expect(redactText("Project Bluebird ships", ["project bluebird"])).toBe("[REDACTED:custom] ships");
  });
});

describe("redactText: entropy check", () => {
  test("high-entropy key=value is redacted", () => {
    const out = redactText("sessionSeed=k3J9xQ2vL8pR7tY1wZ0mN4bC6dF5gH");
    expect(out).toContain("[REDACTED:high_entropy]");
  });

  test("near-miss: a plain hex commit SHA is NOT redacted", () => {
    const sha = "a3f1c9d8b2e7f4a6c1d9e8b7a6f5c4d3e2b1a9f8";
    const out = redactText(`commit=${sha}`);
    expect(out).toBe(`commit=${sha}`);
  });

  test("near-miss: a UUID is NOT redacted", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const out = redactText(`request_id=${uuid}`);
    expect(out).toBe(`request_id=${uuid}`);
  });

  test("near-miss: the word 'token' in prose without a separator is untouched", () => {
    const text = "the token bucket algorithm limits requests per second";
    expect(redactText(text)).toBe(text);
  });
});

describe("shannonEntropy", () => {
  test("a run of one character has zero entropy", () => {
    expect(shannonEntropy("aaaaaaaa")).toBe(0);
  });

  test("varied characters have positive entropy", () => {
    expect(shannonEntropy("k3J9xQ2vL8pR7tY1wZ0m")).toBeGreaterThan(3);
  });
});

describe("scrubEvents", () => {
  test("drops a tool_result paired with a tool_call that touched a never-ship path", () => {
    const events = [
      { role: "tool_call", text: '{"command":"cat .env"}', correlation_id: "c1" },
      { role: "tool_result", text: "SECRET_KEY=hunter2rocks123", correlation_id: "c1" },
      { role: "tool_call", text: '{"command":"ls src/"}', correlation_id: "c2" },
      { role: "tool_result", text: "src/index.ts", correlation_id: "c2" },
    ];
    const out = scrubEvents(events);
    expect(out[1]!.text).toBe(OMITTED_MARKER);
    expect(out[3]!.text).toBe("src/index.ts"); // unrelated call/result untouched
  });

  test("still redacts secrets in events that aren't omitted", () => {
    const events = [{ role: "assistant", text: "here is sk-ant-abcdefghijklmnopqrstuvwx1234" }];
    const out = scrubEvents(events);
    expect(out[0]!.text).toContain("[REDACTED:anthropic_key]");
  });
});

describe("redactText: paths are not secrets", () => {
  test("absolute, dotted and relative file paths survive the entropy check", () => {
    const samples = [
      "cwd=/home/username/code/hub/src/agent/sources",
      "path: ./node_modules/.bin/tsc-wrapper-x9Q2",
      "C:/Users/me/AppData/Local/OpenAI/Codex/bin/0123456789abcdef/codex.exe",
      "see https://atticpc.example.ts.net/v1/dist/hub-windows-x64.exe",
      "file: src/agent/sources/openclaw-adapter-Xq9.ts",
    ];
    for (const s of samples) expect(redactText(s)).toBe(s);
  });

  test("a base64-ish secret containing slashes is still redacted", () => {
    expect(redactText("seed=q8Zr/Kd93Jx+vT2m/Lp0aWcE7yN4")).toContain("[REDACTED:high_entropy]");
  });
});

describe("touchesNeverShipPath", () => {
  test("segment-aware: .env files match, process.env and .environment don't", () => {
    const hit = (s: string) => touchesNeverShipPath(JSON.stringify({ command: s }), DEFAULT_NEVER_SHIP_PATHS);
    expect(hit("cat .env")).toBe(true);
    expect(hit("cat app/.env.local")).toBe(true);
    expect(hit("cat config/prod.env")).toBe(true);
    expect(hit("node -e 'console.log(process.env.HOME)'")).toBe(false);
    expect(hit("ls .environment")).toBe(false);
    expect(hit("cat oauth.json")).toBe(false);
    expect(hit("cat ~/.codex/auth.json")).toBe(true);
  });

  test("home-relative entries match under any home, with either slash", () => {
    const winInput = JSON.stringify({ file_path: "C:\\Users\\me\\.ssh\\id_ed25519" });
    expect(touchesNeverShipPath(winInput, ["~/.ssh"])).toBe(true);
    expect(touchesNeverShipPath('{"command":"cat /root/.keys/openai.env"}', ["~/.keys"])).toBe(true);
    expect(touchesNeverShipPath('{"command":"Object.keys(x)"}', ["~/.keys"])).toBe(false);
  });

  test("matches a literal never-ship path fragment", () => {
    expect(touchesNeverShipPath('{"command":"cat .env"}', DEFAULT_NEVER_SHIP_PATHS)).toBe(true);
  });

  test("matches a tilde-expanded path", () => {
    const home = process.env.HOME ?? "";
    expect(touchesNeverShipPath(`{"file_path":"${home}/.ssh/id_rsa"}`, ["~/.ssh"])).toBe(true);
  });

  test("unrelated input does not match", () => {
    expect(touchesNeverShipPath('{"command":"ls src/"}', DEFAULT_NEVER_SHIP_PATHS)).toBe(false);
  });
});

// Every value below is made up. Prefixes are joined at run time so no file holds a string shaped like a key.
const R = "Zq8Kd93JxvT2mLp0aWcE7yN4rB6uH1sFgQ5tY";
const PW = "Tr0ub4dor-Made-Up";
const j = (...parts: string[]) => parts.join("");

describe("redactText: service keys", () => {
  const cases: [string, string, string][] = [
    ["hub_token", "Hub's own machine key", j("hub", "_", R, "AbCdEf")],
    ["slack_token", "Slack bot token", j("xo", "xb-1234567890-", R)],
    ["slack_token", "Slack app token", j("xa", "pp-1-A012345-", R)],
    ["slack_webhook", "Slack webhook", j("hooks.", "slack.com/services/T0AAAAAAA/B0AAAAAAA/", R)],
    ["discord_webhook", "Discord webhook", j("discord.", "com/api/webhooks/123456789012345678/", R)],
    ["stripe_key", "Stripe secret key", j("sk", "_live_", R)],
    ["stripe_key", "Stripe restricted key", j("rk", "_test_", R)],
    ["stripe_key", "Stripe webhook secret", j("wh", "sec_", R)],
    ["npm_token", "npm token", j("np", "m_", R)],
    ["tailscale_key", "Tailscale auth key", j("ts", "key-auth-kAbC123CNTRL-", R)],
    ["tailscale_key", "Tailscale API key", j("ts", "key-api-kAbC123CNTRL-", R)],
    ["github_token", "GitHub app token", j("gh", "s_", R)],
    ["aws_key", "AWS temporary key id", j("AS", "IA", "ABCDEFGHIJKLMNOP")],
    ["service_token", "GitLab token", j("gl", "pat-", R)],
    ["service_token", "PyPI token", j("py", "pi-", R, R)],
    ["service_token", "Notion token", j("nt", "n_", R, "AbCdEfGh")],
    ["service_token", "Hugging Face token", j("h", "f_", R)],
    ["service_token", "Resend key", j("r", "e_AbCd1234_", R)],
    ["service_token", "Google refresh token", j("1/", "/0", R)],
    ["telegram_token", "Telegram token inside its URL", j("https://api.telegram.org/bot", "123456789:", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawX", "/getMe")],
  ];
  for (const [kind, name, value] of cases) {
    test(name, () => {
      const out = redactText(`before ${value} after`);
      expect(out).toContain(`[REDACTED:${kind}]`);
      expect(out).not.toContain(R.slice(0, 12));
      expect(out).not.toContain("AAHdqTcv");
      expect(out).toMatch(/^before .* after$/);
      // The same inside a JSON string, right after a line break.
      expect(redactText(JSON.stringify({ command: `cd x\n${value}` }))).toContain(`[REDACTED:${kind}]`);
    });
  }

  test("a publishable Stripe key is public and stays", () => {
    const text = j("pk", "_live_", "abcdefghijklmnop");
    expect(redactText(text)).toBe(text);
  });
});

describe("redactText: passwords by name", () => {
  // Low entropy on purpose, so only the name can give the value away. Each line is [input, output].
  const C = "[REDACTED:credential]";
  const q = (value: unknown) => JSON.stringify(value);
  const hidden: Record<string, [string, string]> = {
    "env line": [`DB_PASSWORD=${PW}`, `DB_PASSWORD=${C}`],
    "env line, letters only": ["export POSTGRES_PASSWORD=hunter", `export POSTGRES_PASSWORD=${C}`],
    "env line, short name": [`SMTP_PASS=${PW} node x`, `SMTP_PASS=${C} node x`],
    "one-word env name": [`PGPASSWORD=${PW} psql`, `PGPASSWORD=${C} psql`],
    "quoted env line with spaces": [`DB_PASSWORD="${PW} and more" x`, `DB_PASSWORD="${C}" x`],
    yaml: [`  db_password: ${PW}`, `  db_password: ${C}`],
    "secret and access keys": ["aws_secret_access_key = aaaa1111bbbb", `aws_secret_access_key = ${C}`],
    "secret key": ["stripe_secret_key: aaaa1111bbbb", `stripe_secret_key: ${C}`],
    npmrc: ["//registry.npmjs.org/:_authToken=aaaa1111bbbb", `//registry.npmjs.org/:_authToken=${C}`],
    json: [`{"password":"${PW}","x":1}`, `{"password":"${C}","x":1}`],
    "json, spaced": ['{ "clientSecret" : "aaaa1111bbbb" }', `{ "clientSecret" : "${C}" }`],
    "json number": ['{"password":12345678,"user":"bob"}', `{"password":${C},"user":"bob"}`],
    "json value with an escaped quote": [q({ password: `a"${PW}`, x: 1 }), `{"password":"${C}","x":1}`],
    "json cut off by the size limit": [`{"user":"x","password":"${PW}`, `{"user":"x","password":"${C}`],
    "env line in a json string": [q({ command: `export DB_PASSWORD=${PW}`, timeout: 5 }), `{"command":"export DB_PASSWORD=${C}","timeout":5}`],
    "env line in a json string, more lines": [q({ command: `DB_PASSWORD=${PW}\nls src` }), `{"command":"DB_PASSWORD=${C}\\nls src"}`],
    "json in json": [q({ d: q({ password: `a"${PW}`, x: 1 }) }), q({ d: `{"password":"${C}","x":1}` })],
    "json in json in json": [q({ a: q({ b: q({ db_password: `a"${PW}`, x: 1 }) }) }), q({ a: q({ b: `{"db_password":"${C}","x":1}` }) })],
    "python dict": ["{'api_token': 'aaaa1111bbbb'}", `{'api_token': '${C}'}`],
    "js object": [`const c = { dbPassword: '${PW}' }`, `const c = { dbPassword: '${C}' }`],
    "mail settings": [`auth: { user: "x", pass: "${PW}" }`, `auth: { user: "x", pass: "${C}" }`],
    "typed declaration": [`const password: string = "${PW}";`, `const password: string = "${C}";`],
    "bracket access": [`config["db_password"] = "${PW}"`, `config["db_password"] = "${C}"`],
    "triple quotes": [`token = """${PW}\nx""" y`, `token = """${C}""" y`],
    "triple quotes in json": [q({ c: `token="""${PW}"""` }), q({ c: `token="""${C}"""` })],
    "generic env key": ["OPENROUTER_KEY=aaaa1111bbbb2222cccc", `OPENROUTER_KEY=${C}`],
    "env default spelled out": [`DB_PASSWORD=\${DB_PASSWORD:-${PW}}`, `DB_PASSWORD=${C}`],
    "default inside a lookup": [`password=os.getenv("X","${PW}")`, `password=${C}")`],
    "starts with a comma": [`login(password=",${PW}", user="a")`, `login(password="${C}", user="a")`],
    "joined in a json string": [q({ command: `mysql --password="abc"${PW} x` }), q({ command: `mysql --password="${C} x` })],
    "a quote that never closes, then a lot of text": [`password="${PW} ${"word ".repeat(60)}" x`, `password="${C} ${"word ".repeat(60)}" x`],
    "after a quote inside other quotes": [`V=$(cut -d'"' -f4 f) && DB_PASSWORD="${PW} two words" ./run`, `V=$(cut -d'"' -f4 f) && DB_PASSWORD="${C}" ./run`],
    "after a lone apostrophe": [`echo "the users' list" && PASSWORD='${PW} two words' ./run`, `echo "the users' list" && PASSWORD='${C}' ./run`],
    "a symbol first, after a lone apostrophe": [`the users' login: db_password='!${PW}'`, `the users' login: db_password='${C}'`],
    "far along a long line": [`echo "${"word ".repeat(110)}" && export DB_PASSWORD="${PW} two words"`, `echo "${"word ".repeat(110)}" && export DB_PASSWORD="${C}"`],
    "a phrase on the next line": [`password:\n  "${PW} two words" # new\nuser: x`, `password:\n  "${C}" # new\nuser: x`],
    "single quotes that end a json string": [q({ command: `mysql --password='${PW}'`, t: 5 }), q({ command: `mysql --password='${C}'`, t: 5 })],
    "a quote cut off inside a json string": [q({ text: `the password: '${PW} and`, note: "don't" }), q({ text: `the password: '${C}`, note: "don't" })],
    "an escaped quote cut off inside a json string": [q(["password=\"" + PW + " def", true, 2]), q([`password="${C}`, true, 2])],
    "unquoted, at the end of a string in compact json": [q({ text: `token=${PW}`, id: 5 }), q({ text: `token=${C}`, id: 5 })],
    "doubled quotes in a csv cell": [`"mysql --password=""${PW} two"" x",ok`, `"mysql --password=""${C}"" x",ok`],
    "quoted shell default": [`password="\${PW:-${PW}}"`, `password="${C}"`],
    "no latin letters": ["password=!@#$%^ x", `password=${C} x`],
    "at the end of a json string": [q({ command: `cd x\npassword=${PW}` }), `{"command":"cd x\\npassword=${C}"}`],
    "a reference with a tail": [`password=$ABC-${PW}`, `password=${C}`],
    "a known key with a tail": [`password=${j("AK", "IA")}ABCDEFGHIJKLMNOP-${PW}`, `password=${C}`],
    "joined strings": [`password="Tr0ub4"+"dor-Made-Up" x`, `password="${C} x`],
    "very long value": [`token=${"ab1".repeat(3000)}|${PW} x`, `token=${C} x`],
    "query string": ["https://example.com/cb?access_token=aaaa1111bbbb&state=1", `https://example.com/cb?access_token=${C}`],
    "connection string": [`Server=x;Pwd=${PW};Db=y`, `Server=x;Pwd=${C}`],
    xml: [`<password>${PW}</password>`, `<password>${C}</password>`],
    flag: [`tool --db-password ${PW} x`, `tool --db-password ${C} x`],
    "flag in an argument list": ['{"args":["--token","aaaa1111bbbb"]}', `{"args":["--token","${C}"]}`],
    "docker login": [`docker login -u me -p ${PW} registry`, `docker login -u me -p ${C} registry`],
    "curl login": [`curl -s -u admin:${PW} https://example.com`, `curl -s -u admin:${C} https://example.com`],
    netrc: [`machine example.com login me password ${PW}`, `machine example.com login me password ${C}`],
    "basic auth header": ["Authorization: Basic YWFhYTpiYmJi", "Authorization: Basic [REDACTED:auth_header]"],
    "bearer with base64 characters": ["authorization: bearer aa/bb+cc==dd", "authorization: bearer [REDACTED:bearer_token]"],
    "bearer that reads like a word, in the header": ["Authorization: Bearer correcthorsebattery", "Authorization: Bearer [REDACTED:bearer_token]"],
    "bearer after a line break in json": [q("x:\nBearer aaaa1111bbbb"), '"x:\\nBearer [REDACTED:bearer_token]"'],
    "database address": [`postgres://app:${PW}@db.internal:5432/app`, "postgres://app:[REDACTED:url_password]@db.internal:5432/app"],
    "address with no user": [`redis://:${PW}@localhost:6379/0`, "redis://:[REDACTED:url_password]@localhost:6379/0"],
    "address with an @ in the password": [`mongodb+srv://app:p@${PW}@cluster0.example.net/x`, "mongodb+srv://app:[REDACTED:url_password]@cluster0.example.net/x"],
    "git remote": [`https://me:${PW}@github.com/me/repo.git`, "https://me:[REDACTED:url_password]@github.com/me/repo.git"],
  };
  for (const [name, [input, output]] of Object.entries(hidden)) {
    test(name, () => {
      expect(redactText(input)).toBe(output);
      expect(redactText(output)).toBe(output); // the server's second pass changes nothing
    });
  }

  test("keys right after a color code, a URL escape or a unicode escape", () => {
    const key = j("s", "k-", "aaaaaaaaaaaaaaaaaaaaaaaa");
    for (const before of ["\u001b[32m", "\u001b[K", "%3D", "\\u0022", "KEY_"]) {
      expect(redactText(`${before}${key}`)).toBe(`${before}[REDACTED:openai_key]`);
    }
  });

  test("a private key whose end or start was trimmed away", () => {
    const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEA";
    const begin = "-----BEGIN PRIVATE KEY-----";
    const end = "-----END PRIVATE KEY-----";
    const head = redactText(`cat key.txt\n${begin}\n${line}\n${line}\n${line.slice(0, 9)}…[trimmed 900 chars]… done`);
    expect(head).toBe("cat key.txt\n[REDACTED:pem]…[trimmed 900 chars]… done");
    expect(redactText(JSON.stringify(`${begin}\n${line}\n${line}`))).toBe('"[REDACTED:pem]"');
    const tail = redactText(`…[trimmed 900 chars]…${line}\n${line}\nabc=\n${end}\nnext`);
    expect(tail).toBe("…[trimmed 900 chars]…[REDACTED:pem]\nnext");
    // on one line, as in a .env file or JSON
    const flat = redactText(`…[trimmed 900 chars]…${[line, line, line, "abc=", end].join("\\n")}\\n" next`);
    expect(flat).toBe('…[trimmed 900 chars]…[REDACTED:pem]\\n" next');
    const encrypted = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABCDEF\n\n${line}\n${line}`;
    expect(redactText(encrypted)).toBe("[REDACTED:pem]");
  });

  test("onSecret hears the kind of each one, once, and never the value", () => {
    const kinds: string[] = [];
    redactText(`{"password":"${PW}"} postgres://a:${PW}@h/x token: [REDACTED:github_token]`, [], (kind) => kinds.push(kind));
    expect(kinds.sort()).toEqual(["credential", "url_password"]);
  });
});

describe("redactText: what must stay", () => {
  const stays = [
    // commit ids, hashes, ids
    "git show 0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    '{"sha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"}',
    '"integrity": "sha512-Zq8Kd93JxvT2mLp0aWcE7yN4rB6uH1sFgQ5tYZq8Kd93JxvT2mLp0aWcE7yN4rB6uH1sFgQ5tY=="',
    '{"tool_use_id":"toolu_f781f9ba813fe8cd8a82"}',
    "session 01a00000-5040-4916-a7ec-e8e2e5cce30e",
    "hub/r1a2b3c and hub_run_session_native_id_index",
    // code
    "const DB_PASSWORD = process.env.DB_PASSWORD;",
    "const { token } = (await res.json()) as { token: string };",
    "function login(user: string, password: string, apiKey?: string) {",
    "def connect(host, password=None, db_password: str = None):",
    "self.auth_token = self.settings.auth_token",
    "accessToken: await getAccessToken(),",
    "refreshToken: newRefreshToken,",
    "const authToken = req.headers['x-token'];",
    "encryptionKey: Uint8Array,",
    "const CLOSE_TOKEN = /^[a-f0-9]{32}$/;",
    "token_secret: HUB_TELEGRAM_BOT_TOKEN",
    'headers: { "x-api-key": `${apiKey}` }',
    '{"type":"object","properties":{"password":{"type":"string"},"token":{"type":"string"}}}',
    '"pbkdf2-password": "1.2.1"',
    '"forgot_password": "Forgot your password?"',
    '"stop_token":"<|endoftext|>"',
    "S3_KEY=backups/2026-12-20/hub.sqlite.gz",
    "PASS: 12 tests, pass: 12, bypass: true",
    '{"text":"Enter password:","next":"abc"}',
    "It prints `Password: ` and waits.\n\nAnother paragraph.\n\nThen run `make deploy` again.",
    `{"command":"grep -rn 'token=' src | head -5 && git log","description":"look for it"}`,
    "read -p 'Password: ' PW; echo 'done'",
    "getpass('Password: ')",
    'grep "DB_PASSWORD=" .env | cut -d "=" -f 2',
    "token: {",
    // the text ends in a name, and compact JSON or code goes on after its quote
    '{"content":[{"type":"text","text":"What is the password:"}],"stop_reason":null}',
    '{"fields":[{"label":"Password:"},{"label":"User:"}],"Password:":true}',
    JSON.stringify({ t: JSON.stringify([{ text: "Enter password:" }, { text: "b" }]) }),
    JSON.stringify(["line one\nPassword:", true, "x"]),
    '{"password":null,"token":true,"user":"bob"}',
    `log("${"word ".repeat(110)}"); prompt("Password:"),run("next")`,
    'const url = base + "?token="+tok+"&x=1";',
    'grep "token="$TOK file; echo "a b"',
    "The regex looks for `token=`. The rest is kept.\nRun `make` now.",
    JSON.stringify({ text: 'It looks for "password=". The rest stays.\nSay "done".' }),
    "Use the **`token:`** field, or `api_key=`, then `run` it.",
    "To print the token:\n\n```\ncd src\nls\n```\nDone.",
    'fetch(url, { credentials: "include" })',
    // settings that only point at a secret
    "PGPASSWORD=$DB_PASSWORD psql",
    "DB_PASSWORD=${DB_PASSWORD}",
    "github-token: ${{ secrets.GITHUB_TOKEN }}",
    "DEPLOY_TOKEN=$(cat ~/token.txt)",
    "SSH_PRIVATE_KEY=/run/secrets/deploy_key",
    'api_token: "<your token>"',
    "ANTHROPIC_API_KEY=your-api-key",
    "postgres://app:$DB_PASSWORD@db/app",
    "postgres://user:password@localhost/db",
    // numbers and words
    '{"max_tokens":4096,"input_tokens":12345678,"token_count":99}',
    "PWD=/home/demo/code OLDPWD=/home/demo",
    '{"token":"understanding","logprob":-0.12}',
    '{"token":" the quick"}',
    "bearer authentication is off; use Bearer credentials.",
    "the --token flag is required, so pass --token first",
    "Basic information about tokenizers and passwords",
    // addresses and names
    "http://localhost:3000/@scope/pkg and https://registry.example.com:8443/@a/b",
    "git@github.com:example-org/hub.git ssh://git@github.com:22/x",
    "docker run -u 1000:1000 image; curl -s https://example.com",
    "ls task-something-long-identifier-name disk-usage-report-for-december",
    "npm_config_registry_and_other_long_environment_names_here",
    "looks for -----BEGIN PRIVATE KEY----- in the file",
  ];
  for (const text of stays) {
    test(text.slice(0, 70), () => expect(redactText(text)).toBe(text));
  }
});

describe("redactText: speed", () => {
  test("repeated near-matches don't blow up", () => {
    const started = performance.now();
    for (const piece of ["password=", 'password="', '\\"password\\": \\"', "--a-token-", "-", "a://", "curl -u a", "password=${", "SG.aaaaaaaaaaaaaaaaaaaa.", "x_token=/a/b/c", "\\", 'x_token="/a////////////////////////////!" ', "-----BEGIN PRIVATE KEY-----\n        ", `-----BEGIN PRIVATE KEY-----\n${`${" ".repeat(45)}\n`.repeat(4)}`, "hub_a_", "QUJDREVGR0hJSktMTU5P\n-----END PRIVATE KEY-----"]) {
      redactText(piece.repeat(Math.ceil(300_000 / piece.length)));
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("scrubEvents: sensitive calls", () => {
  const call = (text: string, extra = {}) => ({ role: "tool_call", text, correlation_id: "c1", ...extra });
  const result = { role: "tool_result", text: "plain words nothing would catch", correlation_id: "c1" };

  test("credential files of Claude, AWS and others are never shipped", () => {
    for (const path of [
      "/home/demo/.claude/.credentials.json",
      "C:\\Users\\demo\\.claude\\.credentials.json",
      "~/.aws/credentials",
      "~/.config/rclone/rclone.conf",
      "/root/.netrc",
      "~/.config/gh/hosts.yml",
      "/tmp/id_ed25519",
    ]) {
      expect(scrubEvents([call(JSON.stringify({ file_path: path })), result])[1]!.text).toBe(OMITTED_MARKER);
    }
    for (const path of ["src/credentials.ts", "docs/aws.md", "https://docs.aws.amazon.com/x", "config.json"]) {
      expect(scrubEvents([call(JSON.stringify({ file_path: path })), result])[1]!.text).toBe(result.text);
    }
  });

  test("a result that arrives in a later batch is dropped too", () => {
    const sensitiveCalls = new Set<string>();
    scrubEvents([call('{"command":"cat .env"}')], { sensitiveCalls });
    expect(scrubEvents([], { sensitiveCalls })).toEqual([]);
    expect(scrubEvents([result], { sensitiveCalls })[0]!.text).toBe(OMITTED_MARKER);
  });

  test("ids count inside their session only, and a reused id is judged again", () => {
    const sensitiveCalls = new Set<string>();
    const scrub = (events: Parameters<typeof scrubEvents>[0]) => scrubEvents(events, { sensitiveCalls }).map((e) => e.text);
    scrub([call('{"command":"cat .env"}', { session_native_id: "a" })]);
    expect(scrub([{ ...result, session_native_id: "b" }])).toEqual([result.text]);
    expect(scrub([{ ...result, session_native_id: "a" }])).toEqual([OMITTED_MARKER]);
    expect(scrub([call('{"command":"ls"}', { session_native_id: "a" }), { ...result, session_native_id: "a" }])[1]).toBe(result.text);
  });

  test("a prompt for another agent that mentions such a path is not a read of it", () => {
    expect(scrubEvents([call("Review the code. Do not touch .env.", { delegates: true }), result])[1]!.text).toBe(result.text);
  });

  test("the memory of sensitive calls is bounded, and drops the oldest", () => {
    const sensitiveCalls = new Set<string>();
    const many = Array.from({ length: 5001 }, (_, i) => ({ role: "tool_call", text: "cat .env", correlation_id: `c${i}` }));
    const inBatch = scrubEvents([...many, { ...result, correlation_id: "c0" }], { sensitiveCalls });
    expect(inBatch[5001]!.text).toBe(OMITTED_MARKER);
    expect(sensitiveCalls.size).toBe(5000);
    expect(scrubEvents([{ ...result, correlation_id: "c5000" }], { sensitiveCalls })[0]!.text).toBe(OMITTED_MARKER);
  });

  test("a sensitive path past the part of the input that is kept still counts", () => {
    const full = JSON.stringify({ command: `${"echo x; ".repeat(100)}cat ~/.aws/credentials` });
    expect(scrubEvents([call(full.slice(0, 512), { full_input: full }), result])[1]!.text).toBe(OMITTED_MARKER);
  });
});

describe("redactText: quotes", () => {
  test("a second pass changes nothing when the first one shortened the line", () => {
    for (let n = 60; n < 110; n++) {
      const once = redactText(`connect({password:"${PW}"}); log("${"word ".repeat(n)}"); prompt("Password:"),run("next")`);
      expect(once).toEndWith(`prompt("Password:"),run("next")`);
      expect(redactText(once)).toBe(once);
    }
  });

  test("long text without spaces stays fast", () => {
    const text = `€{"token":"${"a1".repeat(101)}"},`.repeat(10_000);
    const start = performance.now();
    expect(redactText(text)).not.toContain("a1a1");
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
