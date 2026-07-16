# FOLIO

**Drop a PDF. It becomes a book.**

Live: **https://foliopdf.vercel.app**

FOLIO turns any PDF into an interactive 3D book — a closed volume you can pick up
and turn in your hand, open with a click, and read with real page physics at a
locked 120fps (uncapped; 240Hz displays get 240).

![stack](https://img.shields.io/badge/three.js-0.185-black) ![stack](https://img.shields.io/badge/pdf.js-6.1-red) ![stack](https://img.shields.io/badge/vite-8-purple)

## Run it

```bash
npm install
npm run dev        # http://127.0.0.1:5599
```

`npm run build` produces a static site in `dist/` (deployed to Vercel).

Optional: put any PDF at `public/book.pdf` and the "open a book" button will
prefer it locally (that path is gitignored and never deployed — the public
build falls back to `public/classic.pdf`, a public-domain Alice in Wonderland
bound with a custom cover).

## Controls

| Input | Action |
|---|---|
| drag on the closed book | turn the book in your hand |
| click / ⏎ on the closed book | open it |
| drag a page | turn with physics (flick to commit) |
| ← → (Shift = ×10), Home/End | navigate |
| double-click / scroll | lean in to read (re-rasters at screen resolution) |
| `F` fullscreen · `0` reset zoom · `Esc` close | |
| `Ctrl+Shift+D` | debug panel (fps, category-filtered breadcrumbs) |

## How it works

- **pdf.js lives entirely in a Web Worker** (`src/pdf/pdf.worker.ts`): pages
  rasterise to OffscreenCanvas and transfer to the main thread as ImageBitmaps.
  The main thread never rasterises. Worker needs a custom `CanvasFactory`,
  `FilterFactory`, and an `ownerDocument.fonts` shim (`self.fonts`) or gradients
  crash and embedded fonts render as tofu.
- **Each sheet is a skinned plane on a 41-joint bone chain** (`src/engine/sheet.ts`):
  a travelling gaussian of bend distributes the turn angle across joints, so the
  page peels from the free edge and lays down at the spine — arc-length preserved,
  spring physics per sheet.
- **Virtualised book** (`src/engine/book.ts`): only ±16 spreads exist as meshes;
  the rest is a solid block with procedural fore-edge striations. An 800-page PDF
  costs the same per frame as a pamphlet. LRU texture eviction, deferred GPU
  uploads while pages are mid-turn, ImageBitmaps closed on dispose.
- **Document colour fidelity**: pages are ~70% self-lit, excluded from tone
  mapping, and live on their own lighting layer with neutral white lights
  calibrated so a resting page reproduces the raster exactly — the warm studio
  lighting shades only the curl, never the print.
- **Native-viewer crispness**: the visible spread re-rasters at its actual
  on-screen device-pixel size on every zoom/resize/spread change, so texels map
  1:1 to pixels. Leaning in re-rasters up to 4096px, with a 4-texture budget
  that demotes older spreads seamlessly.

## Verify

```bash
npm run dev &
node scripts/e2e.mjs     # full Playwright flow + screenshots into shots/
node scripts/fps.mjs     # real-GPU fps measurement (headed Chrome)
```

Sample PDFs are generated with headless Chrome from `scripts/sample-src.html`
(the field guide) and a Gutenberg HTML pipeline (the Alice edition).
