/**
 * The rasteriser worker: all of pdf.js lives here. Pages render into
 * OffscreenCanvases and travel back to the main thread as transferred
 * ImageBitmaps — the UI thread never pays for rasterisation.
 *
 * Bitmaps are composited onto a book-aspect paper background (letterboxed)
 * and pre-flipped vertically so the GPU can sample them with flipY = false.
 */
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist'
import type { PDFDocumentProxy, PDFDocumentLoadingTask } from 'pdfjs-dist'
import PdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker'
import type { WorkerRequest, WorkerResponse } from '../types'

GlobalWorkerOptions.workerPort = new PdfjsWorker() as unknown as Worker

/**
 * pdf.js's default DOMFilterFactory builds SVG filters with `document`, which
 * does not exist in a worker — pages using transfer maps / soft-mask filters
 * would crash. This factory opts out of those filters (ctx.filter = 'none'):
 * a slight fidelity loss on exotic pages instead of a dead page.
 */
/**
 * The document-level canvas factory defaults to DOMCanvasFactory even inside
 * a worker, so gradient/shading patterns crash on `document.createElement`.
 * This mirrors BaseCanvasFactory's contract on OffscreenCanvas.
 */
class WorkerCanvasFactory {
  private enableHWA: boolean
  constructor({ enableHWA = false }: { enableHWA?: boolean } = {}) {
    this.enableHWA = enableHWA
  }
  create(width: number, height: number) {
    if (width <= 0 || height <= 0) throw new Error('Invalid canvas size')
    const canvas = new OffscreenCanvas(width, height)
    return {
      canvas,
      context: canvas.getContext('2d', { willReadFrequently: !this.enableHWA }),
    }
  }
  reset(cc: { canvas: OffscreenCanvas | null }, width: number, height: number) {
    if (!cc.canvas) throw new Error('Canvas is not specified')
    if (width <= 0 || height <= 0) throw new Error('Invalid canvas size')
    cc.canvas.width = width
    cc.canvas.height = height
  }
  destroy(cc: { canvas: OffscreenCanvas | null; context: unknown }) {
    if (!cc.canvas) throw new Error('Canvas is not specified')
    cc.canvas.width = cc.canvas.height = 0
    cc.canvas = null
    cc.context = null
  }
  _createCanvas(width: number, height: number): OffscreenCanvas {
    return new OffscreenCanvas(width, height)
  }
}

class WorkerFilterFactory {
  addFilter(): string {
    return 'none'
  }
  addHCMFilter(): string {
    return 'none'
  }
  addAlphaFilter(): string {
    return 'none'
  }
  addLuminosityFilter(): string {
    return 'none'
  }
  addKnockoutFilter(): string {
    return 'none'
  }
  addHighlightHCMFilter(): string {
    return 'none'
  }
  addSelectionHCMFilter(): string {
    return 'none'
  }
  addSelectionFilter(): string {
    return 'none'
  }
  createSelectionStyle(): null {
    return null
  }
  destroy(): void {}
}

let loadingTask: PDFDocumentLoadingTask | null = null
let doc: PDFDocumentProxy | null = null
let bookAspect = 0.75

const post = (msg: WorkerResponse, transfer: Transferable[] = []): void =>
  (self as unknown as Worker).postMessage(msg, transfer)

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data
  try {
    if (msg.type === 'load') {
      await destroyDoc()
      // Embedded fonts install into the worker's own FontFaceSet; pdf.js's
      // FontLoader defaults to globalThis.document, which does not exist here.
      const workerFonts = (self as { fonts?: FontFaceSet }).fonts
      loadingTask = getDocument({
        data: msg.data,
        useWorkerFetch: true,
        enableHWA: true,
        isOffscreenCanvasSupported: true,
        ...(workerFonts
          ? { ownerDocument: { fonts: workerFonts } as unknown as Document }
          : { disableFontFace: true }),
        cMapUrl: '/pdfjs/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/pdfjs/standard_fonts/',
        wasmUrl: '/pdfjs/wasm/',
        iccUrl: '/pdfjs/iccs/',
        CanvasFactory: WorkerCanvasFactory,
        FilterFactory: WorkerFilterFactory,
      })
      doc = await loadingTask.promise

      const page1 = await doc.getPage(1)
      const vp = page1.getViewport({ scale: 1 })
      bookAspect = vp.width / vp.height
      page1.cleanup()

      let title: string | null = null
      try {
        const { info } = (await doc.getMetadata()) as unknown as { info: Record<string, unknown> }
        title = typeof info.Title === 'string' && info.Title.trim() ? info.Title.trim() : null
      } catch {
        /* metadata is optional */
      }

      post({ type: 'loaded', id: msg.id, meta: { numPages: doc.numPages, aspect: bookAspect, title } })
    } else if (msg.type === 'render') {
      if (!doc) throw new Error('no document loaded')
      const bitmap = await renderPage(doc, msg.pageNum, msg.maxDim, msg.paper)
      post({ type: 'rendered', id: msg.id, pageNum: msg.pageNum, bitmap }, [bitmap])
    } else if (msg.type === 'destroy') {
      await destroyDoc()
      self.close()
    }
  } catch (err) {
    const stack = err instanceof Error && err.stack ? ` :: ${err.stack.split('\n').slice(0, 4).join(' | ')}` : ''
    post({ type: 'error', id: 'id' in msg ? msg.id : -1, message: String(err) + stack })
  }
}

async function destroyDoc(): Promise<void> {
  if (loadingTask) {
    try {
      await loadingTask.destroy()
    } catch {
      /* already gone */
    }
  }
  loadingTask = null
  doc = null
}

async function renderPage(
  document: PDFDocumentProxy,
  pageNum: number,
  maxDim: number,
  paper: string,
): Promise<ImageBitmap> {
  const page = await document.getPage(pageNum)
  const base = page.getViewport({ scale: 1 })
  const scale = maxDim / Math.max(base.width, base.height)
  const vp = page.getViewport({ scale })
  const pw = Math.max(1, Math.floor(vp.width))
  const ph = Math.max(1, Math.floor(vp.height))

  const pageCanvas = new OffscreenCanvas(pw, ph)
  await page.render({
    canvas: pageCanvas as unknown as HTMLCanvasElement,
    viewport: vp,
    background: paper,
  }).promise
  page.cleanup()

  // letterbox onto the book's aspect, flipped for flipY=false GPU sampling
  const bcW = bookAspect >= 1 ? maxDim : Math.round(maxDim * bookAspect)
  const bcH = bookAspect >= 1 ? Math.round(maxDim / bookAspect) : maxDim
  const bookCanvas = new OffscreenCanvas(bcW, bcH)
  const ctx = bookCanvas.getContext('2d')!
  ctx.fillStyle = paper
  ctx.fillRect(0, 0, bcW, bcH)
  const fit = Math.min(bcW / pw, bcH / ph)
  const dw = pw * fit
  const dh = ph * fit
  ctx.translate(0, bcH)
  ctx.scale(1, -1)
  ctx.drawImage(pageCanvas, (bcW - dw) / 2, (bcH - dh) / 2, dw, dh)

  return bookCanvas.transferToImageBitmap()
}
