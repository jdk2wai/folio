import type { LogCategory } from '../types'

interface LogRow {
  t: number
  cat: LogCategory
  msg: string
}

const CATEGORIES: LogCategory[] = ['pdf', 'book', 'gl', 'input', 'ui', 'system']
const MAX_ROWS = 500

/**
 * Always-on breadcrumb logger + Ctrl+Shift+D panel.
 * Mirrors every entry to console.log so headless runs can self-verify.
 */
class DebugPanel {
  private rows: LogRow[] = []
  private enabled = new Set<LogCategory>(CATEGORIES)
  private el = document.getElementById('debug') as HTMLElement
  private logEl = document.getElementById('debug-log') as HTMLElement
  private fpsEl = document.getElementById('debug-fps') as HTMLElement
  private glEl = document.getElementById('debug-gl') as HTMLElement
  private visible = false
  private t0 = performance.now()

  constructor() {
    const filters = document.getElementById('debug-filters') as HTMLElement
    for (const cat of CATEGORIES) {
      const chip = document.createElement('span')
      chip.className = 'chip on'
      chip.textContent = cat
      chip.dataset.testid = `debug-chip-${cat}`
      chip.addEventListener('click', () => {
        if (this.enabled.has(cat)) this.enabled.delete(cat)
        else this.enabled.add(cat)
        chip.classList.toggle('on')
        this.render()
      })
      filters.appendChild(chip)
    }
    document.getElementById('debug-copy')!.addEventListener('click', () => {
      navigator.clipboard.writeText(this.dump()).catch(() => {})
    })
    document.getElementById('debug-clear')!.addEventListener('click', () => {
      this.rows = []
      this.render()
    })
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyD') {
        e.preventDefault()
        this.toggle()
      }
    })
  }

  log(cat: LogCategory, msg: string): void {
    const t = performance.now() - this.t0
    this.rows.push({ t, cat, msg })
    if (this.rows.length > MAX_ROWS) this.rows.splice(0, this.rows.length - MAX_ROWS)
    console.log(`[folio:${cat}] ${msg}`)
    if (this.visible) this.render()
  }

  setFps(fps: number, low1: number, frameMs: number): void {
    if (!this.visible) return
    this.fpsEl.textContent = `${fps.toFixed(0)} fps · 1% ${low1.toFixed(0)} · ${frameMs.toFixed(2)}ms`
  }

  setGlInfo(info: string): void {
    this.glEl.textContent = info
  }

  toggle(): void {
    this.visible = !this.visible
    this.el.classList.toggle('hidden', !this.visible)
    if (this.visible) this.render()
    this.log('ui', `debug panel ${this.visible ? 'shown' : 'hidden'}`)
  }

  private dump(): string {
    return this.rows.map((r) => `${(r.t / 1000).toFixed(3)}s [${r.cat}] ${r.msg}`).join('\n')
  }

  private render(): void {
    const html = this.rows
      .filter((r) => this.enabled.has(r.cat))
      .slice(-220)
      .map(
        (r) =>
          `<span class="row"><span class="t">${(r.t / 1000).toFixed(2)}</span> <span class="cat">${r.cat}</span> ${escapeHtml(r.msg)}</span>`,
      )
      .join('')
    this.logEl.innerHTML = html
    this.logEl.scrollTop = this.logEl.scrollHeight
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export const debug = new DebugPanel()
export const log = (cat: LogCategory, msg: string): void => debug.log(cat, msg)
