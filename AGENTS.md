# AGENTS.md

Bun + TypeScript workspace. `bun run test` and `bun run typecheck` before finishing; run the
`INTEGRATION=1` container test when changing the runner, networking or `boot.js`.

- `packages/host` and `packages/runner` have no runtime dependencies. Keep it that way.
- App code is hostile. The app id always comes from the container token or the Host header, never
  from parameters. All app SQL goes through `packages/host/src/sql.ts` under the authorizer.
- Only `packages/runner/src/docker.ts` talks to Docker. The runner offers fixed operations, never a
  general proxy.
- Containers must work under gVisor: no reliance on Docker's embedded DNS.
- New limits or refusals need a test with a hostile input.
- Production start checks must fail closed; `DEV_INSECURE_RUNTIME` is for development only.
- Secrets in examples are placeholders such as `<TOKEN>`.

## Brand

Follow `../brand/BRAND.md`: official logo files only, `--id21-*` tokens, Manrope and JetBrains Mono. Never edit vendored copies; change brand/ and run `node ../brand/vendor.mjs <dir>`. Run `node <dir>/check-brand.mjs .` before finishing.

## Security (check before finishing)

Read the checklist at the top of `../brand/security/RULES.md` and confirm your change meets it, then run `bash ../brand/security/check.sh .`. Name any rule you could not meet in your report.

## CodeGraph

For structural questions (how something works, who calls it, what a change breaks), start with CodeGraph, run from this repository's root:

- `codegraph explore "<question or symbol names>"`: relevant source and call paths
- `codegraph query <name>`: find symbols (`--kind`, `--limit`, `--json`)
- `codegraph node <symbol>` or `codegraph node -f <file>`: one symbol with its callers and callees, or one file with its dependents
- `codegraph callers <symbol>` and `codegraph impact <symbol>`: who calls it, what a change affects
- `codegraph affected <changed files>`: test files affected by a change

Run `codegraph sync` after editing. If there is no index, run `codegraph init --yes .`. Use grep or LSP instead when you already know the target, or when CodeGraph is not installed.
