import { chromium } from 'playwright'
const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--use-angle=metal', '--window-position=40,40'] })
const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 2 })
await page.goto('http://127.0.0.1:5599/?pdf=/sample.pdf', { waitUntil: 'networkidle' })
await page.waitForSelector('[data-testid="state-reading"]:not(.hidden)', { timeout: 60000 })
await page.waitForTimeout(2000)
const measure = (label, ms) => page.evaluate(({ label, ms }) => new Promise(res => {
  let frames = 0, worst = 0, last = performance.now(); const t0 = last
  const loop = () => {
    const now = performance.now(); worst = Math.max(worst, now - last); last = now; frames++
    if (now - t0 < ms) requestAnimationFrame(loop); else res({ label, fps: +(frames / (ms/1000)).toFixed(1), worstMs: +worst.toFixed(1) })
  }
  requestAnimationFrame(loop)
}), { label, ms })
console.log(JSON.stringify(await measure('presenting (turntable)', 2000)))
await page.keyboard.press('Enter')
await page.waitForTimeout(2500)
console.log(JSON.stringify(await measure('reading idle', 2000)))
const p = measure('turning', 3000)
for (let i = 0; i < 6; i++) { await page.keyboard.press('ArrowRight'); await page.waitForTimeout(400) }
console.log(JSON.stringify(await p))
const box = await page.locator('#gl').boundingBox()
await page.mouse.dblclick(box.x + box.width/2, box.y + box.height/2)
await page.waitForTimeout(2500)
const p2 = measure('zoomed + turning sharp', 3000)
for (let i = 0; i < 5; i++) { await page.keyboard.press('ArrowRight'); await page.waitForTimeout(450) }
console.log(JSON.stringify(await p2))
await browser.close()
