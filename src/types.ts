/** Shared protocol between the main thread and the pdf rasteriser worker. */

export interface PdfMeta {
  numPages: number
  /** width / height of page 1 — the whole book adopts this. */
  aspect: number
  title: string | null
}

export type WorkerRequest =
  | { type: 'load'; id: number; data: ArrayBuffer }
  | { type: 'render'; id: number; pageNum: number; maxDim: number; paper: string }
  | { type: 'destroy' }

export type WorkerResponse =
  | { type: 'loaded'; id: number; meta: PdfMeta }
  | { type: 'rendered'; id: number; pageNum: number; bitmap: ImageBitmap }
  | { type: 'error'; id: number; message: string }

export type LogCategory = 'pdf' | 'book' | 'gl' | 'input' | 'ui' | 'system'
