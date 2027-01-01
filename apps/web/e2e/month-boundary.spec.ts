import { expect, test, type APIRequestContext, type Browser } from "@playwright/test";
import { seedPastReads } from "./helpers/published-fixtures";

// The verification server moves its clock per request (x-verify-clock-offset), so these tests cross a real midnight
// in the running site. Months 2039-12 to 2040-03 belong to this file.
const ready = process.env.TEST_DATABASE_URL && process.env.VERIFY_CLOCK === "1";
const marker = `BOUNDARY-${Date.now()}`;
const published = ["2039-12", "2040-01", "2040-03"]; // 2040-02 stays unannounced; 2040 is a leap year.
const title = (period: string, locale: string) => `${marker} ${period} ${locale} title`;
const band = (period: string, locale: string) => `${marker} ${period} ${locale} band`;
const unannounced = { tr: "Bu ayın kitabı henüz açıklanmadı.", en: "This month's book has not been announced yet." };
const locales = ["tr", "en"] as const;

const istanbul = (local: string) => new Date(`${local}+03:00`).getTime();
const contextAt = (browser: Browser, time: number) => browser.newContext({ extraHTTPHeaders: { "x-verify-clock-offset": String(time - Date.now()) } });

async function signIn(request: APIRequestContext, origin: string) {
  const login = await request.post(`${origin}/api/auth/sign-in/email`, { headers: { origin }, data: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } });
  expect(login.status()).toBe(200);
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }, testInfo) => {
  if (!ready) return;
  await seedPastReads();
  const origin = testInfo.project.use.baseURL!;
  const admin = await browser.newContext();
  try {
    await signIn(admin.request, origin);
    for (const period of published) {
      const endpoint = `${origin}/api/admin/ayin-kitabi/${period}`;
      const current = await (await admin.request.get(endpoint)).json();
      const saved = await admin.request.put(endpoint, { headers: { origin }, data: {
        titleTr: title(period, "tr"), titleEn: title(period, "en"), author: "Boundary author", bandTr: band(period, "tr"), bandEn: band(period, "en"), expectedVersion: current?.version ?? null,
      } });
      expect(saved.status()).toBe(200);
      expect((await admin.request.post(`${endpoint}/yayin`, { headers: { origin }, data: { expectedVersion: (await saved.json()).version } })).status()).toBe(200);
    }
  } finally { await admin.close(); }
});

test("the year turns at Istanbul midnight for visitors without any admin action", async ({ browser, baseURL }, testInfo) => {
  test.skip(!ready, "Requires the verification server with a movable clock and its database.");
  const midnight = istanbul("2040-01-01T00:00:00");
  const warm = await contextAt(browser, midnight - 60_000);
  for (const locale of locales) expect((await warm.request.get(`${baseURL}/${locale}`)).status()).toBe(200);
  await warm.close();

  const start = midnight - 8000, realStart = Date.now();
  const serverTime = () => start + Date.now() - realStart;
  const visitor = await contextAt(browser, start);
  try {
    const pages = await Promise.all(locales.map(async (locale) => {
      const page = await visitor.newPage();
      await page.goto(`${baseURL}/${locale}`);
      await expect(page.locator(".read-band")).toContainText(band("2039-12", locale));
      await expect(page.locator('[data-read-date="2039-12-01"]')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`${locale}-before.png`), fullPage: true });
      return { locale, page };
    }));
    expect(serverTime(), "the December pages must load before midnight").toBeLessThan(midnight);

    // Every response that finished before midnight is December; every request sent after it is January.
    let before = 0, after = 0, firstAfter = Infinity;
    while (serverTime() < midnight + 3000) {
      await Promise.all(locales.flatMap((locale) => [false, true].map(async (rsc) => {
        const sent = serverTime();
        const response = await visitor.request.get(`${baseURL}/${locale}${rsc ? "?_rsc=boundary" : ""}`, { headers: rsc ? { RSC: "1" } : {} });
        const body = await response.text(), received = serverTime();
        expect(response.status()).toBe(200);
        expect(body).not.toContain(`${marker} 2040-03`);
        if (received < midnight) {
          before++;
          expect(body).toContain(band("2039-12", locale));
          expect(body).not.toContain(`${marker} 2040-01`);
        } else if (sent >= midnight) {
          after++; firstAfter = Math.min(firstAfter, received - midnight);
          expect(body).toContain(band("2040-01", locale));
          expect(body).toContain(title("2039-12", locale));
          expect(body).not.toContain(band("2039-12", locale));
        }
      })));
    }
    expect(before).toBeGreaterThan(0);
    expect(after).toBeGreaterThan(0);
    testInfo.annotations.push({ type: "boundary", description: `${before} responses before, ${after} after; first January response complete ${firstAfter} ms after midnight` });

    for (const { locale, page } of pages) {
      await page.reload();
      await expect(page.locator(".read-band")).toContainText(band("2040-01", locale));
      await expect(page.locator(".shelf-book").first()).toHaveAttribute("data-read-date", "2039-12-01");
      await expect(page.locator(".shelf-book").first()).toContainText(title("2039-12", locale));
      await expect(page.locator('[data-read-date="2039-12-01"]')).toHaveCount(1);
      await expect(page.locator('[data-read-date="2040-01-01"]')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`${locale}-after.png`), fullPage: true });
    }
  } finally { await visitor.close(); }
});

test("an unannounced month empties the band, and a leap February ends on the 29th", async ({ browser, baseURL }) => {
  test.skip(!ready, "Requires the verification server with a movable clock and its database.");
  const moments = [
    { at: "2040-01-31T23:59:00", current: "2040-01", newest: "2039-12-01" },
    { at: "2040-02-01T00:00:01", current: null, newest: "2040-01-01" },
    { at: "2040-02-29T23:59:00", current: null, newest: "2040-01-01" },
    { at: "2040-03-01T00:00:01", current: "2040-03", newest: "2040-01-01" },
  ];
  for (const { at, current, newest } of moments) {
    const visitor = await contextAt(browser, istanbul(at));
    try {
      for (const locale of locales) {
        const page = await visitor.newPage();
        const response = await page.goto(`${baseURL}/${locale}`);
        await expect(page.locator(".read-band"), `${at} ${locale}`).toContainText(current ? band(current, locale) : unannounced[locale]);
        await expect(page.locator(".shelf-book").first(), `${at} ${locale}`).toHaveAttribute("data-read-date", newest);
        if (current !== "2040-03") expect(await response!.text()).not.toContain(`${marker} 2040-03`);
      }
    } finally { await visitor.close(); }
  }
});

test("the admin editor opens on the new month from Istanbul midnight", async ({ browser, baseURL }) => {
  test.skip(!ready, "Requires the verification server with a movable clock and its database.");
  for (const [at, period] of [["2039-12-31T23:59:00", "2039-12"], ["2040-01-01T00:00:01", "2040-01"]]) {
    const admin = await contextAt(browser, istanbul(at));
    try {
      await signIn(admin.request, baseURL!);
      const page = await admin.newPage();
      await page.goto(`${baseURL}/admin/ayin-kitabi`);
      await expect(page.getByLabel("Okuma ayı"), at).toHaveValue(period);
      await expect(page.getByRole("textbox", { name: "Kitap adı — TR", exact: true })).toHaveValue(title(period, "tr"));
    } finally { await admin.close(); }
  }
});
