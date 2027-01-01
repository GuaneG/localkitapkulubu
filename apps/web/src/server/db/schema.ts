import { sql } from "drizzle-orm";
import { boolean, check, date, foreignKey, index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export const user = pgTable("auth_user", {
  id: text().primaryKey(), name: text().notNull(), email: text().notNull().unique(), emailVerified: boolean().notNull().default(false), image: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
export const session = pgTable("auth_session", {
  id: text().primaryKey(), token: text().notNull().unique(), userId: text().notNull().references(() => user.id, { onDelete: "cascade" }),
  expiresAt: timestamp({ withTimezone: true }).notNull(), createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(), ipAddress: text(), userAgent: text(),
}, (t) => [index("session_user_idx").on(t.userId)]);
export const account = pgTable("auth_account", {
  id: text().primaryKey(), accountId: text().notNull(), providerId: text().notNull(), userId: text().notNull().references(() => user.id, { onDelete: "cascade" }),
  password: text(), accessToken: text(), refreshToken: text(), idToken: text(), scope: text(), accessTokenExpiresAt: timestamp({ withTimezone: true }), refreshTokenExpiresAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("account_user_idx").on(t.userId)]);
export const verification = pgTable("auth_verification", {
  id: text().primaryKey(), identifier: text().notNull(), value: text().notNull(), expiresAt: timestamp({ withTimezone: true }).notNull(), createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
export const siteAdmin = pgTable("site_admin", {
  singleton: integer().primaryKey().default(1), userId: text().notNull().unique().references(() => user.id, { onDelete: "restrict" }),
}, (t) => [check("single_admin", sql`${t.singleton} = 1`)]);
export const monthlyReadCover = pgTable("monthly_read_cover", {
  id: uuid().primaryKey().defaultRandom(), period: date().notNull(), adminId: text("admin_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  contentType: text("content_type").notNull(), byteLength: integer("byte_length").notNull(),
  status: text().notNull().default("pending"), createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  readyAt: timestamp("ready_at", { withTimezone: true }), leaseToken: text("lease_token"), leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }), attempts: integer().notNull().default(0),
}, (t) => [
  unique("monthly_read_cover_period_id_unique").on(t.period, t.id),
  index("monthly_read_cover_status_created_idx").on(t.status, t.createdAt, t.id),
  index("monthly_read_cover_admin_created_idx").on(t.adminId, t.createdAt),
  check("monthly_read_cover_period_first_day", sql`extract(day from ${t.period}) = 1`),
  check("monthly_read_cover_content_type", sql`${t.contentType} IN ('image/jpeg', 'image/png', 'image/webp')`),
  check("monthly_read_cover_byte_length", sql`${t.byteLength} BETWEEN 1 AND 10000000`),
  check("monthly_read_cover_status", sql`${t.status} IN ('pending', 'ready', 'rejected', 'deleting', 'deleted')`),
  check("monthly_read_cover_attempts", sql`${t.attempts} BETWEEN 0 AND 3`),
]);
export const book = pgTable("book", {
  id: uuid().primaryKey().defaultRandom(), titleTr: text("title_tr").notNull(), titleEn: text("title_en").notNull(), author: text().notNull(),
});
export const monthlyReadDraft = pgTable("monthly_read_draft", {
  id: uuid().primaryKey().defaultRandom(), period: date().notNull().unique(), bookId: uuid("book_id").notNull().references(() => book.id, { onDelete: "restrict" }),
  bandTr: text("band_tr").notNull(), bandEn: text("band_en").notNull(), readingNumber: integer("reading_number"), coverId: uuid("cover_id"), version: integer().notNull().default(1), updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "monthly_read_draft_cover_period_fk", columns: [t.period, t.coverId], foreignColumns: [monthlyReadCover.period, monthlyReadCover.id] }),
  check("period_first_day", sql`extract(day from ${t.period}) = 1`), check("positive_version", sql`${t.version} > 0`), check("monthly_read_draft_reading_number_positive", sql`${t.readingNumber} IS NULL OR ${t.readingNumber} > 0`),
]);
export const monthlyReadRevision = pgTable("monthly_read_revision", {
  id: uuid().primaryKey().defaultRandom(), draftId: uuid("draft_id").notNull().references(() => monthlyReadDraft.id, { onDelete: "restrict" }), period: date().notNull(),
  sourceVersion: integer("source_version").notNull(), titleTr: text("title_tr").notNull(), titleEn: text("title_en").notNull(), author: text().notNull(), coverId: uuid("cover_id"),
  bandTr: text("band_tr").notNull(), bandEn: text("band_en").notNull(), readingNumber: integer("reading_number"), publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("monthly_read_revision_draft_source_unique").on(t.draftId, t.sourceVersion),
  unique("monthly_read_revision_period_id_unique").on(t.period, t.id),
  foreignKey({ name: "monthly_read_revision_cover_period_fk", columns: [t.period, t.coverId], foreignColumns: [monthlyReadCover.period, monthlyReadCover.id] }),
  check("monthly_read_revision_period_first_day", sql`extract(day from ${t.period}) = 1`),
  check("monthly_read_revision_positive_source_version", sql`${t.sourceVersion} > 0`),
  check("monthly_read_revision_reading_number_positive", sql`${t.readingNumber} IS NULL OR ${t.readingNumber} > 0`),
]);
export const monthlyReadPublication = pgTable("monthly_read_publication", {
  period: date().primaryKey(), revisionId: uuid("revision_id").notNull(),
}, (t) => [
  check("monthly_read_publication_period_first_day", sql`extract(day from ${t.period}) = 1`),
  foreignKey({ name: "monthly_read_publication_revision_period_fk", columns: [t.period, t.revisionId], foreignColumns: [monthlyReadRevision.period, monthlyReadRevision.id] }),
]);
export const loginFailure = pgTable("login_failure", {
  id: uuid().primaryKey().defaultRandom(), key: text().notNull(), failedAt: timestamp("failed_at", { withTimezone: true }).notNull(),
}, (t) => [index("login_failure_window_idx").on(t.key, t.failedAt)]);
