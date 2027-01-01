import "server-only";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { book, monthlyReadCover, monthlyReadDraft, monthlyReadPublication, monthlyReadRevision } from "../db/schema";
import { HttpError, isEmptyDraft, parseDraftInput, parsePeriod, parsePublishInput, publicationIssues, type AdminDraft, type Draft, type DraftFields, type DraftInput, type DraftSummary, type PublicationReceipt, type PublishedRevision, type PublishInput } from "./contracts";

const coverAttachLifetimeMs = 24 * 60 * 60 * 1000;

async function lockAttachableCover(db: Database, input: { coverId: string; period: string; adminId: string; currentCoverId: string | null }) {
  const [cover] = await db.select({ period: monthlyReadCover.period, adminId: monthlyReadCover.adminId, status: monthlyReadCover.status, createdAt: monthlyReadCover.createdAt })
    .from(monthlyReadCover).where(eq(monthlyReadCover.id, input.coverId)).for("update");
  if (!cover || cover.period !== input.period || cover.status !== "ready") {
    throw new HttpError(422, "Kapak bu ay için hazır değil. Yeniden seçip deneyin.");
  }
  if (cover.adminId !== input.adminId && input.currentCoverId !== input.coverId) throw new HttpError(403, "Bu kapağı kullanma yetkiniz yok.");
  if (input.currentCoverId !== input.coverId && cover.createdAt.getTime() < Date.now() - coverAttachLifetimeMs) {
    throw new HttpError(422, "Bu kapağın seçme süresi doldu. Dosyayı yeniden yükleyin.");
  }
}

export async function readDraft(db: Database, period: string): Promise<Draft | null> {
  const [row] = await db.select({
    period: monthlyReadDraft.period, titleTr: book.titleTr, titleEn: book.titleEn, author: book.author,
    bandTr: monthlyReadDraft.bandTr, bandEn: monthlyReadDraft.bandEn, readingNumber: monthlyReadDraft.readingNumber, coverId: monthlyReadDraft.coverId, version: monthlyReadDraft.version, updatedAt: monthlyReadDraft.updatedAt,
    receiptRevisionId: monthlyReadPublication.revisionId,
    revisionId: monthlyReadRevision.id, sourceVersion: monthlyReadRevision.sourceVersion, publishedAt: monthlyReadRevision.publishedAt,
  }).from(monthlyReadDraft)
    .innerJoin(book, eq(book.id, monthlyReadDraft.bookId))
    .leftJoin(monthlyReadPublication, eq(monthlyReadPublication.period, monthlyReadDraft.period))
    .leftJoin(monthlyReadRevision, and(eq(monthlyReadRevision.id, monthlyReadPublication.revisionId), eq(monthlyReadRevision.period, monthlyReadPublication.period)))
    .where(eq(monthlyReadDraft.period, parsePeriod(period)));
  if (row?.receiptRevisionId && (row.revisionId !== row.receiptRevisionId || row.sourceVersion === null || !row.publishedAt)) {
    throw new Error("Publication receipt snapshot is missing");
  }
  return row ? {
    titleTr: row.titleTr, titleEn: row.titleEn, author: row.author, bandTr: row.bandTr, bandEn: row.bandEn, readingNumber: row.readingNumber, coverId: row.coverId,
    period: row.period.slice(0, 7), version: row.version, updatedAt: row.updatedAt.toISOString(),
    publication: row.receiptRevisionId && row.sourceVersion !== null && row.publishedAt ? {
      revisionId: row.receiptRevisionId, sourceVersion: row.sourceVersion, publishedAt: row.publishedAt.toISOString(),
    } : null,
  } : null;
}

export async function readDraftSummaries(db: Database): Promise<DraftSummary[]> {
  const rows = await db.select({
    period: monthlyReadDraft.period, titleTr: book.titleTr, titleEn: book.titleEn, author: book.author,
    bandTr: monthlyReadDraft.bandTr, bandEn: monthlyReadDraft.bandEn, readingNumber: monthlyReadDraft.readingNumber, coverId: monthlyReadDraft.coverId,
    version: monthlyReadDraft.version, updatedAt: monthlyReadDraft.updatedAt,
    revisionId: monthlyReadRevision.id, sourceVersion: monthlyReadRevision.sourceVersion, publishedAt: monthlyReadRevision.publishedAt,
  }).from(monthlyReadDraft)
    .innerJoin(book, eq(book.id, monthlyReadDraft.bookId))
    .leftJoin(monthlyReadPublication, eq(monthlyReadPublication.period, monthlyReadDraft.period))
    .leftJoin(monthlyReadRevision, and(eq(monthlyReadRevision.id, monthlyReadPublication.revisionId), eq(monthlyReadRevision.period, monthlyReadPublication.period)))
    .orderBy(desc(monthlyReadDraft.period));
  return rows.map((row) => {
    const publication = row.revisionId && row.sourceVersion !== null && row.publishedAt ? {
      revisionId: row.revisionId, sourceVersion: row.sourceVersion, publishedAt: row.publishedAt.toISOString(),
    } : null;
    return {
      period: row.period.slice(0, 7), titleTr: row.titleTr, titleEn: row.titleEn,
      version: row.version, updatedAt: row.updatedAt.toISOString(), publication,
      isEmpty: isEmptyDraft({ titleTr: row.titleTr, titleEn: row.titleEn, author: row.author, bandTr: row.bandTr, bandEn: row.bandEn, readingNumber: row.readingNumber, coverId: row.coverId }),
    };
  });
}

async function withPublishedSnapshot(db: Database, draft: Draft): Promise<AdminDraft> {
  const published = draft.publication ? await readPublishedRevision(db, draft.publication.revisionId) : null;
  if (draft.publication && !published) throw new Error("Published revision missing for publication receipt");
  return { ...draft, published };
}

export async function readAdminDraft(db: Database, period: string): Promise<AdminDraft | null> {
  const draft = await readDraft(db, period);
  return draft ? withPublishedSnapshot(db, draft) : null;
}

export async function saveAdminDraft(db: Database, period: string, value: DraftInput, adminId?: string): Promise<AdminDraft> {
  return withPublishedSnapshot(db, await saveDraft(db, period, value, adminId));
}

export async function saveDraft(db: Database, period: string, value: DraftInput, adminId?: string): Promise<Draft> {
  const input = parseDraftInput(value);
  const month = parsePeriod(period);
  return db.transaction(async (tx) => {
    const titles = { titleTr: input.titleTr, titleEn: input.titleEn, author: input.author };
    if (input.expectedVersion === null) {
      if (input.coverId) {
        if (!adminId) throw new HttpError(403, "Bu kapağı kullanmak için yönetici girişi gerekli.");
        await lockAttachableCover(tx as unknown as Database, { coverId: input.coverId, period: month, adminId, currentCoverId: null });
      }
      const [createdBook] = await tx.insert(book).values(titles).returning({ id: book.id });
      const [created] = await tx.insert(monthlyReadDraft).values({ period: month, bookId: createdBook.id, bandTr: input.bandTr, bandEn: input.bandEn, readingNumber: input.readingNumber ?? null, coverId: input.coverId ?? null }).onConflictDoNothing({ target: monthlyReadDraft.period }).returning();
      if (!created) throw new HttpError(409, "Bu ay başka bir oturumda kaydedildi. Metniniz korundu.");
    } else {
      const [locked] = await tx.select({ id: monthlyReadDraft.id, version: monthlyReadDraft.version, readingNumber: monthlyReadDraft.readingNumber, coverId: monthlyReadDraft.coverId }).from(monthlyReadDraft)
        .where(eq(monthlyReadDraft.period, month)).for("update");
      if (!locked || locked.version !== input.expectedVersion) throw new HttpError(409, "Taslak başka bir oturumda değişti. Metniniz korundu.");
      const readingNumber = input.readingNumber === undefined ? locked.readingNumber : input.readingNumber;
      const coverId = input.coverId === undefined ? locked.coverId : input.coverId;
      if (isEmptyDraft({ ...input, readingNumber, coverId })) throw new HttpError(422, "En az bir içerik alanı doldurun.");
      if (coverId && coverId !== locked.coverId) {
        if (!adminId) throw new HttpError(403, "Bu kapağı kullanmak için yönetici girişi gerekli.");
        await lockAttachableCover(tx as unknown as Database, { coverId, period: month, adminId, currentCoverId: locked.coverId });
      }
      const updateFields = { bandTr: input.bandTr, bandEn: input.bandEn, version: sql`${monthlyReadDraft.version} + 1`, updatedAt: new Date(), ...(input.readingNumber === undefined ? {} : { readingNumber: input.readingNumber }), ...(input.coverId === undefined ? {} : { coverId: input.coverId }) };
      const [updated] = await tx.update(monthlyReadDraft).set(updateFields)
        .where(eq(monthlyReadDraft.id, locked.id)).returning({ bookId: monthlyReadDraft.bookId });
      if (!updated) throw new Error("Locked draft disappeared");
      await tx.update(book).set(titles).where(eq(book.id, updated.bookId));
    }
    const saved = await readDraft(tx as unknown as Database, period);
    if (!saved) throw new Error("Saved draft missing");
    return saved;
  });
}

export async function readPublishedReferences(db: Database, currentPeriod: string): Promise<Array<{ period: string; revisionId: string }>> {
  const rows = await db.select({ period: monthlyReadPublication.period, revisionId: monthlyReadPublication.revisionId })
    .from(monthlyReadPublication).where(lte(monthlyReadPublication.period, parsePeriod(currentPeriod))).orderBy(desc(monthlyReadPublication.period));
  return rows.map((row) => ({ period: row.period.slice(0, 7), revisionId: row.revisionId }));
}

export async function readPublishedRevision(db: Database, revisionId: string): Promise<PublishedRevision | null> {
  const [row] = await db.select().from(monthlyReadRevision).where(eq(monthlyReadRevision.id, revisionId));
  return row ? {
    id: row.id, period: row.period.slice(0, 7), sourceVersion: row.sourceVersion, coverId: row.coverId,
    titleTr: row.titleTr, titleEn: row.titleEn, author: row.author, bandTr: row.bandTr, bandEn: row.bandEn, readingNumber: row.readingNumber,
    publishedAt: row.publishedAt.toISOString(),
  } : null;
}

export async function publishDraft(db: Database, period: string, value: PublishInput, verifiedCoverId?: string): Promise<PublicationReceipt> {
  const input = parsePublishInput(value);
  const month = parsePeriod(period);
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: monthlyReadDraft.id, version: monthlyReadDraft.version, coverId: monthlyReadDraft.coverId }).from(monthlyReadDraft)
      .where(eq(monthlyReadDraft.period, month)).for("update");
    if (!locked) throw new HttpError(422, "Bu ay için kaydedilmiş bir taslak yok.");
    if (locked.version !== input.expectedVersion) throw new HttpError(409, "Taslak başka bir oturumda değişti. Yeniden yükleyip önizleyin.");

    const [fields] = await tx.select({ titleTr: book.titleTr, titleEn: book.titleEn, author: book.author, bandTr: monthlyReadDraft.bandTr, bandEn: monthlyReadDraft.bandEn, readingNumber: monthlyReadDraft.readingNumber, coverId: monthlyReadDraft.coverId })
      .from(monthlyReadDraft).innerJoin(book, eq(book.id, monthlyReadDraft.bookId)).where(eq(monthlyReadDraft.id, locked.id));
    if (!fields) throw new Error("Locked draft fields missing");
    const issues = publicationIssues(fields as DraftFields);
    if (issues.length) throw new HttpError(422, "Yayın için Türkçe ve İngilizce başlık, yazar ve şerit metni gereklidir.");

    const [existing] = await tx.select({ id: monthlyReadRevision.id, sourceVersion: monthlyReadRevision.sourceVersion, publishedAt: monthlyReadRevision.publishedAt })
      .from(monthlyReadRevision).where(and(eq(monthlyReadRevision.draftId, locked.id), eq(monthlyReadRevision.sourceVersion, locked.version)));
    if (existing) return { revisionId: existing.id, sourceVersion: existing.sourceVersion, publishedAt: existing.publishedAt.toISOString() };

    if (locked.coverId) {
      if (verifiedCoverId !== locked.coverId) throw new HttpError(503, "Kapak doğrulanamadı. Yayındaki içerik korundu; yeniden deneyin.");
      const [cover] = await tx.select({ status: monthlyReadCover.status }).from(monthlyReadCover)
        .where(and(eq(monthlyReadCover.id, locked.coverId), eq(monthlyReadCover.period, month))).for("update");
      if (cover?.status !== "ready") throw new HttpError(503, "Kapak doğrulanamadı. Yayındaki içerik korundu; yeniden deneyin.");
    }

    const [revision] = await tx.insert(monthlyReadRevision).values({ draftId: locked.id, period: month, sourceVersion: locked.version, ...fields })
      .returning({ id: monthlyReadRevision.id, sourceVersion: monthlyReadRevision.sourceVersion, publishedAt: monthlyReadRevision.publishedAt });
    if (!revision) throw new Error("Published revision missing after insert");
    await tx.insert(monthlyReadPublication).values({ period: month, revisionId: revision.id })
      .onConflictDoUpdate({ target: monthlyReadPublication.period, set: { revisionId: revision.id } });
    return { revisionId: revision.id, sourceVersion: revision.sourceVersion, publishedAt: revision.publishedAt.toISOString() };
  });
}
