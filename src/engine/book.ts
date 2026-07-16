import * as THREE from 'three'
import { Sheet, makeSheetGeometry } from './sheet'
import {
  makeGrainTexture,
  makeEdgeTexture,
  makePlaceholderTexture,
  makeCoverPlaceholder,
  mirrorForBackside,
  bitmapToTexture,
  PAPER_HEX,
} from './paper'
import type { Stage } from './stage'
import type { PdfMeta } from '../types'
import { BASE_DIM, SHARP_DIM } from '../pdf/pdfEngine'
import { log } from '../ui/debug'

const PAGE_HEIGHT = 1.7
const SHEET_GAP = 0.0035 // world thickness of one sheet in the stack
const LIVE_SPREADS = 16 // sheets kept alive either side of the current spread
const KEEP_PAGES = 14 // GPU textures kept within this page distance of the spread
const KEEP_PLACEHOLDERS = 2 * (LIVE_SPREADS + 1) // placeholders live as long as their sheets can

/**
 * The book: sheet k carries page 2k+1 on its front and page 2k+2 on its back.
 * `spread` = number of sheets turned; 0 is the closed cover, N is the back.
 * Only sheets near the current spread exist as skinned meshes — the remainder
 * is represented by two solid blocks with fore-edge striations, so an
 * 800-page PDF costs the same per frame as a pamphlet.
 */
export class Book {
  readonly group = new THREE.Group()
  /** Rotation pivot at the closed book's visual centre — presentation spins happen here. */
  readonly pivot = new THREE.Group()

  private stage: Stage
  private meta: PdfMeta | null = null
  private numSheets = 0
  private spread = 0

  private pageW = 1.2
  private geometry: THREE.BufferGeometry | null = null
  private grain = makeGrainTexture()
  private edgeTexR = makeEdgeTexture()
  private edgeTexL = makeEdgeTexture()

  private sheets = new Map<number, Sheet>()
  private textures = new Map<number, THREE.Texture>() // pageNum → live GPU texture
  private placeholders = new Map<number, THREE.Texture>()
  private blankPlaceholder: THREE.Texture | null = null
  private coverPlaceholder: THREE.Texture | null = null

  private blockR: THREE.Mesh | null = null
  private blockL: THREE.Mesh | null = null
  private blockDepthR = 0
  private blockDepthL = 0

  private staggerQueue: Array<{ sheet: Sheet; delay: number }> = []
  private pendingBitmaps = new Map<number, { bitmap: ImageBitmap; age: number }>()
  private failedPages = new Set<number>()
  private entrance = 0 // 0 → 1 assembly animation

  private listeners = new Set<() => void>()
  private sharpened = new Set<number>()
  private textureDims = new Map<number, number>() // page → long-edge px of its live texture
  /** main.ts wires these to the pdf engine. */
  requestPage: (page: number, priority: number, dim?: number) => void = () => {}
  retainPages: (wanted: Set<number>) => void = () => {}

  /** Presentation: the closed book floats and can be turned in the hand before opening. */
  presenting = false
  private presentVelY = 0
  private unwinding = false
  private readonly reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  constructor(stage: Stage) {
    this.stage = stage
    this.pivot.add(this.group)
    stage.scene.add(this.pivot)
    stage.addTicker((dt) => this.update(dt))
  }

  onChange(fn: () => void): void {
    this.listeners.add(fn)
  }

  private emit(): void {
    for (const fn of this.listeners) fn()
  }

  get pageCount(): number {
    return this.meta?.numPages ?? 0
  }

  get currentSpread(): number {
    return this.spread
  }

  get sheetCount(): number {
    return this.numSheets
  }

  get isOpen(): boolean {
    return this.meta !== null
  }

  get pageWidth(): number {
    return this.pageW
  }

  /** Left/right page numbers on show, null when the book is closed. */
  visiblePages(): { left: number | null; right: number | null } {
    const n = this.meta?.numPages ?? 0
    const left = this.spread > 0 ? 2 * this.spread : null
    const right = 2 * this.spread + 1 <= n ? 2 * this.spread + 1 : null
    return { left: left && left <= n ? left : null, right }
  }

  open(meta: PdfMeta): void {
    this.close()
    this.meta = meta
    this.numSheets = Math.ceil(meta.numPages / 2)
    this.spread = 0

    const aspect = THREE.MathUtils.clamp(meta.aspect, 0.4, 1.6)
    this.pageW = PAGE_HEIGHT * aspect
    this.geometry = makeSheetGeometry(this.pageW, PAGE_HEIGHT)
    this.blankPlaceholder = makePlaceholderTexture(null)
    this.coverPlaceholder = makeCoverPlaceholder()

    this.buildBlocks()
    this.ensureWindow()
    this.layoutStacks()

    this.stage.setContentSize(this.pageW * 2.15, PAGE_HEIGHT * 1.12)
    this.entrance = 0
    this.presenting = true
    this.unwinding = false
    this.presentVelY = 0
    this.pivot.rotation.set(0.07, -0.5, 0) // three-quarter view — the book as an object
    this.refreshTextures()
    this.emit()
    log('book', `open — ${meta.numPages} pages, ${this.numSheets} sheets, aspect ${aspect.toFixed(3)}`)
  }

  close(): void {
    for (const sheet of this.sheets.values()) {
      this.group.remove(sheet.mesh)
      sheet.dispose()
    }
    this.sheets.clear()
    for (const tex of this.textures.values()) this.disposePageTexture(tex)
    this.textures.clear()
    for (const { bitmap } of this.pendingBitmaps.values()) bitmap.close()
    this.pendingBitmaps.clear()
    this.failedPages.clear()
    this.sharpened.clear()
    this.textureDims.clear()
    for (const tex of this.placeholders.values()) tex.dispose()
    this.placeholders.clear()
    this.blankPlaceholder?.dispose()
    this.coverPlaceholder?.dispose()
    if (this.blockR) this.group.remove(this.blockR)
    if (this.blockL) this.group.remove(this.blockL)
    this.blockR = this.blockL = null
    this.geometry?.dispose()
    this.geometry = null
    this.meta = null
    this.staggerQueue.length = 0
    this.group.position.set(0, 0, 0)
    this.pivot.rotation.set(0, 0, 0)
    this.presenting = false
    this.unwinding = false
    log('book', 'closed')
  }

  next(): void {
    this.goTo(this.spread + 1)
  }

  prev(): void {
    this.goTo(this.spread - 1)
  }

  /** Turn the whole closed book in the hand. */
  spin(dy: number, dx: number): void {
    if (!this.presenting) return
    this.pivot.rotation.y += dy
    this.presentVelY = dy * 60
    this.pivot.rotation.x = THREE.MathUtils.clamp(this.pivot.rotation.x + dx, -0.35, 0.35)
  }

  /** Done admiring — square the book to the camera, then the cover opens. */
  openFromPresentation(): void {
    if (!this.presenting) return
    this.presenting = false
    this.unwinding = true
    // unwind the short way round
    this.pivot.rotation.y = THREE.MathUtils.euclideanModulo(this.pivot.rotation.y + Math.PI, 2 * Math.PI) - Math.PI
    log('book', 'opening from presentation')
  }

  goTo(target: number): void {
    if (!this.meta) return
    target = THREE.MathUtils.clamp(Math.round(target), 0, this.numSheets)
    if (target === this.spread) return
    const from = this.spread
    this.spread = target
    this.ensureWindow()

    const dir = target > from ? 1 : -1
    const side: 0 | 1 = dir > 0 ? 1 : 0
    const indices: number[] = []
    for (let k = Math.min(from, target); k < Math.max(from, target); k++) indices.push(k)
    if (dir < 0) indices.reverse() // nearest sheet first

    const animated = indices.slice(0, 8)
    const snapped = indices.slice(8)
    animated.forEach((k, i) => {
      const sheet = this.sheets.get(k)
      if (!sheet) return
      if (i === 0) sheet.setTarget(side)
      else this.staggerQueue.push({ sheet, delay: i * 0.06 })
    })
    for (const k of snapped) this.sheets.get(k)?.settle(side)

    this.layoutStacks()
    this.refreshTextures()
    this.emit()
    log('book', `spread ${from} → ${target}`)
  }

  /** Grab the top sheet of a side for pointer dragging. Returns null at the ends. */
  beginDrag(sideOfBook: 'left' | 'right'): Sheet | null {
    if (!this.meta || this.presenting || this.unwinding) return null
    const index = sideOfBook === 'right' ? this.spread : this.spread - 1
    if (index < 0 || index >= this.numSheets) return null
    const sheet = this.sheets.get(index)
    if (!sheet) return null
    sheet.grab()
    log('input', `grab sheet ${index} (${sideOfBook})`)
    return sheet
  }

  /** After release, the sheet's own momentum decides — commit the spread to match. */
  resolveDrag(sheet: Sheet): void {
    sheet.release()
    const newSpread = sheet.index + sheet.heading
    if (newSpread !== this.spread) {
      this.spread = newSpread
      this.ensureWindow()
      this.layoutStacks()
      this.refreshTextures()
      this.emit()
    } else {
      this.layoutStacks()
    }
  }

  /**
   * Feed a rasterised page from the pdf engine onto whichever sheet holds it.
   * While any sheet is mid-turn the upload is parked — a 2560² mipmapped
   * texture upload is a guaranteed frame hitch, so it waits for stillness.
   */
  deliverPage(pageNum: number, bitmap: ImageBitmap): void {
    if (!this.meta) {
      bitmap.close()
      return
    }
    this.pendingBitmaps.get(pageNum)?.bitmap.close()
    this.pendingBitmaps.set(pageNum, { bitmap, age: 0 })
    this.flushDeliveries(this.allResting())
  }

  private allResting(): boolean {
    for (const sheet of this.sheets.values()) if (!sheet.resting) return false
    return true
  }

  private flushDeliveries(force: boolean): void {
    if (this.pendingBitmaps.size === 0) return
    const centre = 2 * this.spread
    let uploads = 0
    for (const [pageNum, entry] of this.pendingBitmaps) {
      // navigation left this page behind — don't spend an upload on it
      if (Math.abs(pageNum - centre) > KEEP_PAGES) {
        entry.bitmap.close()
        this.pendingBitmaps.delete(pageNum)
        continue
      }
      if (!force && entry.age < 1.5) continue
      this.pendingBitmaps.delete(pageNum)
      const old = this.textures.get(pageNum)
      if (old) this.disposePageTexture(old)
      this.textureDims.set(pageNum, Math.max(entry.bitmap.width, entry.bitmap.height))
      const tex = bitmapToTexture(entry.bitmap, this.stage.renderer.capabilities.getMaxAnisotropy())
      if (pageNum % 2 === 0) mirrorForBackside(tex)
      this.textures.set(pageNum, tex)
      this.stage.renderer.initTexture(tex)
      this.assignPage(pageNum)
      if (++uploads >= (force ? 3 : 1)) break // mipmapped 2560² uploads are budgeted per frame
    }
    this.evictFarTextures()
  }

  /** three's dispose() frees the GPU copy but never closes the ImageBitmap backing it. */
  private disposePageTexture(tex: THREE.Texture): void {
    const img = tex.image as ImageBitmap | undefined
    if (img && typeof img.close === 'function') img.close()
    tex.dispose()
  }

  hasTexture(pageNum: number): boolean {
    return this.textures.has(pageNum)
  }

  // ————— internals —————

  private sheetForPage(pageNum: number): { index: number; face: 'front' | 'back' } {
    return pageNum % 2 === 1
      ? { index: (pageNum - 1) / 2, face: 'front' }
      : { index: pageNum / 2 - 1, face: 'back' }
  }

  private assignPage(pageNum: number): void {
    const { index, face } = this.sheetForPage(pageNum)
    const sheet = this.sheets.get(index)
    if (!sheet) return
    const tex = this.textures.get(pageNum) ?? null
    if (face === 'front') sheet.setFrontTexture(tex, this.placeholderFor(pageNum, index))
    else sheet.setBackTexture(tex, this.placeholderFor(pageNum, index))
    if (tex) {
      sheet.materials[face].color.set('#ffffff')
    }
  }

  private placeholderFor(pageNum: number, sheetIndex: number): THREE.Texture {
    if (sheetIndex === 0 && pageNum % 2 === 1) return this.coverPlaceholder!
    if (pageNum > (this.meta?.numPages ?? 0)) return this.blankPlaceholder!
    let ph = this.placeholders.get(pageNum)
    if (!ph) {
      ph = makePlaceholderTexture(pageNum)
      if (pageNum % 2 === 0) mirrorForBackside(ph)
      this.placeholders.set(pageNum, ph)
    }
    return ph
  }

  private liveRange(): [number, number] {
    return [
      Math.max(0, this.spread - LIVE_SPREADS),
      Math.min(this.numSheets, this.spread + LIVE_SPREADS),
    ]
  }

  private ensureWindow(): void {
    if (!this.geometry) return
    const [lo, hi] = this.liveRange()
    for (const [k, sheet] of this.sheets) {
      if (k < lo || k >= hi) {
        this.group.remove(sheet.mesh)
        sheet.dispose()
        this.sheets.delete(k)
      }
    }
    for (let k = lo; k < hi; k++) {
      if (this.sheets.has(k)) continue
      const cover = k === 0 || k === this.numSheets - 1
      const sheet = new Sheet(k, this.geometry, this.grain, cover)
      sheet.settle(k < this.spread ? 1 : 0)
      this.sheets.set(k, sheet)
      this.group.add(sheet.mesh)
      this.assignPage(2 * k + 1)
      this.assignPage(2 * k + 2)
    }
  }

  /**
   * Stack bookkeeping: z depth, rest squash, and fan for every live sheet.
   * A stack's rest-rise is scaled by its TOP sheet's stiffness — a stiff cover
   * lies flatter than paper, and the pages it presses must not arc through it.
   */
  private layoutStacks(): void {
    const [lo, hi] = this.liveRange()
    const topRight = this.sheets.get(this.spread)
    const topLeft = this.sheets.get(this.spread - 1)
    for (let k = lo; k < hi; k++) {
      const sheet = this.sheets.get(k)
      if (!sheet) continue
      const onRight = k >= this.spread
      const depth = onRight ? k - this.spread : this.spread - 1 - k
      const press = (onRight ? topRight : topLeft)?.stiffness ?? 1
      sheet.zTarget = -depth * SHEET_GAP
      // slow decay = sheets nest almost parallel; the gutter stays closed
      sheet.restScale = Math.max(0, 1 - depth * 0.12) * press
      // fan tips deeper sheets away from the camera — mirrored past −π on the left
      sheet.fan = (onRight ? 1 : -1) * 0.003 * Math.min(depth, 8)
      sheet.markPoseDirty()
    }
    this.blockDepthR = Math.max(0, this.numSheets - this.spread - LIVE_SPREADS) * SHEET_GAP
    this.blockDepthL = Math.max(0, this.spread - LIVE_SPREADS) * SHEET_GAP
  }

  private buildBlocks(): void {
    const edgeR = this.edgeTexR
    const edgeL = this.edgeTexL
    const board = new THREE.MeshStandardMaterial({
      map: makeCoverPlaceholder(), // framed board — the closed book's back and spine
      roughness: 0.7,
    })
    const flat = new THREE.MeshStandardMaterial({ color: '#e2dccb', roughness: 0.95 })
    const paper = new THREE.MeshStandardMaterial({ color: PAPER_HEX, roughness: 0.95 })
    const edgeMatR = new THREE.MeshStandardMaterial({ map: edgeR, roughness: 0.95 })
    const edgeMatL = new THREE.MeshStandardMaterial({ map: edgeL, roughness: 0.95 })
    const box = new THREE.BoxGeometry(1, 1, 1)
    // face order: +x, −x, +y, −y, +z, −z
    this.blockR = new THREE.Mesh(box, [edgeMatR, board, flat, flat, paper, board])
    this.blockL = new THREE.Mesh(box.clone(), [board, edgeMatL, flat, flat, paper, board])
    this.blockR.visible = this.blockL.visible = false
    this.group.add(this.blockR, this.blockL)
  }

  private updateBlocks(dt: number): void {
    if (!this.blockR || !this.blockL) return
    const [lo, hi] = this.liveRange()
    const liveR = hi - this.spread
    const liveL = this.spread - lo
    const k = 1 - Math.exp(-8 * dt)

    for (const [block, targetDepth, liveCount, sign, edgeTex] of [
      [this.blockR, this.blockDepthR, liveR, 1, this.edgeTexR],
      [this.blockL, this.blockDepthL, liveL, -1, this.edgeTexL],
    ] as Array<[THREE.Mesh, number, number, number, THREE.Texture]>) {
      const current = block.scale.z + (targetDepth - block.scale.z) * k
      block.visible = current > SHEET_GAP * 0.5
      if (!block.visible) {
        block.scale.z = current
        continue
      }
      block.scale.set(this.pageW, PAGE_HEIGHT, Math.max(current, SHEET_GAP * 0.5))
      block.position.set(
        (sign * this.pageW) / 2,
        0,
        -liveCount * SHEET_GAP - block.scale.z / 2,
      )
      edgeTex.repeat.set(Math.max(1, Math.round(block.scale.z / SHEET_GAP / 3)), 1)
    }
  }

  markPageFailed(pageNum: number): void {
    this.failedPages.add(pageNum)
    log('book', `page ${pageNum} marked failed — will not retry`)
  }

  /**
   * Rasterise the visible spread at its actual on-screen device-pixel size —
   * what a native viewer does. Texels then map ~1:1 to pixels, so text stays
   * ink-black and crisp instead of being softened (and lightened) by GPU
   * minification of an oversized raster.
   */
  fitSpread(): void {
    if (!this.meta) return
    const target = Math.round(
      THREE.MathUtils.clamp(this.stage.screenHeightPx(PAGE_HEIGHT), 1100, SHARP_DIM),
    )
    const { left, right } = this.visiblePages()
    for (const p of [left, right]) {
      if (p === null || this.failedPages.has(p)) continue
      const have = this.textureDims.get(p) ?? 0
      // re-raster when meaningfully under OR over the display size — both
      // directions of mismatch soften the print
      if (have > 0 && target <= have * 1.15 && have <= target * 1.6) continue
      if (target > BASE_DIM) this.sharpened.add(p)
      this.requestPage(p, -1, target)
      log('book', `fit-raster page ${p} @ ${target}px (had ${have || 'none'})`)
    }
    this.demoteStaleSharp()
  }

  /**
   * Reading-resolution textures are ~4× the memory of standard ones; letting
   * them accumulate across spreads thrashes the GPU. Keep a budget of 4 —
   * older pages quietly re-raster at standard size and swap on arrival.
   */
  private demoteStaleSharp(): void {
    if (this.sharpened.size <= 4) return
    const { left, right } = this.visiblePages()
    for (const page of this.sharpened) {
      if (this.sharpened.size <= 4) break
      if (page === left || page === right) continue
      this.sharpened.delete(page)
      this.requestPage(page, 6)
      log('book', `demoting sharp page ${page} back to standard`)
    }
  }

  private refreshTextures(): void {
    if (!this.meta) return
    const n = this.meta.numPages
    const centre = 2 * this.spread // left page of the current spread
    const wanted: number[] = []
    for (const off of [0, 1, 2, 3, -1, -2, 4, 5, -3, 6]) {
      const p = centre + off
      if (p >= 1 && p <= n && !this.failedPages.has(p)) wanted.push(p)
    }
    this.retainPages(new Set(wanted)) // prune renders that navigation left behind
    wanted.forEach((p, i) => {
      if (!this.textures.has(p) && !this.pendingBitmaps.has(p)) this.requestPage(p, i)
    })
    this.demoteStaleSharp()
  }

  /** Drop GPU textures and stale placeholders for pages far outside the reading window. */
  private evictFarTextures(): void {
    const centre = 2 * this.spread
    if (this.textures.size > 2 * KEEP_PAGES) {
      for (const [page, tex] of this.textures) {
        if (Math.abs(page - centre) > KEEP_PAGES) {
          this.disposePageTexture(tex)
          this.textures.delete(page)
          this.textureDims.delete(page)
          this.sharpened.delete(page) // a future lean-in re-sharpens it
          this.assignPage(page) // falls back to the placeholder if still live
          log('book', `evicted page ${page} texture`)
        }
      }
    }
    // placeholders whose sheets can no longer exist are safe to drop
    for (const [page, ph] of this.placeholders) {
      if (Math.abs(page - centre) > KEEP_PLACEHOLDERS) {
        ph.dispose()
        this.placeholders.delete(page)
      }
    }
  }

  private update(dt: number): boolean {
    if (!this.meta) return false
    let moved = false

    // assembly entrance: scale + rise, then the cover opens itself
    if (this.entrance < 1) {
      this.entrance = Math.min(1, this.entrance + dt / 0.8)
      const e = 1 - Math.pow(1 - this.entrance, 3)
      this.group.scale.setScalar(0.9 + 0.1 * e)
      this.group.position.y = -0.12 * (1 - e)
      moved = true
    }
    if (this.presenting) {
      this.presentVelY *= Math.exp(-2.5 * dt) // fling inertia bleeds off
      const drift = this.reduceMotion ? 0 : 0.1 // slow turntable while it waits
      this.pivot.rotation.y += (this.presentVelY + drift) * dt
      moved = true
    } else if (this.unwinding) {
      const k = 1 - Math.exp(-6 * dt)
      this.pivot.rotation.y -= this.pivot.rotation.y * k
      this.pivot.rotation.x -= this.pivot.rotation.x * k
      moved = true
      if (Math.abs(this.pivot.rotation.y) + Math.abs(this.pivot.rotation.x) < 0.03) {
        this.pivot.rotation.set(0, 0, 0)
        this.unwinding = false
        this.goTo(1) // the cover opens once the book is square to the reader
      }
    }

    if (this.staggerQueue.length > 0) {
      for (const item of this.staggerQueue) item.delay -= dt
      const due = this.staggerQueue.filter((s) => s.delay <= 0)
      this.staggerQueue = this.staggerQueue.filter((s) => s.delay > 0)
      for (const { sheet } of due) {
        // the side is decided NOW, against the current spread — a queued entry
        // from a reversed cascade must not fire its stale direction, and a
        // sheet the reader has grabbed (or that was disposed) is left alone
        if (this.sheets.get(sheet.index) !== sheet || sheet.grabbed) continue
        sheet.setTarget(sheet.index < this.spread ? 1 : 0)
      }
    }

    let allResting = true
    for (const sheet of this.sheets.values()) {
      if (sheet.update(dt)) moved = true
      if (!sheet.resting) allResting = false
    }

    if (this.pendingBitmaps.size > 0) {
      for (const entry of this.pendingBitmaps.values()) entry.age += dt
      this.flushDeliveries(allResting)
    }

    // keep the visible spread centred as the covers swing
    const coverT = this.sheets.get(0)?.t ?? (this.spread > 0 ? 1 : 0)
    const backT = this.sheets.get(this.numSheets - 1)?.t ?? (this.spread >= this.numSheets ? 1 : 0)
    this.group.position.x = (this.pageW / 2) * (backT - (1 - coverT))

    this.updateBlocks(dt)
    return moved
  }
}
