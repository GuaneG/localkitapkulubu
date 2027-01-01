# Visitor site

## Sub-features

- Language choice: `/` opens English on a first visit, the chosen language is remembered, explicit `/tr` and `/en` win
- Home: the Read of the month band and the past-reads shelf with arrows
- Gallery: album, reloadable URL, keyboard lightbox
- Contact and newsletter forms: previews that send nothing
- Real 404 responses for removed and unknown pages
- Footer alignment and the narrow-screen menu

## How to get to it (user POV)

Open `/tr` or `/en`. Gallery is `/tr/galeri` and `/en/gallery`, contact is `/tr/iletisim` and `/en/contact`. "Switch to English" stays on the same page.

## Driving it with Playwright

`e2e site footer`

- Shelf arrows: button `Daha önce okunan kitapları göster` / `Show earlier reads`
- Lightbox: button `Fotoğrafı büyüt 1`, then ArrowRight and Escape; focus returns to the button
- Forms: label `E-posta`, button `Abone ol` or `Mesaj gönder`; the status says `e-posta gönderilmedi`

## Gotchas

- The shelf scrolls only with enough past books. `e2e site` seeds twelve (2000-01 to 2000-12) itself; in a hand-driven browser right after `launch` the shelf holds only the marker book, so run `e2e site` first.
- Check both languages. They share components but have separate routes and text.
- The PO approved the desktop design only. Passing narrow-screen tests does not mean the mobile design is approved.
