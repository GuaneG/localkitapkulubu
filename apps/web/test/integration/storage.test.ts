import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabaseUrl } from "../helpers/database";

test("PostgreSQL atomically saves drafts, rejects create/version races and rolls back partial changes", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  testDatabaseUrl();
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrateDatabase } = await import("../../src/server/db/migrate.ts");
  const { saveDraft, readDraft } = await import("../../src/server/monthly-read/repository.ts");
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = drizzle(pool);
  try {
    await migrateDatabase(db);
    await pool.query("TRUNCATE monthly_read_draft, book CASCADE");
    const input = { expectedVersion: null, titleTr: "İlk", titleEn: "", author: "Yazar", bandTr: "A", bandEn: "" };
    const results = await Promise.allSettled([saveDraft(db, "2026-11", input), saveDraft(db, "2026-11", { ...input, bandTr: "B" })]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find((r) => r.status === "rejected");
    assert.equal(rejected?.status === "rejected" && rejected.reason.status, 409);
    assert.equal((await pool.query("SELECT count(*) FROM book")).rows[0].count, "1");
    const saved = await readDraft(db, "2026-11");
    assert.equal(saved?.version, 1);
    const update = await saveDraft(db, "2026-11", { ...input, expectedVersion: 1, titleTr: "Yeni", bandTr: "Yeni metin" });
    assert.equal(update.version, 2);
    await assert.rejects(saveDraft(db, "2026-11", { ...input, expectedVersion: 1, titleTr: "Eski", bandTr: "Eski" }), { status: 409 });
    assert.equal((await readDraft(db, "2026-11"))?.titleTr, "Yeni");
    await saveDraft(db, "2026-12", input);
    assert.equal((await readDraft(db, "2026-12"))?.version, 1);
    assert.equal(await readDraft(db, "2027-01"), null);
    await pool.query("ALTER TABLE book ADD CONSTRAINT test_reject_title CHECK (title_tr <> 'REJECT')");
    try { await assert.rejects(saveDraft(db, "2026-11", { ...input, expectedVersion: 2, titleTr: "REJECT" })); }
    finally { await pool.query("ALTER TABLE book DROP CONSTRAINT test_reject_title"); }
    assert.deepEqual(await readDraft(db, "2026-11"), update);
    const second = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    try { assert.deepEqual(await readDraft(drizzle(second), "2026-11"), update); } finally { await second.end(); }
  } finally { await pool.end(); }
});

test("PostgreSQL lists admin draft summaries and resolves the published snapshot from its receipt", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  testDatabaseUrl();
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrateDatabase } = await import("../../src/server/db/migrate.ts");
  const { readDraft, readDraftSummaries, readAdminDraft, readPublishedReferences, saveDraft, publishDraft } = await import("../../src/server/monthly-read/repository.ts");
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = drizzle(pool);
  try {
    await migrateDatabase(db);
    await pool.query("TRUNCATE monthly_read_publication, monthly_read_revision, monthly_read_draft, book CASCADE");

    const [legacyBook] = (await pool.query("INSERT INTO book (title_tr, title_en, author) VALUES ('', '', '') RETURNING id")).rows;
    await pool.query("INSERT INTO monthly_read_draft (period, book_id, band_tr, band_en) VALUES ('2026-10-01', $1, '', '')", [legacyBook.id]);
    await saveDraft(db, "2026-11", { expectedVersion: null, titleTr: "Kısmi", titleEn: "", author: "", bandTr: "", bandEn: "" });

    const draftA = await saveDraft(db, "2026-12", { expectedVersion: null, titleTr: "Kitap A", titleEn: "Book A", author: "Yazar A", bandTr: "Şerit A", bandEn: "Band A" });
    const receiptA = await publishDraft(db, "2026-12", { expectedVersion: draftA.version });
    await saveDraft(db, "2026-12", { expectedVersion: draftA.version, titleTr: "Kitap B", titleEn: "Book B", author: "Yazar B", bandTr: "Şerit B", bandEn: "Band B" });

    const summaries = await readDraftSummaries(db);
    assert.deepEqual(summaries.map(({ period }) => period), ["2026-12", "2026-11", "2026-10"]);
    assert.deepEqual(summaries.map(({ isEmpty }) => isEmpty), [false, false, true]);
    assert.equal((await readDraft(db, "2026-10"))?.readingNumber, null, "legacy drafts without a number read as NULL");
    assert.equal(summaries[1].titleTr, "Kısmi");
    assert.equal(Object.hasOwn(summaries[0], "bandTr"), false);
    assert.equal(summaries[0].publication?.revisionId, receiptA.revisionId);

    const adminDraft = await readAdminDraft(db, "2026-12");
    assert.equal(adminDraft?.titleTr, "Kitap B");
    assert.equal(adminDraft?.published?.id, receiptA.revisionId);
    assert.equal(adminDraft?.published?.titleTr, "Kitap A");

    let interleaved = false;
    let racedReceiptId: string | undefined;
    const interleavingDb = new Proxy(db, {
      get(target, property) {
        if (property !== "select") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: Parameters<typeof db.select>) => {
          const query = target.select(...args);
          const wrap = (builder: typeof query): typeof query => new Proxy(builder, {
            get(queryTarget, key) {
              const value = Reflect.get(queryTarget, key, queryTarget);
              if (key === "then") return (resolve: (result: unknown) => unknown, reject: (reason: unknown) => unknown) =>
                Promise.resolve(value.call(queryTarget)).then(async (result) => {
                  if (!interleaved) {
                    interleaved = true;
                    racedReceiptId = (await publishDraft(db, "2026-12", { expectedVersion: 2 })).revisionId;
                  }
                  return resolve(result);
                }, reject);
              if (typeof value === "function") return (...methodArgs: unknown[]) => {
                const next = value.apply(queryTarget, methodArgs);
                return next && typeof next === "object" ? wrap(next) : next;
              };
              return value;
            },
          });
          return wrap(query);
        };
      },
    });
    const racedRead = await readAdminDraft(interleavingDb, "2026-12");
    assert.equal(interleaved, true);
    assert.equal((await readPublishedReferences(db, "2026-12"))[0].revisionId, racedReceiptId);
    assert.deepEqual(racedRead?.publication, adminDraft?.publication);
    assert.equal(racedRead?.published?.id, receiptA.revisionId);
    assert.equal(racedRead?.published?.titleTr, "Kitap A");

    await pool.query("ALTER TABLE monthly_read_publication DISABLE TRIGGER ALL");
    try { await pool.query("UPDATE monthly_read_publication SET revision_id = '00000000-0000-4000-8000-000000000000' WHERE period = '2026-12-01'"); }
    finally { await pool.query("ALTER TABLE monthly_read_publication ENABLE TRIGGER ALL"); }
    await assert.rejects(readAdminDraft(db, "2026-12"), /Publication receipt snapshot is missing/);
  } finally { await pool.end(); }
});

test("PostgreSQL publishes immutable revisions and keeps one period pointer", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  testDatabaseUrl();
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrateDatabase } = await import("../../src/server/db/migrate.ts");
  const { saveDraft, readDraft, publishDraft, readPublishedReferences, readPublishedRevision } = await import("../../src/server/monthly-read/repository.ts");
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
  const db = drizzle(pool);
  try {
    await migrateDatabase(db);
    await pool.query("TRUNCATE monthly_read_publication, monthly_read_revision, monthly_read_draft, book CASCADE");
    const draft = { expectedVersion: null, titleTr: "Kitap A", titleEn: "Book A", author: "Yazar A", bandTr: "Şerit A", bandEn: "Band A", readingNumber: 38 };
    const first = await saveDraft(db, "2026-11", draft);
    const [receiptA, repeatedA] = await Promise.all([
      publishDraft(db, "2026-11", { expectedVersion: first.version }),
      publishDraft(db, "2026-11", { expectedVersion: first.version }),
    ]);
    assert.deepEqual(repeatedA, receiptA);
    assert.equal((await pool.query("SELECT count(*) FROM monthly_read_revision")).rows[0].count, "1");
    assert.deepEqual(await readPublishedReferences(db, "2026-11"), [{ period: "2026-11", revisionId: receiptA.revisionId }]);

    const secondFields = { titleTr: "Kitap B", titleEn: "Book B", author: "Yazar B", bandTr: "Şerit B", bandEn: "Band B" };
    const second = await saveDraft(db, "2026-11", { ...secondFields, expectedVersion: first.version });
    assert.equal(second.version, 2);
    assert.equal(second.publication?.revisionId, receiptA.revisionId);
    assert.deepEqual(await readPublishedRevision(db, receiptA.revisionId), {
      id: receiptA.revisionId, period: "2026-11", sourceVersion: 1, coverId: null,
      titleTr: "Kitap A", titleEn: "Book A", author: "Yazar A", bandTr: "Şerit A", bandEn: "Band A",
      readingNumber: 38, publishedAt: receiptA.publishedAt,
    });
    await assert.rejects(publishDraft(db, "2026-11", { expectedVersion: 1 }), { status: 409 });
    const receiptB = await publishDraft(db, "2026-11", { expectedVersion: second.version });
    assert.notEqual(receiptB.revisionId, receiptA.revisionId);
    assert.equal((await readPublishedRevision(db, receiptB.revisionId))?.readingNumber, 38);
    const third = await saveDraft(db, "2026-11", { ...secondFields, expectedVersion: second.version, readingNumber: 39 });
    assert.equal(third.readingNumber, 39);
    assert.equal((await readPublishedRevision(db, receiptB.revisionId))?.readingNumber, 38);
    const receiptC = await publishDraft(db, "2026-11", { expectedVersion: third.version });
    assert.equal((await readPublishedRevision(db, receiptC.revisionId))?.readingNumber, 39);
    const fourth = await saveDraft(db, "2026-11", { ...secondFields, expectedVersion: third.version });
    assert.equal(fourth.readingNumber, 39, "omitting the field preserves the saved number");
    const fifth = await saveDraft(db, "2026-11", { ...secondFields, expectedVersion: fourth.version, readingNumber: null });
    assert.equal(fifth.readingNumber, null, "an explicit null clears the number");
    await assert.rejects(pool.query("UPDATE monthly_read_draft SET reading_number = 0 WHERE period = '2026-11-01'"));
    await assert.rejects(pool.query("UPDATE monthly_read_revision SET reading_number = -1 WHERE id = $1", [receiptC.revisionId]));
    assert.deepEqual(await readPublishedReferences(db, "2026-11"), [{ period: "2026-11", revisionId: receiptC.revisionId }]);
    assert.equal((await readPublishedRevision(db, receiptA.revisionId))?.titleTr, "Kitap A");
    assert.equal((await readDraft(db, "2026-11"))?.titleTr, "Kitap B");
    const emptyText = { titleTr: "", titleEn: "", author: "", bandTr: "", bandEn: "" };
    const numberedPartial = await saveDraft(db, "2026-12", { ...secondFields, expectedVersion: null, readingNumber: 38 });
    const numberOnly = await saveDraft(db, "2026-12", { ...emptyText, expectedVersion: numberedPartial.version });
    assert.equal(numberOnly.readingNumber, 38, "clearing text in an old client preserves the omitted number");
    assert.equal(numberOnly.titleTr, "");
    await assert.rejects(publishDraft(db, "2026-12", { expectedVersion: numberOnly.version }), { status: 422 });
    await assert.rejects(saveDraft(db, "2026-11", { ...emptyText, expectedVersion: fifth.version }), { status: 422 });
    assert.equal((await readDraft(db, "2026-11"))?.version, fifth.version, "rejected empty update does not change the saved row");
  } finally { await pool.end(); }
});

test("PostgreSQL rolls back a revision when its period pointer cannot be written", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  testDatabaseUrl();
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrateDatabase } = await import("../../src/server/db/migrate.ts");
  const { saveDraft, publishDraft } = await import("../../src/server/monthly-read/repository.ts");
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = drizzle(pool);
  try {
    await migrateDatabase(db);
    await pool.query("TRUNCATE monthly_read_publication, monthly_read_revision, monthly_read_draft, book CASCADE");
    const draft = await saveDraft(db, "2026-11", { expectedVersion: null, titleTr: "A", titleEn: "A", author: "Y", bandTr: "T", bandEn: "E" });
    await pool.query("CREATE FUNCTION reject_monthly_read_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced publication failure'; END $$");
    await pool.query("CREATE TRIGGER reject_monthly_read_publication BEFORE INSERT OR UPDATE ON monthly_read_publication FOR EACH ROW EXECUTE FUNCTION reject_monthly_read_publication()");
    try { await assert.rejects(publishDraft(db, "2026-11", { expectedVersion: draft.version }), (error: unknown) => error instanceof Error && error.cause instanceof Error && error.cause.message === "forced publication failure"); }
    finally {
      await pool.query("DROP TRIGGER reject_monthly_read_publication ON monthly_read_publication");
      await pool.query("DROP FUNCTION reject_monthly_read_publication()");
    }
    assert.equal((await pool.query("SELECT count(*) FROM monthly_read_revision")).rows[0].count, "0");
    assert.equal((await pool.query("SELECT count(*) FROM monthly_read_publication")).rows[0].count, "0");
  } finally { await pool.end(); }
});

test("PostgreSQL serializes save and publish according to the locked draft row", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  testDatabaseUrl();
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrateDatabase } = await import("../../src/server/db/migrate.ts");
  const { saveDraft, publishDraft, readDraft, readPublishedReferences, readPublishedRevision } = await import("../../src/server/monthly-read/repository.ts");
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, application_name: "monthly-read-race-test" });
  const db = drizzle(pool);
  const initial = { expectedVersion: null, titleTr: "Kitap A", titleEn: "Book A", author: "Yazar A", bandTr: "Şerit A", bandEn: "Band A" };
  const updated = { ...initial, expectedVersion: 1, titleTr: "Kitap B", titleEn: "Book B", author: "Yazar B", bandTr: "Şerit B", bandEn: "Band B" };
  async function waitForLockWaiters(count: number) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE application_name = 'monthly-read-race-test' AND wait_event_type = 'Lock' AND query ILIKE '%monthly_read_draft%'`);
      if (result.rows[0].count >= count) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.fail(`Timed out waiting for ${count} repository operation(s) to block on the draft row`);
  }
  async function race(first: "publish" | "save") {
    await pool.query("TRUNCATE monthly_read_publication, monthly_read_revision, monthly_read_draft, book CASCADE");
    await saveDraft(db, "2026-11", initial);
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM monthly_read_draft WHERE period = DATE '2026-11-01' FOR UPDATE");
      const op = (kind: "publish" | "save") => kind === "publish"
        ? publishDraft(db, "2026-11", { expectedVersion: 1 })
        : saveDraft(db, "2026-11", updated);
      const firstResult = op(first);
      await waitForLockWaiters(1);
      const secondResult = op(first === "publish" ? "save" : "publish");
      await waitForLockWaiters(2);
      await blocker.query("COMMIT");
      const settled = await Promise.allSettled([firstResult, secondResult]);
      const values = settled.map((result) => result.status === "fulfilled" ? result.value : null);
      const saved = await readDraft(db, "2026-11");
      const refs = await readPublishedReferences(db, "2026-11");
      return { settled, values, saved, refs, readPublishedRevision };
    } finally {
      try { await blocker.query("ROLLBACK"); } catch { /* The blocker may already be committed. */ }
      blocker.release();
    }
  }
  try {
    await migrateDatabase(db);
    const publishFirst = await race("publish");
    assert.deepEqual(publishFirst.settled.map((result) => result.status), ["fulfilled", "fulfilled"]);
    assert.equal(publishFirst.saved?.titleTr, "Kitap B");
    assert.equal((await publishFirst.readPublishedRevision(db, publishFirst.refs[0].revisionId))?.titleTr, "Kitap A");

    const saveFirst = await race("save");
    assert.deepEqual(saveFirst.settled.map((result) => result.status), ["fulfilled", "rejected"]);
    const rejected = saveFirst.settled[1];
    assert.equal(rejected.status === "rejected" && rejected.reason.status, 409);
    assert.equal(saveFirst.saved?.version, 2);
    assert.equal(saveFirst.refs.length, 0);
  } finally { await pool.end(); }
});

test("PostgreSQL binds ready covers to one period, preserves old-client omissions and snapshots only verified covers", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  testDatabaseUrl();
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrateDatabase } = await import("../../src/server/db/migrate.ts");
  const { saveDraft, readDraft, publishDraft, readPublishedRevision } = await import("../../src/server/monthly-read/repository.ts");
  const { createCoverUpload, claimCoverProcessing, completeCoverUpload, failCoverProcessing, listRetirableCoverIds, tombstoneUnreferencedCover, listCoverTombstones, markCoverDeleted } = await import("../../src/server/monthly-read/cover-repository.ts");
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
  const db = drizzle(pool);
  const adminId = "cover-test-admin";
  const period = "2026-11";
  async function readyCover() {
    const slot = await createCoverUpload(db, { period, adminId, contentType: "image/png", byteLength: 512 });
    const leaseToken = crypto.randomUUID();
    const claim = await claimCoverProcessing(db, { coverId: slot.coverId, period, adminId, leaseToken });
    assert.equal(claim.status, "claimed");
    if (claim.status !== "claimed") throw new Error("Expected an unprocessed slot");
    assert.equal(await completeCoverUpload(db, { coverId: slot.coverId, period, adminId, leaseToken }), true);
    return slot.coverId;
  }
  try {
    await migrateDatabase(db);
    await pool.query("TRUNCATE monthly_read_publication, monthly_read_revision, monthly_read_draft, monthly_read_cover, book, site_admin, auth_user CASCADE");
    await pool.query("INSERT INTO auth_user (id, name, email) VALUES ($1, 'Cover test admin', 'cover-test@example.invalid')", [adminId]);
    await pool.query('INSERT INTO site_admin (singleton, "userId") VALUES (1, $1)', [adminId]);
    const coverA = await readyCover();
    const coverB = await readyCover();
    const coverOnly = await saveDraft(db, period, { expectedVersion: null, titleTr: "", titleEn: "", author: "", bandTr: "", bandEn: "", coverId: coverA }, adminId);
    assert.equal(coverOnly.coverId, coverA);
    const oldClient = await saveDraft(db, period, { expectedVersion: coverOnly.version, titleTr: "", titleEn: "", author: "", bandTr: "", bandEn: "", readingNumber: null }, adminId);
    assert.equal(oldClient.coverId, coverA, "an old request that omits coverId keeps the saved cover");
    await assert.rejects(publishDraft(db, period, { expectedVersion: oldClient.version }, coverA), { status: 422 });

    const completeFields = { titleTr: "Kitap A", titleEn: "Book A", author: "Yazar", bandTr: "Şerit", bandEn: "Band" };
    const textA = await saveDraft(db, period, { ...completeFields, expectedVersion: oldClient.version }, adminId);
    const receiptA = await publishDraft(db, period, { expectedVersion: textA.version }, coverA);
    assert.equal((await readPublishedRevision(db, receiptA.revisionId))?.coverId, coverA);
    assert.deepEqual(await publishDraft(db, period, { expectedVersion: textA.version }), receiptA, "same-version retries return the existing receipt without rechecking R2");

    const draftB = await saveDraft(db, period, { ...completeFields, expectedVersion: textA.version, coverId: coverB }, adminId);
    await assert.rejects(publishDraft(db, period, { expectedVersion: draftB.version }), { status: 503 });
    assert.equal((await readDraft(db, period))?.publication?.revisionId, receiptA.revisionId, "an unverified replacement leaves A published");
    const receiptB = await publishDraft(db, period, { expectedVersion: draftB.version }, coverB);
    assert.equal((await readPublishedRevision(db, receiptB.revisionId))?.coverId, coverB);
    assert.equal((await readPublishedRevision(db, receiptA.revisionId))?.coverId, coverA, "the historical snapshot keeps A");

    const oldDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await pool.query("UPDATE monthly_read_cover SET created_at = $1 WHERE id = $2", [oldDate, coverA]);
    assert.equal((await listRetirableCoverIds(db, { before: new Date(), limit: 20 })).includes(coverA), false, "draft and revision references prevent cleanup");
    assert.equal(await tombstoneUnreferencedCover(db, { coverId: coverA, before: new Date() }), false);
    await pool.query("UPDATE monthly_read_cover SET created_at = $1 WHERE id = $2", [oldDate, coverB]);
    await pool.query("UPDATE monthly_read_draft SET cover_id = NULL WHERE period = $1", ["2026-11-01"]);
    const retired = await listRetirableCoverIds(db, { before: new Date(), limit: 20 });
    assert.ok(!retired.includes(coverB), "a historical or active revision keeps the cover eligible for reads");
    assert.equal(await tombstoneUnreferencedCover(db, { coverId: coverB, before: new Date() }), false, "revision references prevent cleanup after the row lock");
    const unreferenced = await readyCover();
    await pool.query("UPDATE monthly_read_cover SET created_at = $1 WHERE id = $2", [oldDate, unreferenced]);
    assert.equal(await tombstoneUnreferencedCover(db, { coverId: unreferenced, before: new Date() }), true);
    assert.deepEqual(await listCoverTombstones(db, { limit: 20 }), [{ coverId: unreferenced, status: "deleting" }]);
    assert.equal(await markCoverDeleted(db, { coverId: unreferenced }), true);
    assert.deepEqual(await listCoverTombstones(db, { limit: 20 }), [{ coverId: unreferenced, status: "deleted" }], "deleted tombstones remain visible for late object reconciliation");

    const candidate = await readyCover();
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM monthly_read_cover WHERE id = $1 FOR UPDATE", [candidate]);
      await blocker.query("UPDATE monthly_read_draft SET cover_id = $1 WHERE period = $2", [candidate, "2026-11-01"]);
      const concurrentCleanup = tombstoneUnreferencedCover(db, { coverId: candidate, before: new Date(Date.now() + 1000) });
      await blocker.query("COMMIT");
      assert.equal(await concurrentCleanup, false, "cleanup rechecks a draft reference after it acquires the cover lock");
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }

    const reserve = () => createCoverUpload(db, { period, adminId, contentType: "image/png", byteLength: 512 });
    const [one, two] = await Promise.all([reserve(), reserve()]);
    const firstClaim = { coverId: one.coverId, period, adminId, leaseToken: crypto.randomUUID() };
    const secondClaim = { coverId: two.coverId, period, adminId, leaseToken: crypto.randomUUID() };
    assert.equal((await claimCoverProcessing(db, firstClaim)).status, "claimed");
    await assert.rejects(claimCoverProcessing(db, secondClaim), { status: 429 });
    await failCoverProcessing(db, { ...firstClaim, rejected: false });
    assert.equal(await completeCoverUpload(db, firstClaim), false, "a released processing lease cannot finalize a cover");
    assert.equal((await claimCoverProcessing(db, secondClaim)).status, "claimed");
    assert.equal(await completeCoverUpload(db, secondClaim), true);
    assert.equal((await claimCoverProcessing(db, secondClaim)).status, "ready", "finalization is idempotent");

    const { rows: [recent] } = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM monthly_read_cover WHERE created_at >= now() - interval '15 minutes'");
    const results = await Promise.allSettled(Array.from({ length: 12 }, reserve));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 10 - recent.count);
    for (const result of results) if (result.status === "rejected") assert.equal(result.reason.status, 429);
  } finally { await pool.end(); }
});
