# Ayın Kitabı: draft editor

## Sub-features

- One draft per month, listed under `Kayıtlı taslaklar`
- Shared fields (reading number, cover, author) and TR/EN tabs (book title, band text)
- Three preview sources: `Anlık önizleme`, `Son kayıt`, `Bu ayın yayını`
- Save, with refusal of an entirely empty draft (422)
- Unsaved-change warning; two-session conflict (409) and expired session keep the typed text

## How to get to it (user POV)

Sign in, press `Ayın Kitabı’nı aç`, pick `Okuma ayı`, press `Ayı aç`. Direct URL: `/admin/ayin-kitabi?ay=YYYY-MM`. `Taslağı kaydet` saves.

## Driving it with Playwright

`e2e admin-editor admin.spec`

- Text fields: `getByRole("textbox", { name: "Kitap adı — TR", exact: true })`; also `Şerit metni — TR`, both with `— EN`, and `Yazar`. The dash is an em dash.
- Select the `İngilizce` tab before filling an EN field.
- Live result: region `İçerik önizlemesi`
- Save: wait for the `PUT /api/admin/ayin-kitabi/<month>` response, then the status `kaydedildi`
- Errors: `getByRole("main").getByRole("alert")`. Next adds its own alert element outside `main`.

## Gotchas

- Reload after saving and check the value again. The form also shows text that never reached the database.
- Fields stay disabled until React is ready; wait for enabled instead of sleeping.
- Changing month with unsaved text opens a native confirm dialog. Register the dialog handler before the click.
- `Yayın öncesi son kontrol` is disabled while the form has unsaved changes. That is the intended behaviour.
