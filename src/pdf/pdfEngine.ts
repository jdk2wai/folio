import type { PdfMeta, WorkerRequest, WorkerResponse } from '../types'
import { PAPER_HEX } from '../engine/paper'
import { log } from '../ui/debug'

const IS_MOBILE = /iPhone|iPad|Android/i.test(navigator.userAgent)
/** Baseline long-edge raster size — Safari silently blanks very large canvases on iOS. */
export const BASE_DIM = IS_MOBILE ? 2048 : 2560
const MAX_DIM = BASE_DIM
/** Ceiling for display-fit re-rasters of the visible spread. */
export const SHARP_DIM = IS_MOBILE ? 2560 : 4096

interface Pending {
  priority: number
  dim: number
}

/**
 * Main-thread client for the raster worker. Exactly one render is in flight
 * at a time; everything else waits in a priority queue that navigation can
 * re-rank at any moment — cancellation for free.
 */
export class PdfEngine {
  private worker: Worker | null = null
  private nextId = 1
  private queue = new Map<number, Pending>() // pageNum → priority
  private inFlight: number | null = null
  private loadResolve: ((meta: PdfMeta) => void) | null = null
  private loadReject: ((err: Error) => void) | null = null

  onPage: (pageNum: number, bitmap: ImageBitmap) => void = () => {}
  onError: (message: string, pageNum?: number) => void = () => {}

  async open(data: ArrayBuffer): Promise<PdfMeta> {
    this.destroy()
    this.worker = new Worker(new URL('./pdf.worker.ts', import.meta.url), { type: 'module' })
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.handle(e.data)
    this.worker.onerror = (e) => {
      log('pdf', `worker error: ${e.message}`)
      this.onError(e.message || 'PDF worker failed')
    }
    log('pdf', `opening document (${(data.byteLength / 1e6).toFixed(1)} MB)`)
    return new Promise<PdfMeta>((resolve, reject) => {
      this.loadResolve = resolve
      this.loadReject = reject
      this.send({ type: 'load', id: this.nextId++, data }, [data])
    })
  }

  /** Ask for a page; lower priority number = sooner. Duplicate requests re-rank/upgrade. */
  request(pageNum: number, priority: number, dim: number = MAX_DIM): void {
    if (!this.worker) return
    if (this.inFlight === pageNum) return
    const existing = this.queue.get(pageNum)
    if (!existing) {
      this.queue.set(pageNum, { priority, dim })
    } else {
      existing.priority = Math.min(existing.priority, priority)
      existing.dim = Math.max(existing.dim, dim)
    }
    this.pump()
  }

  /** Drop every queued page outside the wanted set — navigation moved on. */
  retainOnly(wanted: Set<number>): void {
    for (const page of [...this.queue.keys()]) {
      if (!wanted.has(page)) this.queue.delete(page)
    }
  }

  destroy(): void {
    if (this.worker) {
      this.send({ type: 'destroy' })
      this.worker.terminate()
      this.worker = null
      log('pdf', 'worker terminated')
    }
    this.queue.clear()
    this.inFlight = null
    this.loadReject?.(new Error('document closed'))
    this.loadResolve = null
    this.loadReject = null
  }

  private pump(): void {
    if (!this.worker || this.inFlight !== null || this.queue.size === 0) return
    let best: number | null = null
    let bestPriority = Infinity
    let bestDim = MAX_DIM
    for (const [page, { priority, dim }] of this.queue) {
      if (priority < bestPriority) {
        bestPriority = priority
        best = page
        bestDim = dim
      }
    }
    if (best === null) return
    this.queue.delete(best)
    this.inFlight = best
    this.send({ type: 'render', id: this.nextId++, pageNum: best, maxDim: bestDim, paper: PAPER_HEX })
  }

  private handle(msg: WorkerResponse): void {
    if (msg.type === 'loaded') {
      log('pdf', `loaded — ${msg.meta.numPages} pages, aspect ${msg.meta.aspect.toFixed(3)}`)
      this.loadResolve?.(msg.meta)
      this.loadResolve = null
      this.loadReject = null
    } else if (msg.type === 'rendered') {
      log('pdf', `page ${msg.pageNum} rasterised (${msg.bitmap.width}×${msg.bitmap.height})`)
      this.inFlight = null
      this.onPage(msg.pageNum, msg.bitmap)
      this.pump()
    } else if (msg.type === 'error') {
      log('pdf', `error: ${msg.message}`)
      if (this.loadReject) {
        this.loadReject(new Error(msg.message))
        this.loadResolve = null
        this.loadReject = null
      } else {
        const failedPage = this.inFlight
        this.inFlight = null
        this.onError(msg.message, failedPage ?? undefined)
        this.pump()
      }
    }
  }

  private send(msg: WorkerRequest, transfer: Transferable[] = []): void {
    this.worker?.postMessage(msg, transfer)
  }
}
