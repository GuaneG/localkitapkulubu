# Ayın Kitabı: cover upload

## Sub-features

- Pick or drop a JPEG, PNG or WebP; signed upload straight from the browser to storage
- Server check and conversion to WebP, retry after a temporary failure, cancel, replace, remove
- Cover stays private until its draft is published, then is served from `/medya/ayin-kitabi/<month>/<id>`
- Same cover in the editor, final check, Home band and past-reads shelf

## How to get to it (user POV)

In the editor, `Kitap kapağı` → `Kapak seç`. Wait for `Kapak hazır. Taslak henüz kaydedilmedi.`, then `Taslağı kaydet`, final check, `Yayınla`.

## Driving it with Playwright

`e2e publication -g cover`

- File choice: start `page.waitForEvent("filechooser")`, then click `Kapak seç`
- Recovery: `Yeniden dene`, `Yüklemeden vazgeç`, `Kapağı kaldır`
- Saved state: `draft_cover` and `published_cover` in the run's `-db.json`

## Gotchas

- The fake R2 on 3101 lives only inside the cover test (`e2e/helpers/cover-storage.ts`). In a hand-driven browser every upload fails; add a step to the spec instead.
- Cover bytes live in that test's memory. After it ends, a published cover still has a database row but its image no longer loads.
- `Taslağı kaydet` is disabled while an upload is pending or failed.
- The fake accepts signed headers but does not check the signature. Real R2, its CORS rules and Linux Sharp remain staging checks.
