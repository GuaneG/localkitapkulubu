# Ayın Kitabı: final check and publishing

## Sub-features

- Private final check of the saved version, in both languages
- Publish, refused when a required TR/EN field is empty (422) or the version is stale (409)
- Visitors keep the last published copy while a newer draft exists
- Home picks the current month by Istanbul time; future months stay hidden
- At Istanbul midnight on the 1st the band moves to the new month and the old book becomes the first on the shelf, with no admin action

## How to get to it (user POV)

In the editor, save, then press `Yayın öncesi son kontrol`. Check both languages, press `Yayınla`. The visitor result is `/tr` and `/en`.

## Driving it with Playwright

`e2e publication month-boundary`

The proof that matters is A/B: publish A, save B, and see A as an anonymous visitor in both languages; publish B, and see B. Keep admin and visitor in separate browser contexts. Check the HTML and the RSC response (`RSC: 1` header), since a draft can leak through either.

- After publishing: status `Yayınlandı`, and `Yayınla` becomes disabled
- Database result: `published_version` against `draft_version` in the run's `-db.json`

## Gotchas

- Only the current Istanbul month reaches the Home band. Publishing another month looks like a failure on `/tr`.
- The helper owns 1999-12. The specs own the current month, 2000-01 to 2000-12, 2001-04, 2028-11, 2032-04 to 2032-07, 2039-12 to 2040-03, 2088-04, 2090-01 and 2091-01. Use another month for a hand-driven check.
- Dev and production builds cache differently. A cache change is verified only after `launch --production`.
