import "server-only";
import { randomUUID } from "node:crypto";
import { requireAdmin } from "../auth/require-admin";
import { getDb } from "../db/client";
import { HttpError, isCoverContentType, parseCoverUpload, parsePeriod } from "./contracts";
import { claimCoverProcessing, completeCoverUpload, createCoverUpload, failCoverProcessing, readPublishedCover, readReadyCoverForAdmin } from "./cover-repository";
import { getCoverStore } from "./cover-store";
import { currentPeriod } from "./publication";

function coverKey(period: string, coverId: string) {
  parsePeriod(period);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(coverId)) throw new HttpError(404, "Kapak bulunamadı.");
  return { period, coverId };
}

export async function startAdminCoverUpload(headers: Headers, period: string, value: unknown) {
  const admin = await requireAdmin(headers);
  parsePeriod(period);
  const input = parseCoverUpload(value);
  const store = getCoverStore();
  const upload = await createCoverUpload(getDb(), { period, adminId: admin.user.id, ...input });
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const uploadUrl = await store.signUpload(upload.coverId, input.contentType, input.byteLength);
  return { coverId: upload.coverId, expiresAt, uploadUrl };
}

export async function completeAdminCoverUpload(headers: Headers, period: string, coverId: string) {
  const admin = await requireAdmin(headers);
  const claim = { ...coverKey(period, coverId), adminId: admin.user.id, leaseToken: randomUUID() };
  const store = getCoverStore();
  const db = getDb();
  const upload = await claimCoverProcessing(db, claim);
  if (upload.status === "ready") return { coverId };
  try {
    if (!await store.hasCover(coverId)) {
      const format = upload.contentType;
      if (!isCoverContentType(format)) throw new HttpError(422, "Kapak biçimi geçersiz. Dosyayı yeniden seçin.");
      const input = await store.readRaw(coverId, format, upload.byteLength);
      const { normalizeCover } = await import("./cover-image");
      await store.writeCover(coverId, await normalizeCover(input, format));
    }
    if (!await completeCoverUpload(db, claim)) throw new HttpError(409, "Kapak işlemi yenilendi. Yeniden deneyin.");
    return { coverId };
  } catch (error) {
    const rejected = error instanceof HttpError && (error.status === 422 || error.status === 413);
    await failCoverProcessing(db, { ...claim, rejected }).catch(() => { /* A terminated claim expires on its own. */ });
    throw error;
  }
}

export async function getAdminCover(headers: Headers, period: string, coverId: string) {
  const admin = await requireAdmin(headers);
  if (!await readReadyCoverForAdmin(getDb(), { ...coverKey(period, coverId), adminId: admin.user.id })) {
    throw new HttpError(404, "Kapak bulunamadı. Gerekirse kapağı yeniden seçin.");
  }
  return getCoverStore().readCover(coverId);
}

export async function isAdminCoverAvailable(headers: Headers, period: string, coverId: string) {
  try {
    const admin = await requireAdmin(headers);
    return !!await readReadyCoverForAdmin(getDb(), { ...coverKey(period, coverId), adminId: admin.user.id }) && await getCoverStore().hasCover(coverId);
  } catch { return false; }
}

export async function getPublicCover(period: string, coverId: string) {
  if (!await readPublishedCover(getDb(), { ...coverKey(period, coverId), currentPeriod: currentPeriod(new Date()) })) return null;
  return getCoverStore().readCover(coverId);
}

export function coverResponse(bytes: Buffer) {
  return new Response(new Uint8Array(bytes), { headers: {
    "Content-Type": "image/webp", "Content-Length": String(bytes.byteLength), "X-Content-Type-Options": "nosniff",
  } });
}
