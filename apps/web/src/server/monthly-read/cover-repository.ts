import "server-only";
import { and, asc, eq, gt, gte, inArray, lt, notExists, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { monthlyReadCover, monthlyReadDraft, monthlyReadPublication, monthlyReadRevision, siteAdmin } from "../db/schema";
import { HttpError, parsePeriod, type CoverContentType } from "./contracts";

const uploadWindowMs = 15 * 60 * 1000;
const dailyWindowMs = 24 * 60 * 60 * 1000;
const uploadLifetimeMs = 30 * 60 * 1000;
const processingLeaseMs = 2 * 60 * 1000;

type CoverScope = { coverId: string; period: string; adminId: string };
type CoverTombstone = { coverId: string; status: "deleting" | "deleted" };

async function lockSiteAdmin(db: Database, adminId: string) {
  const [admin] = await db.select({ userId: siteAdmin.userId }).from(siteAdmin)
    .where(eq(siteAdmin.userId, adminId)).for("update");
  if (!admin) throw new HttpError(403, "Bu hesap yönetici değil.");
}

async function hasReferences(db: Database, coverId: string): Promise<boolean> {
  const [draft] = await db.select({ id: monthlyReadDraft.id }).from(monthlyReadDraft)
    .where(eq(monthlyReadDraft.coverId, coverId)).limit(1);
  if (draft) return true;
  const [revision] = await db.select({ id: monthlyReadRevision.id }).from(monthlyReadRevision)
    .where(eq(monthlyReadRevision.coverId, coverId)).limit(1);
  return Boolean(revision);
}

export async function createCoverUpload(db: Database, input: { period: string; adminId: string; contentType: CoverContentType; byteLength: number }): Promise<{ coverId: string; expiresAt: string }> {
  const period = parsePeriod(input.period);

  return db.transaction(async (tx) => {
    await lockSiteAdmin(tx as unknown as Database, input.adminId);
    const now = new Date();
    const [counts] = await tx.select({
      recent: sql<number>`count(*) FILTER (WHERE ${monthlyReadCover.createdAt} >= ${new Date(now.getTime() - uploadWindowMs)})::int`,
      daily: sql<number>`count(*) FILTER (WHERE ${monthlyReadCover.createdAt} >= ${new Date(now.getTime() - dailyWindowMs)})::int`,
    }).from(monthlyReadCover).where(eq(monthlyReadCover.adminId, input.adminId));
    if ((counts?.recent ?? 0) >= 10 || (counts?.daily ?? 0) >= 30) throw new HttpError(429, "Kısa sürede çok fazla kapak yükleme isteği. Daha sonra yeniden deneyin.");
    const [cover] = await tx.insert(monthlyReadCover).values({
      period, adminId: input.adminId, contentType: input.contentType, byteLength: input.byteLength,
      expiresAt: new Date(now.getTime() + uploadLifetimeMs),
    }).returning({ id: monthlyReadCover.id, expiresAt: monthlyReadCover.expiresAt });
    if (!cover) throw new Error("Cover upload slot was not created");
    return { coverId: cover.id, expiresAt: cover.expiresAt.toISOString() };
  });
}

export async function claimCoverProcessing(db: Database, input: CoverScope & { leaseToken: string }): Promise<{ status: "ready" } | { status: "claimed"; contentType: string; byteLength: number }> {
  const period = parsePeriod(input.period);
  return db.transaction(async (tx) => {
    await lockSiteAdmin(tx as unknown as Database, input.adminId);
    const [cover] = await tx.select().from(monthlyReadCover)
      .where(and(eq(monthlyReadCover.id, input.coverId), eq(monthlyReadCover.period, period), eq(monthlyReadCover.adminId, input.adminId)))
      .for("update");
    if (!cover) throw new HttpError(404, "Kapak yüklemesi bulunamadı.");
    if (cover.status === "ready") return { status: "ready" };
    const now = new Date();
    if (cover.leaseExpiresAt && cover.leaseExpiresAt > now) throw new HttpError(409, "Kapak hazırlanıyor. Biraz sonra yeniden deneyin.");
    if (cover.status !== "pending" || cover.expiresAt <= now || cover.attempts >= 3) throw new HttpError(410, "Bu kapak yüklemesi kapandı. Dosyayı yeniden seçin.");
    const [active] = await tx.select({ id: monthlyReadCover.id }).from(monthlyReadCover)
      .where(and(eq(monthlyReadCover.adminId, input.adminId), eq(monthlyReadCover.status, "pending"), gt(monthlyReadCover.leaseExpiresAt, now), sql`${monthlyReadCover.id} <> ${input.coverId}`)).limit(1);
    if (active) throw new HttpError(429, "Başka bir kapak hazırlanıyor. Tamamlanmasını bekleyin.");
    const [claimed] = await tx.update(monthlyReadCover).set({ leaseToken: input.leaseToken, leaseExpiresAt: new Date(now.getTime() + processingLeaseMs), attempts: cover.attempts + 1 })
      .where(eq(monthlyReadCover.id, cover.id)).returning({ contentType: monthlyReadCover.contentType, byteLength: monthlyReadCover.byteLength });
    if (!claimed) throw new Error("Cover processing claim disappeared");
    return { status: "claimed", contentType: claimed.contentType, byteLength: claimed.byteLength };
  });
}

export async function completeCoverUpload(db: Database, input: CoverScope & { leaseToken: string }): Promise<boolean> {
  const [cover] = await db.update(monthlyReadCover).set({ status: "ready", readyAt: new Date(), leaseToken: null, leaseExpiresAt: null })
    .where(and(eq(monthlyReadCover.id, input.coverId), eq(monthlyReadCover.period, parsePeriod(input.period)), eq(monthlyReadCover.adminId, input.adminId), eq(monthlyReadCover.status, "pending"), eq(monthlyReadCover.leaseToken, input.leaseToken), gt(monthlyReadCover.leaseExpiresAt, new Date())))
    .returning({ id: monthlyReadCover.id });
  return Boolean(cover);
}

export async function failCoverProcessing(db: Database, input: CoverScope & { leaseToken: string; rejected: boolean }): Promise<void> {
  await db.update(monthlyReadCover).set({
    status: input.rejected ? "rejected" : "pending", leaseToken: null, leaseExpiresAt: null,
  }).where(and(eq(monthlyReadCover.id, input.coverId), eq(monthlyReadCover.period, parsePeriod(input.period)), eq(monthlyReadCover.adminId, input.adminId), eq(monthlyReadCover.status, "pending"), eq(monthlyReadCover.leaseToken, input.leaseToken)));
}

export async function readReadyCoverForAdmin(db: Database, input: CoverScope): Promise<{ coverId: string; byteLength: number } | null> {
  const period = parsePeriod(input.period);
  const [cover] = await db.select({ id: monthlyReadCover.id, byteLength: monthlyReadCover.byteLength, createdAt: monthlyReadCover.createdAt })
    .from(monthlyReadCover).where(and(eq(monthlyReadCover.id, input.coverId), eq(monthlyReadCover.period, period), eq(monthlyReadCover.status, "ready")));
  if (!cover) return null;
  if (await hasReferences(db, cover.id)) return { coverId: cover.id, byteLength: cover.byteLength };
  const [owned] = await db.select({ id: monthlyReadCover.id }).from(monthlyReadCover)
    .where(and(eq(monthlyReadCover.id, cover.id), eq(monthlyReadCover.adminId, input.adminId), gte(monthlyReadCover.createdAt, new Date(Date.now() - dailyWindowMs))));
  return owned ? { coverId: cover.id, byteLength: cover.byteLength } : null;
}

export async function readPublishedCover(db: Database, input: { period: string; coverId: string; currentPeriod: string }): Promise<{ coverId: string; byteLength: number } | null> {
  const period = parsePeriod(input.period);
  if (period > parsePeriod(input.currentPeriod)) return null;
  const [cover] = await db.select({ id: monthlyReadCover.id, byteLength: monthlyReadCover.byteLength })
    .from(monthlyReadPublication)
    .innerJoin(monthlyReadRevision, and(eq(monthlyReadRevision.id, monthlyReadPublication.revisionId), eq(monthlyReadRevision.period, monthlyReadPublication.period)))
    .innerJoin(monthlyReadCover, and(eq(monthlyReadCover.id, monthlyReadRevision.coverId), eq(monthlyReadCover.period, monthlyReadRevision.period)))
    .where(and(eq(monthlyReadPublication.period, period), eq(monthlyReadRevision.coverId, input.coverId), eq(monthlyReadCover.status, "ready")))
    .limit(1);
  return cover ? { coverId: cover.id, byteLength: cover.byteLength } : null;
}

export async function listRetirableCoverIds(db: Database, input: { before: Date; limit: number; afterId?: string }): Promise<string[]> {
  const eligible = and(
    inArray(monthlyReadCover.status, ["pending", "ready", "rejected"]), lt(monthlyReadCover.createdAt, input.before),
    input.afterId ? gt(monthlyReadCover.id, input.afterId) : undefined,
    notExists(db.select({ id: monthlyReadDraft.id }).from(monthlyReadDraft).where(eq(monthlyReadDraft.coverId, monthlyReadCover.id))),
    notExists(db.select({ id: monthlyReadRevision.id }).from(monthlyReadRevision).where(eq(monthlyReadRevision.coverId, monthlyReadCover.id))),
  );
  const rows = await db.select({ id: monthlyReadCover.id }).from(monthlyReadCover).where(eligible).orderBy(asc(monthlyReadCover.id)).limit(input.limit);
  return rows.map((row) => row.id);
}

export async function tombstoneUnreferencedCover(db: Database, input: { coverId: string; before: Date }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [cover] = await tx.select({ id: monthlyReadCover.id, status: monthlyReadCover.status, createdAt: monthlyReadCover.createdAt })
      .from(monthlyReadCover).where(eq(monthlyReadCover.id, input.coverId)).for("update");
    if (!cover || !["pending", "ready", "rejected"].includes(cover.status) || cover.createdAt >= input.before) return false;
    if (await hasReferences(tx as unknown as Database, cover.id)) return false;
    const [tombstoned] = await tx.update(monthlyReadCover).set({ status: "deleting", leaseToken: null, leaseExpiresAt: null })
      .where(and(eq(monthlyReadCover.id, cover.id), inArray(monthlyReadCover.status, ["pending", "ready", "rejected"])))
      .returning({ id: monthlyReadCover.id });
    return Boolean(tombstoned);
  });
}

export async function listCoverTombstones(db: Database, input: { limit: number; afterId?: string }): Promise<CoverTombstone[]> {
  const rows = await db.select({ coverId: monthlyReadCover.id, status: monthlyReadCover.status }).from(monthlyReadCover)
    .where(and(inArray(monthlyReadCover.status, ["deleting", "deleted"]), input.afterId ? gt(monthlyReadCover.id, input.afterId) : undefined))
    .orderBy(asc(monthlyReadCover.id)).limit(input.limit);
  return rows.map((row) => ({ coverId: row.coverId, status: row.status as CoverTombstone["status"] }));
}

export async function markCoverDeleted(db: Database, input: { coverId: string }): Promise<boolean> {
  const [deleted] = await db.update(monthlyReadCover).set({ status: "deleted" })
    .where(and(eq(monthlyReadCover.id, input.coverId), eq(monthlyReadCover.status, "deleting")))
    .returning({ id: monthlyReadCover.id });
  return Boolean(deleted);
}
