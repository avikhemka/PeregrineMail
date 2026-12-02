# Peregrine logo kit

## svg/
- `peregrine-mark-black.svg`, `peregrine-mark-white.svg` – cleaned master mark (wing included)
- `peregrine-mark-currentcolor.svg` – takes the colour of surrounding text (for use inside the app UI)

## png/
- `mark-transparent/{black,white}/` – full mark on transparent background, 64–4096 px tall
- `mark-on-background/` – black-on-white and white-on-black with breathing room, 512–2048 px tall

## app-icon/
All icons are centred on the **square body**, not the whole image; the wing sits in the margin.

- `svg/` – editable icon sources (macOS tile, full-bleed square, maskable) in light and dark
- `macos-{light,dark}/` – Apple Big Sur grid (824 px tile on a 1024 canvas), 16–1024 px PNGs + `Peregrine.icns`
- `tauri-{light,dark}/` – drop-in contents for `src-tauri/icons/` (32x32, 128x128, 128x128@2x, icon.png, icon.icns, icon.ico)
- `square-fullbleed-{light,dark}/` – no rounding, for platforms that apply their own mask
- `web-{light,dark}/` – favicon.ico/.svg/.png, apple-touch-icon, PWA 192/512 and maskable 512

Light = black mark on white. Dark = white mark on black.
