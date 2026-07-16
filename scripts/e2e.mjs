/**
 * FOLIO E2E: drive the app headfully-shaped (real chromium), capture retina
 * screenshots at every stage, and pull the debug breadcrumbs to self-verify.
 * Run: node scripts/e2e.mjs
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

const BASE = 'http://127.0.0.1:5599'
const OUT = 'shots'
mkdirSync(OUT, { recursive: true })

const logs = []
const errors = []

const browser = await chromium.launch({
  args: ['--force-color-profile=srgb', '--disable-lcd-text'],
})
const page = await browser.newPage({
  viewport: { width: 1600, height: 1000 },
  deviceScaleFactor: 2,
})
page.on('console', (m) => {
  const t = m.text()
  logs.push(t)
  if (m.type() === 'error') errors.push(t)
})
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))

const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` })
const sleep = (ms) => page.waitForTimeout(ms)

// 1 — empty state
await page.goto(BASE, { waitUntil: 'networkidle' })
await sleep(1400)
await shot('01-empty-state')

// 2 — load the sample via the visible button (real user path)
await page.getByTestId('sample-btn').click()
await page.waitForSelector('[data-testid="state-reading"]:not(.hidden)', { timeout: 30000 })
await sleep(400)
await shot('02-book-arrives')

// 3 — let the cover open + first textures land
await sleep(2600)
await shot('03-first-spread')

// 4 — a keyboard turn, caught mid-flight
await page.keyboard.press('ArrowRight')
await sleep(180)
await shot('04-mid-turn')
await sleep(1500)
await shot('05-settled-spread')

// 5 — cascade: three quick turns
await page.keyboard.press('ArrowRight')
await sleep(120)
await page.keyboard.press('ArrowRight')
await sleep(120)
await page.keyboard.press('ArrowRight')
await sleep(300)
await shot('06-cascade')
await sleep(2200)

// 6 — drag a page halfway and hold
const box = await page.locator('#gl').boundingBox()
const cx = box.x + box.width / 2
const cy = box.y + box.height / 2
await page.mouse.move(cx + 380, cy)
await page.mouse.down()
for (let i = 1; i <= 14; i++) {
  await page.mouse.move(cx + 380 - i * 38, cy + Math.sin(i / 4) * 18)
  await sleep(24)
}
await shot('07-drag-hold')
await page.mouse.up()
await sleep(1400)
await shot('08-after-drag')

// 7 — turn back
await page.keyboard.press('ArrowLeft')
await sleep(1600)
await shot('09-turn-back')

// 8 — zoom in
await page.mouse.move(cx, cy)
await page.mouse.wheel(0, -900)
await sleep(1200)
await shot('10-zoomed')
await page.keyboard.press('0')
await sleep(1000)

// 9 — end of book
await page.keyboard.press('End')
await sleep(2600)
await shot('11-back-cover')
await page.keyboard.press('Home')
await sleep(2600)

// 10 — debug panel + fps readout
await page.keyboard.press('Control+Shift+KeyD')
await sleep(1500)
await shot('12-debug-panel')
const fps = await page.getByTestId('debug-fps').textContent()

// 11 — drop-a-file path via the hidden input (upload correctness)
await page.keyboard.press('Control+Shift+KeyD')
await page.keyboard.press('Escape') // close book → empty
await sleep(900)
await shot('13-closed-back-to-empty')
await page.setInputFiles('[data-testid="drop-input"]', 'public/sample.pdf')
await page.waitForSelector('[data-testid="state-reading"]:not(.hidden)', { timeout: 30000 })
await sleep(2600)
await shot('14-reupload-via-input')

const counter = await page.getByTestId('page-counter').textContent()

console.log('=== E2E RESULT ===')
console.log('fps readout:', JSON.stringify(fps))
console.log('counter:', JSON.stringify(counter))
console.log('page errors:', errors.length ? errors : 'none')
const folioLogs = logs.filter((l) => l.startsWith('[folio:'))
console.log('breadcrumbs:', folioLogs.length)
console.log(folioLogs.slice(0, 60).join('\n'))

await browser.close()
process.exit(errors.length > 0 ? 1 : 0)
