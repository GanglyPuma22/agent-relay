# Contributing

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
```

Bun 1.4.2 or newer, on Linux or WSL. The type check fetches TypeScript the first time. The tests use made-up sessions, temporary folders and fake models: no key, no network and no real agent. The full run takes a few minutes on one core; `bun test test/search.test.ts` runs one file.

Some tests depend on the machine. Run them as an ordinary user (four in `runs-clean` fail as root) and with `zstd` installed (two in `rawfetch`). One in `supervisor` takes about six seconds and can hit the five-second limit on a slow machine, and one in `file-inbox` ("explains how much room") fails with Bun 1.4.5, which sends a different header.

Start with [docs/architecture.md](docs/architecture.md). Then:

- Keep a change small, and add a test that fails without it.
- A new route needs an entry in `POLICIES` in `src/server/team.ts`. Until someone decides who may use it, team mode refuses it, and a test says so.
- A new column with text needs a place in `src/server/stored-secrets.ts`, or a reason in its test.
- Change the database by adding a migration at the end of `src/server/migrations.ts`. Never edit one that is there: people's databases have run it.
- Never put a real session, name, path, machine or key in a test or an issue.
- `scripts/smoke-antigravity.ts` starts a real agent and uses real quota. Nothing else does.

Problems with security: see [SECURITY.md](SECURITY.md). Contributions are under the [MIT license](LICENSE).
