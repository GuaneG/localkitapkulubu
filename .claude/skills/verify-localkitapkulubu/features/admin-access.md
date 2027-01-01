# Admin access

## Sub-features

- Sign-in, sign-out and the admin menu
- Refusal of anonymous, forged, expired and non-admin sessions, for pages and for the API
- Exact-origin check on writes
- Limit on failed sign-ins

## How to get to it (user POV)

Open `/admin/giris`, fill `E-posta` and `Parola`, press `Giriş yap`. `/admin` shows the heading `Ana menü` and the link `Ayın Kitabı’nı aç`. `Çıkış yap` is in the editor header.

## Driving it with Playwright

`e2e admin.spec`

- Use `getByLabel("Parola", { exact: true })`.
- API sign-in: `POST /api/auth/sign-in/email` with an `origin` header equal to the site URL.
- Expected refusals without a valid session: 401 from the API, redirect to `/admin/giris` for pages. For a signed-in non-admin: 403 from the API, and the page stays put with an alert containing `yönetici değil`. Private responses carry `no-store`.

## Gotchas

- Five failed sign-ins in 15 minutes lock the account and the IP with 429. `cleanup` and `launch` give a new database; waiting is the only other way out.
- No Playwright spec drives the sign-in limit. `test/integration/` is where to look for it.
- The apostrophe in `Ayın Kitabı’nı aç` is typographic (’).
