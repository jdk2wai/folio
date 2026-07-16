import './style.css'
import { log } from './ui/debug'
import { Stage } from './engine/stage'
import { Book } from './engine/book'
import { PdfEngine } from './pdf/pdfEngine'
import { Controls } from './input/controls'
import { Overlay } from './ui/overlay'

const canvas = document.getElementById('gl') as HTMLCanvasElement
const fileInput = document.getElementById('file-input') as HTMLInputElement

const stage = new Stage(canvas)
const book = new Book(stage)
const engine = new PdfEngine()
const overlay = new Overlay()
const controls = new Controls(stage, book, canvas)

const FIRST_BATCH = 4 // enough for the cover + first spread — get the reader in fast
let loadingBatch = 0
let loadingDone = 0
let reading = false
let opening = false
let openGen = 0 // bumps on every open/close; stale async work checks it and stands down

book.requestPage = (page, priority) => engine.request(page, priority)
book.retainPages = (wanted) => engine.retainOnly(wanted)

function countLoadingPage(): void {
  loadingDone++
  overlay.setProgress(Math.min(99, (loadingDone / Math.max(1, loadingBatch)) * 100))
  if (loadingDone >= loadingBatch) enterReading()
}

engine.onPage = (pageNum, bitmap) => {
  book.deliverPage(pageNum, bitmap)
  if (!reading) countLoadingPage()
}

engine.onError = (message, pageNum) => {
  if (pageNum != null) book.markPageFailed(pageNum)
  if (reading) {
    log('pdf', `page error (reading on): ${message}`)
  } else if (book.isOpen) {
    // one bad page must not sink the book — count it and keep loading
    log('pdf', `page error while loading: ${message}`)
    countLoadingPage()
  } else {
    opening = false
    overlay.setState('empty')
    overlay.toast(`could not read that pdf — ${message.slice(0, 80)}`)
  }
}

const READING_HINTS = '← → turn · drag a page · double-click or scroll to zoom · F fullscreen'
const PRESENT_HINTS = 'drag to turn the book in your hand · click or ⏎ to open'
let lastPresenting = false

book.onChange(() => {
  const { left, right } = book.visiblePages()
  const n = book.pageCount
  let text: string
  if (book.currentSpread === 0) text = `cover · ${n} pages`
  else if (left === null && right === null) text = 'the end'
  else if (right === null) text = `${left} · ${n} · end`
  else if (left === null) text = `${right} · ${n}`
  else text = `${left}–${right} · ${n}`
  overlay.setCounter(text)

  if (book.presenting !== lastPresenting) {
    lastPresenting = book.presenting
    overlay.setHints(book.presenting ? PRESENT_HINTS : READING_HINTS)
  }
})

async function openFile(file: File): Promise<void> {
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    overlay.toast('that is not a pdf')
    return
  }
  log('system', `opening "${file.name}"`)
  const gen = ++openGen
  reading = false
  opening = true
  loadingDone = 0
  book.close() // the old book must not race the new document's loader
  overlay.setState('loading')
  overlay.setProgress(0)
  try {
    const data = await file.arrayBuffer()
    if (gen !== openGen) return
    const meta = await engine.open(data)
    if (gen !== openGen) return
    overlay.setDoc((meta.title ?? file.name.replace(/\.pdf$/i, '')).slice(0, 80))
    loadingBatch = Math.min(FIRST_BATCH, meta.numPages)
    book.open(meta)
    await stage.renderer.compileAsync(stage.scene, stage.camera)
    log('gl', 'shaders compiled ahead of first turn')
  } catch (err) {
    if (gen !== openGen) return // superseded or intentionally closed — stay quiet
    log('system', `open failed: ${String(err)}`)
    opening = false
    overlay.setState('empty')
    overlay.toast('could not open that pdf')
  }
}

function enterReading(): void {
  if (reading) return
  reading = true
  opening = false
  overlay.setState('reading')
  if (book.presenting) {
    lastPresenting = true
    overlay.setHints(PRESENT_HINTS)
  }
}

function closeBook(): void {
  openGen++
  reading = false
  opening = false
  book.close()
  engine.destroy()
  overlay.setState('empty')
  overlay.setCounter('')
}

// ——— wiring ———

overlay.onBrowse = () => fileInput.click()
overlay.onClose = closeBook
overlay.onNext = () => book.next()
overlay.onPrev = () => book.prev()
overlay.onSample = async () => {
  overlay.setState('loading')
  overlay.setProgress(0)
  // local dev carries a licensed textbook (never deployed); the public build
  // falls through to a public-domain classic
  for (const url of ['/book.pdf', '/classic.pdf?v=2']) {
    try {
      const res = await fetch(url)
      if (!res.ok || !(res.headers.get('content-type') ?? '').includes('pdf')) continue
      const blob = await res.blob()
      await openFile(new File([blob], url.slice(1).split('?')[0], { type: 'application/pdf' }))
      return
    } catch {
      /* try the next candidate */
    }
  }
  overlay.setState('empty')
  overlay.toast('book unavailable')
  log('system', 'no sample book reachable')
}

controls.onInteract = () => overlay.hideHints()
// every settled zoom, spread change, or resize re-rasters the visible spread
// at its true on-screen pixel size — native-viewer crispness
controls.onLeanIn = () => book.fitSpread()
book.onChange(() => book.fitSpread())
let resizeTimer = 0
window.addEventListener('resize', () => {
  window.clearTimeout(resizeTimer)
  resizeTimer = window.setTimeout(() => book.fitSpread(), 450)
})

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && (book.isOpen || opening)) closeBook()
})

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0]
  if (file) void openFile(file)
  fileInput.value = ''
})

// drag & drop across the whole viewport
let dragDepth = 0
window.addEventListener('dragenter', (e) => {
  e.preventDefault()
  dragDepth++
  overlay.setDropHover(true)
})
window.addEventListener('dragleave', (e) => {
  e.preventDefault()
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) overlay.setDropHover(false)
})
window.addEventListener('dragover', (e) => e.preventDefault())
window.addEventListener('drop', (e) => {
  e.preventDefault()
  dragDepth = 0
  overlay.setDropHover(false)
  const file = e.dataTransfer?.files?.[0]
  if (file) void openFile(file)
})

// deep link: ?pdf=<url> for demos and E2E
const params = new URLSearchParams(location.search)
const pdfUrl = params.get('pdf')
if (pdfUrl) {
  void (async () => {
    try {
      const res = await fetch(pdfUrl)
      const blob = await res.blob()
      await openFile(new File([blob], pdfUrl.split('/').pop() ?? 'document.pdf', { type: 'application/pdf' }))
    } catch (err) {
      overlay.toast('could not fetch that pdf url')
      log('system', `?pdf= failed: ${String(err)}`)
    }
  })()
}

stage.start()
overlay.setState('empty')
log('system', 'folio ready')

// dev/debug hook — lets the debug panel and E2E interrogate live state
;(window as unknown as Record<string, unknown>).__folio = { book, stage, engine }
