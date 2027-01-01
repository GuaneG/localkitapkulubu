---
name: verify-localkitapkulubu
description: Prove a LOCAL. change works by driving the real site and admin against a disposable database. Use after changing anything under apps/web that a visitor or the admin can see or trigger, or when asked to verify, run or screenshot the app.
---

# Verify LOCAL.

Everything runs through one helper, from the repo root:

```
node .claude/skills/verify-localkitapkulubu/scripts/verify.mjs <launch | doctor | e2e | cleanup>
```

The helper exists because `apps/web/.env.local` points at the Neon staging database and the real R2 bucket, and Next loads it by itself. Start the app, migrations and Playwright through the helper so every one of those values is replaced with a local one. It stops when an `.env*` file gains a name it has no local value for; add that value in `isolatedEnv()`.

## 1. Launch

`launch` starts the Compose PostgreSQL, creates a new database for this run, migrates it, provisions a disposable admin, seeds one marker book and starts `next dev` on `127.0.0.1:3100`. Port 3101 is reserved for the fake R2. `VERIFY_PORT` moves the pair.

Use `launch --production` when the change touches caching, `next.config.ts`, static rendering or images, and for final acceptance before a release. It builds first.

The helper needs the Docker engine, local ports and child processes. If your sandbox refuses one of them, ask the user to allow the command outside the sandbox; a static read of the code is not verification.

Done when every doctor line says `ok`.

## 2. Doctor

`doctor` is read-only. It proves that the server is ours, every migration is applied and the site reads this run's database. Run it whenever a result surprises you, before blaming the code. A migration added or edited after launch turns it red: clean up and launch again.

## 3. Drive

Pick the features your change can affect from [features/README.md](features/README.md) and read those files. Then:

- **A spec covers the behaviour:** `e2e <filter>`, with the filter from the feature file. It takes spec-file filters and `-g <title>`. Without arguments it runs the whole suite in about a minute.
- **No spec covers it:** add the scenario to the matching spec in `apps/web/e2e/` and run that. For a look-only change, drive a browser at the site URL instead and take screenshots into the run's evidence folder. The admin credentials are in `test-results/verify/state.json`.
- **The behaviour depends on the date:** send `x-verify-clock-offset: <ms>` with a request and the server handles that one request with its clock moved by that much. Set it in a browser context's `extraHTTPHeaders`; `month-boundary.spec.ts` shows how. Only the server started by `launch` understands it. The database clock and the browser clock stay real.

Development mode does not type-check. After adding or editing a spec, run `node node_modules/typescript/bin/tsc --noEmit` in `apps/web`, or the production build stops on it.

Run one `e2e` at a time; the specs share the database and the 3101 port.

Done when each affected feature was driven through the page a user would use and, for behaviour, `e2e` ended with `PASS`. For a look-only change, the proof is a screenshot of every affected page in both languages that you opened and checked. Skipped tests and `test.fail()` count as `FAIL`.

## 4. Evidence

Evidence stays in `test-results/verify/<run id>/`, which Git ignores: `server.log`, and for each `e2e` run a JSON report, a trace per test, the screenshots a spec takes itself, and `-db.json` with the draft and published state of every month.

Open the screenshots and check them against the change. Report the command, its `PASS`/`FAIL` line, the evidence path, and what you did not exercise. Local acceptance says nothing about Netlify, Neon, real R2 or the CDN; name them as unverified when the change reaches them.

## 5. Cleanup

`cleanup` stops the server it started, drops this run's database, stops the container only if `launch` started it, and keeps the evidence. Run it after failures too.

Done when it prints `Evidence kept` and `tsconfig.json and AGENTS.md: unchanged`. If it lists changed files, Next rewrote them or someone edited them during the run: show the diff to the user before touching them.

## Related checks

`.\scripts\test-postgres.ps1` is the integration suite. It resets its own database, `localkitapkulubu_test`, on the same container. Finish it before `cleanup`, which may stop that container.
