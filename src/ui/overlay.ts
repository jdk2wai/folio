import { log } from './debug'

type UiState = 'empty' | 'loading' | 'reading'

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T

/** The DOM layer: three states, a counter, a toast — nothing that fights the canvas. */
export class Overlay {
  private states: Record<UiState, HTMLElement> = {
    empty: $('state-empty'),
    loading: $('state-loading'),
    reading: $('state-reading'),
  }
  private pctNum = $('pct-num')
  private loadStatus = $('load-status')
  private counter = $('counter')
  private hintsEl = $('hints')
  private docChip = $('doc-chip')
  private docName = $('doc-name')
  private dropRing = $('drop-ring')
  private toastEl = $('toast')
  private toastTimer = 0
  private hintTimer = 0

  onBrowse: () => void = () => {}
  onSample: () => void = () => {}
  onClose: () => void = () => {}
  onNext: () => void = () => {}
  onPrev: () => void = () => {}

  constructor() {
    $('browse').addEventListener('click', () => this.onBrowse())
    $('sample').addEventListener('click', () => this.onSample())
    $('close-book').addEventListener('click', () => this.onClose())
    $('next').addEventListener('click', () => this.onNext())
    $('prev').addEventListener('click', () => this.onPrev())
  }

  setState(state: UiState): void {
    for (const [name, el] of Object.entries(this.states)) {
      el.classList.toggle('hidden', name !== state)
    }
    this.docChip.classList.toggle('hidden', state === 'empty')
    if (state === 'reading') {
      this.states.reading.classList.remove('hide-hints')
      window.clearTimeout(this.hintTimer)
      this.hintTimer = window.setTimeout(() => this.hideHints(), 7000)
    }
    log('ui', `state → ${state}`)
  }

  hideHints(): void {
    this.states.reading.classList.add('hide-hints')
  }

  setProgress(pct: number): void {
    this.pctNum.textContent = String(Math.round(pct))
    this.loadStatus.textContent =
      pct < 30 ? 'READING DOCUMENT' : pct < 65 ? 'BINDING PAGES' : 'GILDING EDGES'
  }

  setDoc(title: string): void {
    this.docName.textContent = title
  }

  setCounter(text: string): void {
    this.counter.textContent = text
  }

  setHints(text: string): void {
    this.hintsEl.textContent = text
    this.states.reading.classList.remove('hide-hints')
    window.clearTimeout(this.hintTimer)
    this.hintTimer = window.setTimeout(() => this.hideHints(), 7000)
  }

  setDropHover(on: boolean): void {
    this.dropRing.classList.toggle('hidden', !on)
  }

  toast(message: string): void {
    this.toastEl.textContent = message
    this.toastEl.classList.remove('hidden')
    window.clearTimeout(this.toastTimer)
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.add('hidden'), 4200)
    log('ui', `toast: ${message}`)
  }
}
