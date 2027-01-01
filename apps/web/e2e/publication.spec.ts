import { expect, test, type BrowserContext } from "@playwright/test";
import { Pool } from "pg";
import sharp from "sharp";
import { coverStorage } from "./helpers/cover-storage";
import { seedPastReads } from "./helpers/published-fixtures";

test.describe.configure({ mode: "serial" });
test.beforeAll(seedPastReads);

test("an unpublished current month shows a placeholder while published future months stay hidden", async ({ browser, baseURL }) => {
  test.skip(!process.env.TEST_DATABASE_URL, "Requires the isolated acceptance database.");
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  const period = `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}-01`;
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const admin = await browser.newContext(), anon = await browser.newContext();
  const previous = (await pool.query("SELECT revision_id FROM monthly_read_publication WHERE period = $1", [period])).rows[0];
  try {
    const headers = { origin: baseURL! };
    expect((await admin.request.post(`${baseURL}/api/auth/sign-in/email`, { headers, data: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } })).status()).toBe(200);
    const endpoint = `${baseURL}/api/admin/ayin-kitabi/2091-01`;
    const current = await (await admin.request.get(endpoint)).json();
    const saved = await admin.request.put(endpoint, { headers, data: { titleTr: "FUTURE-PUBLISHED-TR", titleEn: "FUTURE-PUBLISHED-EN", author: "Future author", bandTr: "FUTURE-BAND-TR", bandEn: "FUTURE-BAND-EN", expectedVersion: current?.version ?? null } });
    expect(saved.status()).toBe(200);
    expect((await admin.request.post(`${endpoint}/yayin`, { headers, data: { expectedVersion: (await saved.json()).version } })).status()).toBe(200);
    await pool.query("DELETE FROM monthly_read_publication WHERE period = $1", [period]);
    for (const [locale, message] of [["tr", "Bu ayın kitabı henüz açıklanmadı."], ["en", "This month's book has not been announced yet."]]) {
      const page = await anon.newPage(); const response = await page.goto(`${baseURL}/${locale}`);
      await expect(page.locator(".read-band")).toContainText(message);
      await expect(page.locator(".read-band .book-cover")).toHaveCount(0);
      await expect(page.locator(".shelf-book")).not.toHaveCount(0);
      expect(await response!.text()).not.toContain("FUTURE-PUBLISHED");
      expect(await response!.text()).not.toContain("FUTURE-BAND");
      await page.close();
    }
  } finally {
    if (previous) await pool.query("INSERT INTO monthly_read_publication (period, revision_id) VALUES ($1, $2) ON CONFLICT (period) DO UPDATE SET revision_id = EXCLUDED.revision_id", [period, previous.revision_id]);
    await pool.end(); await admin.close(); await anon.close();
  }
});

test("real browser keeps cover drafts private until published, then publishes their removal", async ({ browser, baseURL }, testInfo) => {
  test.skip(!process.env.TEST_DATABASE_URL || process.env.COVER_ACCEPTANCE !== "1", "Requires the isolated acceptance DB and loopback S3 fixture.");
  test.setTimeout(120_000);
  const origin = baseURL!;
  const storage = await coverStorage(new URL(process.env.R2_ENDPOINT!), origin);
  const admin = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
  const anon = await browser.newContext();
  const page = await admin.newPage();
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  const period = `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}`;
  const endpoint = `${origin}/api/admin/ayin-kitabi/${period}`;
  const editor = `${origin}/admin/ayin-kitabi?ay=${period}`;
  const publicUrl = (id: string, month = period) => `/medya/ayin-kitabi/${month}/${id}`;
  const headers = { origin };
  const text = { titleTr: "Kıyı Defteri", titleEn: "Coast Notebook", author: "Örnek Yazar", bandTr: "Bu ay kıyıda geçen bir roman okuyoruz.", bandEn: "This month we are reading a novel set on the coast.", readingNumber: 38 };
  const png = (background: string) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="200" viewBox="0 0 144 200">
    <rect width="144" height="200" fill="${background}"/>
    <circle cx="103" cy="112" r="19" fill="#f2cb9b"/>
    <path d="M0 150 Q44 121 87 152 T144 153 V200 H0Z" fill="#d7b793"/>
    <path d="M0 166 Q28 151 66 179 T144 174 V200 H0Z" fill="#80afaa"/>
    <text x="15" y="32" font-size="18" font-family="serif" fill="#fff5e8">Kıyı Defteri</text>
    <text x="15" y="50" font-size="8" font-family="sans-serif" fill="#fff5e8">Örnek Yazar</text>
  </svg>`)).png().toBuffer();
  const imageA = await png("#27364d");
  const imageB = await png("#286663");
  const adminImage = page.locator(".read-band .book-cover img");

  async function privateBytes(id: string, monthEndpoint = endpoint) {
    const result = await admin.request.post(`${monthEndpoint}/kapak/${id}/gorsel`, { headers });
    expect(result.status()).toBe(200);
    expect(result.headers()["content-type"]).toContain("image/webp");
    expect(result.headers()["cache-control"]).toContain("private, no-store");
    return result.body();
  }

  async function expectPreview(bytes: Buffer) {
    await expect(adminImage).toHaveAttribute("src", /^blob:/);
    await expect.poll(async () => {
      const actual = await adminImage.evaluate(async (image: HTMLImageElement) => {
        if (image.naturalWidth !== 144) return [];
        try { return Array.from(new Uint8Array(await (await fetch(image.src)).arrayBuffer())); }
        catch { return []; } // Switching preview sources revokes the previous object URL.
      });
      return Buffer.from(actual).equals(bytes);
    }).toBe(true);
    expect(await adminImage.evaluate((image) => getComputedStyle(image).objectFit)).toBe("contain");
  }

  async function visitor(id: string | null, bytes?: Buffer, hiddenId?: string) {
    for (const locale of ["tr", "en"]) {
      const publicPage = await anon.newPage();
      try {
        const html = await publicPage.goto(`${origin}/${locale}`);
        expect(html!.status()).toBe(200);
        const rsc = await anon.request.get(`${origin}/${locale}?_rsc=cover-e2e`, { headers: { RSC: "1" } });
        expect(rsc.headers()["content-type"]).toContain("text/x-component");
        if (hiddenId) {
          expect((await html!.text()).includes(hiddenId)).toBe(false);
          expect((await rsc.text()).includes(hiddenId)).toBe(false);
        }
        const cover = publicPage.locator(".read-band .book-cover img");
        if (!id) {
          await expect(cover).toHaveCount(0);
          await expect(publicPage.locator(".read-band .book-cover")).toContainText(locale === "tr" ? "Kapak henüz eklenmedi" : "Cover coming soon");
          continue;
        }
        await expect(cover).toHaveAttribute("src", publicUrl(id));
        await expect.poll(() => cover.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(144);
        const result = await anon.request.get(`${origin}${publicUrl(id)}`);
        expect(result.status()).toBe(200);
        expect(result.headers()["netlify-cdn-cache-control"]).toContain("s-maxage=300");
        expect((await result.body()).equals(bytes!)).toBe(true);
      } finally { await publicPage.close(); }
    }
  }

  async function publish(version: number, publicationEndpoint = endpoint) {
    return admin.request.post(`${publicationEndpoint}/yayin`, { headers, data: { expectedVersion: version } });
  }

  async function saveFromEditor(saveEndpoint = endpoint) {
    const response = page.waitForResponse((item) => item.url() === saveEndpoint && item.request().method() === "PUT");
    await page.getByRole("button", { name: "Taslağı kaydet", exact: true }).click();
    const saved = await response;
    expect(saved.status()).toBe(200);
    return saved.json();
  }

  try {
    const claim = { contentType: "image/png", byteLength: imageA.byteLength };
    expect((await anon.request.post(`${endpoint}/kapak`, { headers, data: claim })).status()).toBe(401);
    expect((await admin.request.post(`${origin}/api/auth/sign-in/email`, { headers, data: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } })).status()).toBe(200);
    expect((await admin.request.post(`${endpoint}/kapak`, { headers: { origin: "https://example.invalid" }, data: claim })).status()).toBe(403);
    expect((await admin.request.post(`${endpoint}/kapak`, { headers, data: { ...claim, byteLength: 10_000_001 } })).status()).toBe(413);
    const existing = await (await admin.request.get(endpoint)).json();
    const base = await admin.request.put(endpoint, { headers, data: { ...text, coverId: null, expectedVersion: existing?.version ?? null } });
    expect(base.status()).toBe(200);

    await page.goto(editor);
    const chooser = page.getByRole("button", { name: "Kapak seç", exact: true });
    await expect(chooser).toBeEnabled();
    await chooser.focus();
    await expect(chooser).toBeFocused();
    const fileChooser = page.waitForEvent("filechooser");
    await chooser.press("Enter");
    await (await fileChooser).setFiles({ name: "coast-synthetic-a.png", mimeType: "image/png", buffer: imageA });
    await expect(page.getByText(/Kapak hazır/)).toBeVisible();
    const a = await saveFromEditor();
    const aBytes = await privateBytes(a.coverId);
    await page.goto(`${origin}/admin/ayin-kitabi/onizleme?ay=${period}&dil=tr`);
    await expectPreview(aBytes);
    await page.getByRole("button", { name: "Yayınla", exact: true }).click();
    await expect(page.locator("[data-published-version]")).toHaveAttribute("data-published-version", String(a.version));
    await visitor(a.coverId, aBytes);

    await page.goto(editor);
    storage.loseNextRawResponse();
    const transfer = await page.evaluateHandle((bytes) => {
      const value = new DataTransfer();
      value.items.add(new File([new Uint8Array(bytes)], "coast-synthetic-b.png", { type: "image/png" }));
      return value;
    }, [...imageB]);
    await page.getByText("Dosyayı buraya bırakın", { exact: false }).dispatchEvent("drop", { dataTransfer: transfer });
    await transfer.dispose();
    await expect(page.getByRole("button", { name: "Yeniden dene", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Taslağı kaydet", exact: true })).toBeDisabled();
    await expect(page.getByLabel("Yazar", { exact: true })).toHaveValue(text.author);
    storage.failNextCanonicalWrite();
    await page.getByRole("button", { name: "Yeniden dene", exact: true }).click();
    await expect(page.getByText(/İşlem tamamlanamadı/)).toBeVisible();
    await page.getByRole("button", { name: "Yeniden dene", exact: true }).click();
    await expect(page.getByText(/Kapak hazır/)).toBeVisible();
    const b = await saveFromEditor();
    const bBytes = await privateBytes(b.coverId);
    expect(bBytes.equals(aBytes)).toBe(false);
    expect(storage.preflights).toBeGreaterThanOrEqual(2);
    expect(storage.uploads).toEqual([
      { length: String(imageA.byteLength), type: "image/png", condition: "*", signed: "content-length;content-type;host;if-none-match" },
      ...Array.from({ length: 2 }, () => ({ length: String(imageB.byteLength), type: "image/png", condition: "*", signed: "content-length;content-type;host;if-none-match" })),
    ]);
    await page.reload();
    await expectPreview(bBytes);
    await page.getByRole("tab", { name: "Bu ayın yayını", exact: true }).click();
    await expectPreview(aBytes);
    await page.getByRole("tab", { name: "Son kayıt", exact: true }).click();
    await expectPreview(bBytes);
    await page.screenshot({ path: testInfo.outputPath("cover-editor.png"), fullPage: true });
    expect((await anon.request.post(`${endpoint}/kapak/${b.coverId}/gorsel`, { headers })).status()).toBe(401);
    expect((await anon.request.get(`${endpoint}/kapak/${b.coverId}/gorsel`)).status()).toBe(405);
    const hidden = await anon.request.get(`${origin}${publicUrl(b.coverId)}`);
    expect(hidden.status()).toBe(404);
    expect(hidden.headers()["cache-control"]).toBe("no-store");
    const optimized = await anon.request.get(`${origin}/_next/image?url=${encodeURIComponent(publicUrl(b.coverId))}&w=256&q=75`);
    expect(optimized.status()).toBe(400);
    await visitor(a.coverId, aBytes, b.coverId);

    storage.failNextHead();
    expect((await publish(b.version)).status()).toBe(503);
    await visitor(a.coverId, aBytes, b.coverId);
    for (const locale of ["tr", "en"]) {
      await page.goto(`${origin}/admin/ayin-kitabi/onizleme?ay=${period}&dil=${locale}`);
      await expectPreview(bBytes);
    }
    await page.getByRole("button", { name: "Yayınla", exact: true }).click();
    await expect(page.locator("[data-published-version]")).toHaveAttribute("data-published-version", String(b.version));
    await visitor(b.coverId, bBytes, a.coverId);
    expect((await anon.request.get(`${origin}${publicUrl(a.coverId)}`)).status()).toBe(404);
    storage.failNextHead();
    expect((await publish(b.version)).status()).toBe(200);
    expect((await publish(a.version)).status()).toBe(409);
    expect(storage.pendingHeadFailures).toBe(1);
    storage.clearHeadFailures();

    await page.goto(editor);
    await page.getByRole("button", { name: "Kapağı kaldır", exact: true }).click();
    await expect(adminImage).toHaveCount(0);
    const removed = await saveFromEditor();
    expect(removed.coverId).toBeNull();
    await visitor(b.coverId, bBytes);
    await page.goto(`${origin}/admin/ayin-kitabi/onizleme?ay=${period}&dil=tr`);
    await page.getByRole("button", { name: "Yayınla", exact: true }).click();
    await expect(page.locator("[data-published-version]")).toHaveAttribute("data-published-version", String(removed.version));
    await visitor(null, undefined, b.coverId);
    expect((await anon.request.get(`${origin}${publicUrl(b.coverId)}`)).status()).toBe(404);

    // A transport success with corrupt bytes must not create a saveable cover.
    await page.goto(editor);
    await page.locator('input[type="file"]').setInputFiles({ name: "invalid.png", mimeType: "image/png", buffer: Buffer.from("Invalid test bytes") });
    await expect(page.getByText(/Dosya içeriği seçilen/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Yeniden dene", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Yüklemeden vazgeç", exact: true }).click();
    await expect(page.getByRole("button", { name: "Taslağı kaydet", exact: true })).toBeEnabled();

    for (const month of ["2088-04", "2001-04"]) {
      const other = `${origin}/api/admin/ayin-kitabi/${month}`;
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${origin}/admin/ayin-kitabi?ay=${month}`);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.getByRole("spinbutton", { name: "Okuma numarası" }).fill("");
      await page.getByLabel("Yazar", { exact: true }).fill("");
      for (const [locale, suffix] of [["Türkçe", "TR"], ["İngilizce", "EN"]]) {
        await page.getByRole("tab", { name: locale, exact: true }).click();
        await page.getByLabel(`Kitap adı — ${suffix}`, { exact: true }).fill("");
        await page.getByLabel(`Şerit metni — ${suffix}`, { exact: true }).fill("");
      }
      await page.locator('input[type="file"]').setInputFiles({ name: "coast-synthetic.png", mimeType: "image/png", buffer: imageA });
      await expect(page.getByText(/Kapak hazır/)).toBeVisible();
      const coverOnly = await saveFromEditor(other);
      expect(coverOnly.titleTr).toBe("");
      expect((await publish(coverOnly.version, other)).status()).toBe(422);
      const full = await admin.request.put(other, { headers, data: { ...text, expectedVersion: coverOnly.version } });
      expect(full.status()).toBe(200);
      expect((await publish((await full.json()).version, other)).status()).toBe(200);
      const imageResponse = await anon.request.get(`${origin}${publicUrl(coverOnly.coverId, month)}`);
      if (month === "2088-04") {
        expect(imageResponse.status()).toBe(404);
        expect((await anon.request.get(`${origin}/tr`)).ok()).toBe(true);
      } else {
        expect(imageResponse.status()).toBe(200);
        const shelf = await anon.newPage();
        await shelf.goto(`${origin}/en`);
        await expect(shelf.locator(`.shelf-book[data-read-date="${month}-01"] img`)).toHaveAttribute("src", publicUrl(coverOnly.coverId, month));
        await shelf.close();
      }
    }
  } finally { await page.close(); await admin.close(); await anon.close(); await storage.close(); }
});

test("publication checks admin/origin, bilingual fields and the previewed saved version", async ({ browser, request, baseURL }) => {
  test.skip(!process.env.TEST_DATABASE_URL, "Requires the isolated acceptance database.");
  const endpoint = "/api/admin/ayin-kitabi/2090-01";
  const headers = { origin: baseURL! };
  expect((await request.post(`${endpoint}/yayin`, { headers, data: { expectedVersion: 1 } })).status()).toBe(401);
  const admin = await browser.newContext();
  try {
    expect((await admin.request.post(`${baseURL}/api/auth/sign-in/email`, { headers, data: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } })).status()).toBe(200);
    expect((await admin.request.post(`${baseURL}${endpoint}/yayin`, { headers: { origin: "https://untrusted.example" }, data: { expectedVersion: 1 } })).status()).toBe(403);
    const initial = await (await admin.request.get(`${baseURL}${endpoint}`)).json();
    const incomplete = { titleTr: "Türkçe", titleEn: "", author: "Yazar", bandTr: "Türkçe şerit", bandEn: " " };
    const saved = await (await admin.request.put(`${baseURL}${endpoint}`, { headers, data: { ...incomplete, expectedVersion: initial?.version ?? null } })).json();
    const blocked = await admin.request.post(`${baseURL}${endpoint}/yayin`, { headers, data: { expectedVersion: saved.version } });
    expect(blocked.status()).toBe(422); expect(blocked.headers()["cache-control"]).toContain("no-store");
    const page = await admin.newPage();
    await page.goto(`${baseURL}/admin/ayin-kitabi/onizleme?ay=2090-01`);
    await expect(page.getByRole("heading", { name: "Read of the month", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Yayınla", exact: true })).toBeDisabled();
    const complete = { ...incomplete, titleEn: "English", bandEn: "English band" };
    const next = await (await admin.request.put(`${baseURL}${endpoint}`, { headers, data: { ...complete, expectedVersion: saved.version } })).json();
    await page.reload(); await expect(page.getByRole("button", { name: "Yayınla", exact: true })).toBeEnabled();
    expect((await admin.request.put(`${baseURL}${endpoint}`, { headers, data: { ...complete, bandTr: "Yeni kayıt", expectedVersion: next.version } })).status()).toBe(200);
    await page.getByRole("button", { name: "Yayınla", exact: true }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("başka bir oturumda değişti");
    expect((await admin.request.post(`${baseURL}${endpoint}/yayin`, { headers, data: { expectedVersion: next.version, titleTr: "forged" } })).status()).toBe(400);
  } finally { await admin.close(); }
});

test("saved B survives reload while anonymous TR/EN keep A until B is published", async ({ browser, baseURL }, testInfo) => {
  test.skip(!process.env.TEST_DATABASE_URL, "Requires the separate publication acceptance database and test admin.");
  test.setTimeout(120_000);
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  const period = `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}`;
  const marker = `PUBLICATION-${Date.now()}`;
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const admin = await browser.newContext();
  const page = await admin.newPage();
  const api = `/api/admin/ayin-kitabi/${period}`;
  const preview = `/admin/ayin-kitabi/onizleme?ay=${period}&dil=tr`;
  let previewStyle: { transform: string; spine: string };
  const fields = (name: string) => ({ readingNumber: name === "A" ? 38 : 39, titleTr: `${marker} ${name} TR title`, titleEn: `${marker} ${name} EN title`, author: `${marker} ${name} author`, bandTr: `${marker} ${name} TR band`, bandEn: `${marker} ${name} EN band` });
  async function fill(values: ReturnType<typeof fields>) {
    await expect(page.getByLabel("Okuma numarası", { exact: true })).toHaveCount(1);
    await page.getByLabel("Okuma numarası", { exact: true }).fill(String(values.readingNumber));
    for (const [label, value] of [["Kitap adı — TR", values.titleTr], ["Kitap adı — EN", values.titleEn], ["Yazar", values.author], ["Şerit metni — TR", values.bandTr], ["Şerit metni — EN", values.bandEn]]) {
      if (label.endsWith("TR") || label.endsWith("EN")) await page.getByRole("tab", { name: label.endsWith("TR") ? "Türkçe" : "İngilizce", exact: true }).click();
      await page.getByRole("textbox", { name: label, exact: true }).fill(value);
    }
    for (const language of ["Türkçe", "İngilizce"]) {
      await page.getByRole("tab", { name: language, exact: true }).click();
      await expect(page.getByRole("region", { name: "İçerik önizlemesi" }).getByRole("heading", { name: `Read of the month #${values.readingNumber}`, exact: true })).toBeVisible();
    }
    const saved = page.waitForResponse((r) => r.url().endsWith(api) && r.request().method() === "PUT");
    await page.getByRole("button", { name: "Taslağı kaydet", exact: true }).click();
    const response = await saved; expect(response.status()).toBe(200);
    await expect(page.getByRole("status")).toContainText("kaydedildi");
    return response.json();
  }
  async function publicVersion(values: ReturnType<typeof fields>, absent: string) {
    const anon: BrowserContext = await browser.newContext();
    try {
      expect(await anon.cookies()).toEqual([]);
      for (const locale of ["tr", "en"] as const) {
        const visitor = await anon.newPage();
        const response = await visitor.goto(`${baseURL}/${locale}`);
        expect(response?.status()).toBe(200);
        expect(response?.headers()["cache-control"]).toContain("no-store");
        await expect(visitor.locator(".read-band").getByRole("heading", { name: `Read of the month #${values.readingNumber}`, exact: true })).toBeVisible();
        await expect(visitor.locator(".read-band")).toContainText(locale === "tr" ? values.bandTr : values.bandEn);
        await expect(visitor.locator(".read-band")).toContainText(locale === "tr" ? values.titleTr : values.titleEn);
        const publicStyle = await visitor.locator(".read-band .book-cover").locator("..").evaluate((element) => ({ transform: getComputedStyle(element).transform, spine: getComputedStyle(element, "::before").content }));
        expect(publicStyle).toEqual(previewStyle);
        expect(await response!.text()).not.toContain(absent);
        const rsc = await anon.request.get(`${baseURL}/${locale}?_rsc=publication`, { headers: { RSC: "1" } });
        expect(rsc.status()).toBe(200);
        expect(rsc.headers()["content-type"]).toContain("text/x-component");
        expect(rsc.headers()["cache-control"]).toContain("no-store");
        const payload = await rsc.text();
        expect(payload).toContain(locale === "tr" ? values.bandTr : values.bandEn);
        expect(payload).not.toContain(absent);
        await visitor.close();
      }
    } finally { await anon.close(); }
  }
  try {
    const login = await admin.request.post(`${baseURL}/api/auth/sign-in/email`, { headers: { origin: baseURL! }, data: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } });
    expect(login.status()).toBe(200);
    await page.goto(`${baseURL}/admin/ayin-kitabi?ay=${period}`);
    const a = fields("A"); const b = fields("B");
    const savedA = await fill(a);
    await page.goto(`${baseURL}${preview}`);
    await expect(page.getByRole("heading", { name: "Read of the month #38", exact: true })).toBeVisible();
    previewStyle = await page.locator(".read-band .book-cover").locator("..").evaluate((element) => ({ transform: getComputedStyle(element).transform, spine: getComputedStyle(element, "::before").content }));
    const publishA = page.waitForResponse((r) => r.url().endsWith(`${api}/yayin`) && r.request().method() === "POST");
    await page.getByRole("button", { name: "Yayınla", exact: true }).click();
    const publishedA = await publishA; expect(publishedA.status()).toBe(200);
    const receiptA = await publishedA.json();
    await expect(page.getByRole("status")).toContainText("Yayınlandı");
    await publicVersion(a, `${marker} B`);

    // Invalid values cannot change the persisted draft or published revision.
    for (const readingNumber of [0, -1, 1.5, 2147483648, "38", true, [], {}]) {
      const invalid = await admin.request.put(`${baseURL}${api}`, { headers: { origin: baseURL! }, data: { ...a, readingNumber, expectedVersion: savedA.version } });
      expect(invalid.status()).toBe(400);
    }
    await page.goto(`${baseURL}/admin/ayin-kitabi?ay=${period}`);
    for (const invalid of ["0", "-1", "1.5"]) {
      await page.getByLabel("Okuma numarası", { exact: true }).fill(invalid);
      await page.getByRole("button", { name: "Taslağı kaydet", exact: true }).click();
      expect(await page.getByLabel("Okuma numarası", { exact: true }).evaluate((node: HTMLInputElement) => node.validity.valid)).toBe(false);
      const current = await (await admin.request.get(`${baseURL}${api}`)).json();
      expect(current.version).toBe(savedA.version); expect(current.readingNumber).toBe(38);
    }
    const savedB = await fill(b);
    await page.reload();
    await expect(page.getByLabel("Okuma numarası", { exact: true })).toHaveValue("39");
    for (const [label, value] of [["Kitap adı — TR", b.titleTr], ["Kitap adı — EN", b.titleEn], ["Yazar", b.author], ["Şerit metni — TR", b.bandTr], ["Şerit metni — EN", b.bandEn]]) {
      if (label.endsWith("TR") || label.endsWith("EN")) await page.getByRole("tab", { name: label.endsWith("TR") ? "Türkçe" : "İngilizce", exact: true }).click();
      await expect(page.getByRole("textbox", { name: label, exact: true })).toHaveValue(value);
    }
    await expect(page.locator("[data-saved-version]")).toHaveAttribute("data-saved-version", String(savedB.version));
    const persisted = await admin.request.get(`${baseURL}${api}`); const persistedDraft = await persisted.json();
    expect(persistedDraft.version).toBe(savedB.version); expect(persistedDraft.readingNumber).toBe(39);
    expect(persistedDraft.published.readingNumber).toBe(38);
    await page.getByRole("tab", { name: "Bu ayın yayını", exact: true }).click();
    await expect(page.getByRole("region", { name: "İçerik önizlemesi" })).toContainText(a.bandEn);
    await expect(page.getByRole("region", { name: "İçerik önizlemesi" }).getByRole("heading", { name: "Read of the month #38", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "İçerik önizlemesi" })).not.toContainText(`${marker} B`);
    await page.getByRole("tab", { name: "Son kayıt", exact: true }).click();
    await expect(page.getByRole("region", { name: "İçerik önizlemesi" })).toContainText(b.bandEn);
    for (const locale of ["tr", "en"] as const) {
      await page.goto(`${baseURL}/admin/ayin-kitabi/onizleme?ay=${period}&dil=${locale}`);
      await expect(page.locator(".read-band")).toContainText(locale === "tr" ? b.bandTr : b.bandEn);
      await expect(page.getByRole("heading", { name: "Read of the month #39", exact: true })).toBeVisible();
    }
    await publicVersion(a, `${marker} B`);
    const stale = await admin.request.post(`${baseURL}${api}/yayin`, { headers: { origin: baseURL! }, data: { expectedVersion: savedA.version } });
    expect(stale.status()).toBe(409);

    // Let the real request commit, then drop only its response to the browser.
    let receiptB: { revisionId: string; sourceVersion: number } | undefined;
    await page.route(`**${api}/yayin`, async (route) => {
      const response = await route.fetch(); expect(response.status()).toBe(200);
      receiptB = await response.json(); await route.abort("connectionfailed");
    });
    await page.getByRole("button", { name: "Yayınla", exact: true }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Sonuç doğrulanamadı");
    await page.unroute(`**${api}/yayin`);
    await publicVersion(b, `${marker} A`);
    await page.reload();
    await expect(page.locator("[data-published-version]")).toHaveAttribute("data-published-version", String(savedB.version));
    const repeated = await Promise.all([0, 1].map(() => admin.request.post(`${baseURL}${api}/yayin`, { headers: { origin: baseURL! }, data: { expectedVersion: savedB.version } })));
    for (const response of repeated) { expect(response.status()).toBe(200); expect((await response.json()).revisionId).toBe(receiptB?.revisionId); }
    expect(receiptB?.revisionId).not.toBe(receiptA.revisionId);
    expect((await pool.query("SELECT count(*)::int AS count FROM monthly_read_revision WHERE period = $1 AND source_version = $2", [`${period}-01`, savedB.version])).rows[0].count).toBe(1);
    const oldRetry = await admin.request.post(`${baseURL}${api}/yayin`, { headers: { origin: baseURL! }, data: { expectedVersion: savedA.version } }); expect(oldRetry.status()).toBe(409);
    await publicVersion(b, `${marker} A`);
    await page.screenshot({ path: testInfo.outputPath("published-preview.png"), fullPage: true });
  } finally { await page.close(); await admin.close(); await pool.end(); }
});
