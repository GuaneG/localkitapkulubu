import "server-only";
import { requireAdmin } from "../auth/require-admin";
import { getDb } from "../db/client";
import { HttpError, parseDraftInput, parsePublishInput, publicationIssues } from "./contracts";
import { getCoverStore } from "./cover-store";
import { publishDraft, readAdminDraft, readDraft, readDraftSummaries, saveAdminDraft as saveDraftWithSnapshot } from "./repository";

export async function getAdminDraft(headers: Headers, period: string) {
  await requireAdmin(headers);
  return readAdminDraft(getDb(), period);
}
export async function saveAdminDraft(headers: Headers, period: string, input: unknown) {
  const admin = await requireAdmin(headers);
  return saveDraftWithSnapshot(getDb(), period, parseDraftInput(input), admin.user.id);
}

export async function getAdminDrafts(headers: Headers) {
  await requireAdmin(headers);
  return readDraftSummaries(getDb());
}

export async function publishAdminDraft(headers: Headers, period: string, input: unknown) {
  await requireAdmin(headers);
  const value = parsePublishInput(input);
  const db = getDb();
  const draft = await readDraft(db, period);
  let verifiedCoverId: string | undefined;
  if (draft?.version === value.expectedVersion && draft.publication?.sourceVersion !== value.expectedVersion
    && draft.coverId && publicationIssues(draft).length === 0) {
    const coverId = draft.coverId;
    const available = await Promise.resolve().then(() => getCoverStore().hasCover(coverId)).catch(() => false);
    if (!available) throw new HttpError(503, "Kapak şu anda açılamıyor. Yayındaki içerik korundu. Yeniden deneyin.");
    verifiedCoverId = draft.coverId;
  }
  return publishDraft(db, period, value, verifiedCoverId);
}
