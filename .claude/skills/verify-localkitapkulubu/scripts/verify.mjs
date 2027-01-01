// Isolated acceptance stack for LOCAL. Usage: node verify.mjs launch [--production] | doctor | e2e [spec filter...] [-g <title>] | cleanup
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../../..");
const web = join(root, "apps", "web");
const evidenceRoot = join(root, "test-results", "verify"); // Outside apps/web/test-results: a plain `pnpm test:e2e` empties that one.
const stateFile = join(evidenceRoot, "state.json");
const { Client } = createRequire(join(web, "package.json"))("pg");

const compose = ["compose", "--project-name", "localkitapkulubu-test", "--file", join(root, "compose.yaml")];
const dbUrl = (name) => `postgresql://local_test:local_test_only@127.0.0.1:55432/${name}`;
const ownDatabase = /^localkitapkulubu_verify_[0-9a-z]+$/;
const markerPeriod = "1999-12-01"; // No spec uses it; visitors see it on the past-reads shelf.
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const watched = () => ["tsconfig.json", "AGENTS.md"].map((name) => join(web, name)).filter(existsSync);

function fail(message) { throw new Error(message); }
function save(state) { writeFileSync(stateFile, JSON.stringify(state, null, 2)); }
function load() {
  if (!existsSync(stateFile)) fail("No verification stack is recorded. Run launch first.");
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

// Next and the repo scripts load .env.local (Neon staging, real R2) but never override a variable that is already set.
// So every name found in an .env file must have an explicit isolated value here.
function isolatedEnv(state) {
  const origin = `http://127.0.0.1:${state.port}`;
  const url = dbUrl(state.database);
  const isolated = {
    DATABASE_URL: url, DATABASE_URL_UNPOOLED: url,
    BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: state.authSecret,
    ADMIN_EMAIL: state.adminEmail, ADMIN_PASSWORD: state.adminPassword,
    R2_BUCKET: "local-cover-test", R2_ENDPOINT: `http://127.0.0.1:${state.port + 1}`,
    R2_ACCESS_KEY_ID: "local-test", R2_SECRET_ACCESS_KEY: "local-test-only",
    NEXT_DIST_DIR: state.distDir, NEXT_TELEMETRY_DISABLED: "1",
  };
  for (const file of readdirSync(web).filter((name) => name.startsWith(".env") && name !== ".env.example")) {
    for (const [, name] of readFileSync(join(web, file), "utf8").matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/gm)) {
      if (!(name in isolated)) fail(`${file} defines ${name}, which has no isolated value. Add one to isolatedEnv() in verify.mjs.`);
    }
  }
  const env = { ...process.env, ...isolated };
  for (const name of ["TEST_DATABASE_URL", "ALLOW_TEST_DATABASE_RESET", "CI", "PLAYWRIGHT_PRODUCTION", "SITE_ID", "NODE_ENV"]) delete env[name];
  return env;
}

function docker(args) { return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
// --no-recreate: an edited compose.yaml must not replace the container the integration suite is using.
function startContainer() {
  requireLocalDocker();
  docker([...compose, "up", "--detach", "--no-recreate", "--wait", "--wait-timeout", "90", "postgres"]);
  return docker([...compose, "ps", "--quiet", "--no-trunc", "postgres"]);
}
function requireLocalDocker() {
  const local = /^(npipe:\/\/\/\/\.\/pipe\/|unix:\/\/\/)/;
  if (!local.test(docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]))) fail("Select a local Docker context.");
  if (process.env.DOCKER_HOST && !local.test(process.env.DOCKER_HOST)) fail("DOCKER_HOST points outside the local Docker engine.");
}

async function query(database, text, values) {
  const client = new Client({ connectionString: dbUrl(database), connectionTimeoutMillis: 5000 });
  await client.connect();
  try { return await client.query(text, values); } finally { await client.end(); }
}

function portFree(port) {
  return new Promise((done) => {
    const server = createServer().once("error", () => done(false)).once("listening", () => server.close(() => done(true)));
    server.listen(port, "127.0.0.1");
  });
}

// Windows: process identity is pid + creation time, so a recycled pid is never mistaken for our server.
function processes(port) {
  const script = `$l=@(Get-NetTCPConnection -State Listen -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique);`
    + "$p=@(Get-CimInstance Win32_Process | ForEach-Object { @{pid=$_.ProcessId;ppid=$_.ParentProcessId;born=if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{''}} });"
    + "@{listeners=$l;all=$p} | ConvertTo-Json -Depth 3 -Compress";
  const data = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", maxBuffer: 16_000_000 }));
  return { listeners: data.listeners, byPid: new Map(data.all.map((entry) => [entry.pid, entry])) };
}
function serverAlive(state, table) { return !!state.serverPid && table.byPid.get(state.serverPid)?.born === state.serverBorn; }
function ownsPort(state, table) {
  return table.listeners.length > 0 && table.listeners.every((pid) => {
    for (let entry = table.byPid.get(pid), depth = 0; entry && depth < 10; entry = table.byPid.get(entry.ppid), depth++) if (entry.pid === state.serverPid) return true;
    return false;
  });
}

function runNode(args, env, log) {
  const result = spawnSync(process.execPath, args, { cwd: web, env, encoding: "utf8", maxBuffer: 64_000_000 });
  appendFileSync(log, `\n$ node ${args.join(" ")}\n${result.stdout}${result.stderr}`);
  if (result.status !== 0) fail(`node ${args.join(" ")} exited ${result.status}. See ${log}`);
}

async function launch(args) {
  if (process.platform !== "win32") fail("verify.mjs identifies processes through Windows; run it with Windows Node.");
  const unknown = args.filter((arg) => arg !== "--production");
  if (unknown.length) fail(`Unknown launch option: ${unknown.join(" ")}`);
  if (existsSync(stateFile)) fail("A verification stack is already recorded. Run doctor to reuse it or cleanup to remove it.");
  const production = args.includes("--production");
  const port = Number(process.env.VERIFY_PORT || 3100);
  for (const needed of [port, port + 1]) if (!await portFree(needed)) fail(`Port ${needed} is in use by another program. Set VERIFY_PORT to a free pair.`);
  requireLocalDocker();

  const runId = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}${randomBytes(2).toString("hex")}`;
  const evidence = join(evidenceRoot, runId);
  mkdirSync(evidence, { recursive: true });
  const log = join(evidence, "server.log");
  const state = {
    runId, evidence, port, production, database: `localkitapkulubu_verify_${runId}`,
    // Both names are already in tsconfig.json's include list; a new distDir name makes Next rewrite that tracked file.
    distDir: production ? ".next-publication-production" : ".next-publication-dev",
    authSecret: randomBytes(32).toString("hex"), adminEmail: "verify-admin@example.com", adminPassword: randomBytes(12).toString("hex"),
    watched: Object.fromEntries(watched().map((file) => [file, hash(file)])),
    startedContainer: !docker([...compose, "ps", "--status", "running", "--quiet", "postgres"]),
  };
  const env = isolatedEnv(state);
  save(state);
  try {
    state.containerId = startContainer();
    save(state);
    if (docker([...compose, "port", "postgres", "5432"]) !== "127.0.0.1:55432") fail("The Compose service did not publish the expected loopback port.");
    await query("postgres", `CREATE DATABASE ${state.database}`);
    state.databaseCreated = true;
    save(state);
    runNode(["--conditions=react-server", "--import", "tsx", "scripts/migrate.ts"], env, log);
    runNode(["--conditions=react-server", "--import", "tsx", "scripts/provision-admin.ts"], env, log);
    await seedMarker(state);
    if (production) runNode(["node_modules/next/dist/bin/next", "build"], env, log);

    const clock = join(import.meta.dirname, "clock.cjs").replaceAll("\\", "/"); // NODE_OPTIONS treats a backslash as an escape.
    const serverEnv = { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --require "${clock}"`.trim() };
    const output = openSync(log, "a");
    const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", production ? "start" : "dev", "--hostname", "127.0.0.1", "--port", String(port)],
      { cwd: web, env: serverEnv, detached: true, windowsHide: true, stdio: ["ignore", output, output] });
    child.unref();
    state.serverPid = child.pid;
    state.serverBorn = processes(port).byPid.get(child.pid)?.born;
    save(state);
    if (!state.serverBorn) fail(`The server exited at once. See ${log}`);

    for (let attempt = 0; ; attempt++) {
      const table = processes(port);
      if (!serverAlive(state, table)) fail(`The server exited. See ${log}`);
      // Whoever else took the port may be a normal dev server on Neon, so send nothing until it is ours.
      try { if (ownsPort(state, table) && (await fetch(`http://127.0.0.1:${port}/tr`, { signal: AbortSignal.timeout(60_000) })).ok) break; } catch { /* Still starting. */ }
      if (attempt >= 60) fail(`The site did not answer. See ${log}`);
      await sleep(1000);
    }
    const origin = `http://127.0.0.1:${port}`;
    const login = await fetch(`${origin}/api/auth/sign-in/email`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email: state.adminEmail, password: state.adminPassword }) });
    if (login.status !== 200) fail(`The disposable admin could not sign in (${login.status}). See ${log}`);
  } catch (error) {
    console.error(`Launch failed: ${error.message}\nCleaning up.`);
    await cleanup();
    process.exitCode = 1;
    return;
  }
  await doctor();
  console.log(`\nSite     http://127.0.0.1:${port}\nAdmin    credentials in ${stateFile}\nEvidence ${evidence}`);
}

async function seedMarker(state) {
  const title = `verify-${state.runId}`, book = randomUUID(), draft = randomUUID(), revision = randomUUID();
  await query(state.database, "INSERT INTO book (id, title_tr, title_en, author) VALUES ($1, $2, $2, 'Verification')", [book, title]);
  await query(state.database, "INSERT INTO monthly_read_draft (id, period, book_id, band_tr, band_en) VALUES ($1, $2, $3, 'TR', 'EN')", [draft, markerPeriod, book]);
  await query(state.database, "INSERT INTO monthly_read_revision (id, draft_id, period, source_version, title_tr, title_en, author, band_tr, band_en) VALUES ($1, $2, $3, 1, $4, $4, 'Verification', 'TR', 'EN')", [revision, draft, markerPeriod, title]);
  await query(state.database, "INSERT INTO monthly_read_publication (period, revision_id) VALUES ($1, $2)", [markerPeriod, revision]);
}

async function doctor() {
  const state = load();
  const origin = `http://127.0.0.1:${state.port}`;
  const table = processes(state.port);
  const get = (path) => {
    if (!owned) fail("not asked: the port is not ours"); // A foreign server here may be connected to Neon.
    return fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
  };
  const owned = serverAlive(state, table) && ownsPort(state, table);
  const checks = [
    ["server process is the one launch started", () => serverAlive(state, table)],
    [`port ${state.port} belongs to that process`, () => ownsPort(state, table)],
    ["every repo migration is applied", async () => {
      const applied = (await query(state.database, "SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at")).rows.map((row) => row.hash);
      const inRepo = JSON.parse(readFileSync(join(web, "drizzle/meta/_journal.json"), "utf8")).entries.map((entry) => hash(join(web, "drizzle", `${entry.tag}.sql`)));
      return applied.join() === inRepo.join();
    }],
    ["site reads this run's database (marker on /tr)", async () => (await (await get("/tr")).text()).includes(`verify-${state.runId}`)],
    ["login page answers", async () => (await get("/admin/giris")).status === 200],
    ["anonymous draft list is refused", async () => (await get("/api/admin/ayin-kitabi")).status === 401],
  ];
  let healthy = true;
  for (const [name, check] of checks) {
    let ok = false, reason = "";
    try { ok = await check(); } catch (error) { reason = ` (${error.cause?.code ?? error.code ?? error.message})`; }
    healthy &&= ok;
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${reason}`);
  }
  if (!healthy) process.exitCode = 1;
  return healthy;
}

async function e2e(args) {
  // Other Playwright options can point the run at another site (--config) or empty a folder (--output).
  const refused = args.filter((arg, index) => arg.startsWith("-") && !["-g", "--grep"].includes(arg) && !["-g", "--grep"].includes(args[index - 1]));
  if (refused.length) fail(`e2e takes spec filters and -g <title> only, not: ${refused.join(" ")}`);
  const state = load();
  if (!await doctor()) fail("Doctor failed; the run would not prove anything.");
  const output = join(state.evidence, `e2e-${new Date().toISOString().replace(/\D/g, "").slice(8, 14)}`);
  const report = join(state.evidence, `${output.split(/[\\/]/).pop()}.json`);
  const env = { ...isolatedEnv(state), TEST_DATABASE_URL: dbUrl(state.database), COVER_ACCEPTANCE: "1", VERIFY_CLOCK: "1", PLAYWRIGHT_PORT: String(state.port), PLAYWRIGHT_JSON_OUTPUT_FILE: report };
  const { chromium } = createRequire(join(web, "package.json"))("@playwright/test");
  if (!env.PLAYWRIGHT_CHANNEL && !existsSync(chromium.executablePath())) env.PLAYWRIGHT_CHANNEL = "chrome";
  const run = spawnSync(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--forbid-only", "--trace", "on", "--reporter", "list,json", "--output", output, ...args], { cwd: web, env, stdio: "inherit" });

  const rows = await query(state.database, `SELECT to_char(d.period, 'YYYY-MM') AS month, d.version AS draft_version, r.source_version AS published_version, d.reading_number AS draft_number, r.reading_number AS published_number,
    d.cover_id AS draft_cover, r.cover_id AS published_cover, b.title_tr AS draft_title, r.title_tr AS published_title
    FROM monthly_read_draft d JOIN book b ON b.id = d.book_id LEFT JOIN monthly_read_publication p ON p.period = d.period LEFT JOIN monthly_read_revision r ON r.id = p.revision_id ORDER BY d.period`);
  writeFileSync(`${output}-db.json`, JSON.stringify(rows.rows, null, 2));
  const results = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : { stats: {}, suites: [] };
  const { expected = 0, unexpected = 0, flaky = 0, skipped = 0 } = results.stats;
  // Playwright counts a test.fail() that fails as "expected"; it proves a known defect, not a working feature.
  const knownFailures = results.suites.flatMap(function specs(suite) { return [...suite.specs, ...(suite.suites ?? []).flatMap(specs)]; })
    .flatMap((spec) => spec.tests).filter((test) => test.expectedStatus === "failed").length;
  const passed = run.status === 0 && expected > 0 && !unexpected && !flaky && !skipped && !knownFailures;
  console.log(`\n${passed ? "PASS" : "FAIL"} passed ${expected - knownFailures}, failed ${unexpected + knownFailures}, flaky ${flaky}, skipped ${skipped}\nEvidence ${output}`);
  if (!passed) process.exitCode = 1;
}

async function cleanup() {
  const state = load();
  const problems = [];
  const step = async (name, action) => { try { console.log(`${name}: ${await action()}`); } catch (error) { problems.push(name); console.log(`${name}: FAILED ${error.message}`); } };
  await step("server", async () => {
    if (!serverAlive(state, processes(state.port))) return "not running";
    execFileSync("taskkill", ["/PID", String(state.serverPid), "/T", "/F"], { stdio: "pipe" });
    for (let attempt = 0; attempt < 20; attempt++) { if (await portFree(state.port)) return "stopped"; await sleep(250); }
    fail(`port ${state.port} is still in use`);
  });
  await step("database", async () => {
    if (!state.databaseCreated) return "never created";
    if (!ownDatabase.test(state.database)) fail("unexpected database name");
    startContainer(); // It may have stopped since launch, for example after a Docker restart.
    await query("postgres", `DROP DATABASE IF EXISTS ${state.database} WITH (FORCE)`);
    return "dropped";
  });
  await step("container", () => {
    if (problems.includes("database")) return "left running so cleanup can retry the database";
    if (!state.startedContainer) return "left running (it was running before launch)";
    if (!state.containerId || docker(["ps", "--all", "--quiet", "--no-trunc", "--filter", `id=${state.containerId}`]) !== state.containerId) return "left alone (not the one launch started)";
    docker(["stop", state.containerId]);
    return "stopped";
  });
  await step("apps/web tsconfig.json and AGENTS.md", () => {
    const changed = Object.entries(state.watched).filter(([file, before]) => !existsSync(file) || hash(file) !== before).map(([file]) => file);
    return changed.length ? `CHANGED since launch, review: ${changed.join(", ")}` : "unchanged";
  });
  if (problems.length) fail(`Cleanup incomplete (${problems.join(", ")}). State kept; fix the cause and run cleanup again.`);
  rmSync(stateFile);
  console.log(`Evidence kept: ${state.evidence}`);
}

const [command, ...rest] = process.argv.slice(2);
const commands = { launch, doctor, e2e, cleanup };
try {
  if (!Object.hasOwn(commands, command ?? "")) fail("Usage: verify.mjs launch [--production] | doctor | e2e [spec filter...] [-g <title>] | cleanup");
  await commands[command](rest);
} catch (error) { console.error(error.message); process.exitCode = 1; }
