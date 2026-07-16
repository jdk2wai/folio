import * as THREE from 'three'
import type { Stage } from '../engine/stage'
import type { Book } from '../engine/book'
import type { Sheet } from '../engine/sheet'
import { log } from '../ui/debug'

const v3 = new THREE.Vector3()

/**
 * Pointer + keyboard. Dragging maps the pointer's position between the
 * book's outer edges to turn progress, so the page stays glued to the hand.
 */
export class Controls {
  private stage: Stage
  private book: Book
  private dragging: Sheet | null = null
  private spinning = false
  private lastSpin = { x: 0, y: 0 }
  private downAt = { x: 0, y: 0, time: 0 }
  private moved = false
  private sharpenTimer = 0
  onInteract: () => void = () => {}
  /** main wires this to re-raster the spread at reading resolution. */
  onLeanIn: () => void = () => {}

  /** Debounced: fires once the zoom gesture settles, at any zoom level. */
  private scheduleSharpen(): void {
    window.clearTimeout(this.sharpenTimer)
    this.sharpenTimer = window.setTimeout(() => this.onLeanIn(), 350)
  }

  constructor(stage: Stage, book: Book, canvas: HTMLCanvasElement) {
    this.stage = stage
    this.book = book

    canvas.addEventListener('pointerdown', (e) => this.onDown(e))
    window.addEventListener('pointermove', (e) => this.onMove(e))
    window.addEventListener('pointerup', (e) => this.onUp(e))
    canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false })
    canvas.addEventListener('dblclick', (e) => this.onDblClick(e))
    window.addEventListener('keydown', (e) => this.onKey(e))
  }

  /** Screen-x of a point on the book's spine axis, in client pixels. */
  private screenX(worldX: number): number {
    v3.set(worldX + this.book.group.position.x, 0, 0).project(this.stage.camera)
    return ((v3.x + 1) / 2) * window.innerWidth
  }

  private pointerToT(clientX: number): number {
    const w = this.book.pageWidth
    const left = this.screenX(-w)
    const right = this.screenX(w)
    if (right === left) return 0.5
    return THREE.MathUtils.clamp((right - clientX) / (right - left), 0, 1)
  }

  private onDown(e: PointerEvent): void {
    if (!this.book.isOpen) return
    this.downAt = { x: e.clientX, y: e.clientY, time: performance.now() }
    this.moved = false
    if (this.book.presenting) {
      this.spinning = true
      this.lastSpin = { x: e.clientX, y: e.clientY }
      return
    }
    const spine = this.screenX(0)
    const side = e.clientX >= spine ? 'right' : 'left'
    this.dragging = this.book.beginDrag(side)
    if (this.dragging) this.dragging.dragTo(this.pointerToT(e.clientX))
  }

  private onMove(e: PointerEvent): void {
    // camera parallax follows the pointer everywhere
    const nx = (e.clientX / window.innerWidth) * 2 - 1
    const ny = -((e.clientY / window.innerHeight) * 2 - 1)
    this.stage.setParallax(nx, ny)

    // leaned in, the camera glides across the spread with the pointer — reading
    if (this.book.isOpen) {
      const zoom = this.stage.getZoom()
      const lean = THREE.MathUtils.clamp((0.85 - zoom) / 0.45, 0, 1)
      this.stage.setPan(
        nx * this.book.pageWidth * 1.05 * lean,
        ny * 0.8 * lean,
      )
    }

    if (this.spinning) {
      const dx = e.clientX - this.lastSpin.x
      const dy = e.clientY - this.lastSpin.y
      this.lastSpin = { x: e.clientX, y: e.clientY }
      if (Math.abs(e.clientX - this.downAt.x) + Math.abs(e.clientY - this.downAt.y) > 6) {
        this.moved = true
        this.onInteract()
      }
      this.book.spin(dx * 0.007, dy * 0.005)
      return
    }

    if (!this.dragging) return
    if (Math.abs(e.clientX - this.downAt.x) + Math.abs(e.clientY - this.downAt.y) > 6) {
      this.moved = true
      this.onInteract()
    }
    this.dragging.dragTo(this.pointerToT(e.clientX))
  }

  private onUp(e: PointerEvent): void {
    if (this.spinning) {
      this.spinning = false
      const quickSpin = performance.now() - this.downAt.time < 350
      if (quickSpin && !this.moved) {
        this.onInteract()
        this.book.openFromPresentation() // a clean tap on the presented book opens it
      }
      return
    }

    const sheet = this.dragging
    this.dragging = null
    if (!this.book.isOpen) return

    const quick = performance.now() - this.downAt.time < 350
    const spreadBefore = this.book.currentSpread

    // moved or not, the release goes through the book: even a short grab can
    // build enough momentum to flip the sheet, and the spread must follow it
    if (sheet) this.book.resolveDrag(sheet)

    // a clean tap near either edge turns the page — unless the release itself
    // already committed a turn
    if (quick && !this.moved && this.book.currentSpread === spreadBefore) {
      const spine = this.screenX(0)
      const halfSpan = Math.abs(this.screenX(this.book.pageWidth) - spine)
      const dx = e.clientX - spine
      if (Math.abs(dx) > halfSpan * 0.45) {
        this.onInteract()
        if (dx > 0) this.book.next()
        else this.book.prev()
      }
    }
  }

  /** Double-click the middle of the spread to lean in for reading; again to sit back. */
  private onDblClick(e: MouseEvent): void {
    if (!this.book.isOpen) return
    const spine = this.screenX(0)
    const halfSpan = Math.abs(this.screenX(this.book.pageWidth) - spine)
    if (Math.abs(e.clientX - spine) > halfSpan * 0.45) return // outer zones are for turning
    this.onInteract()
    this.stage.setZoom(this.stage.getZoom() < 0.85 ? 1 : 0.5)
    this.scheduleSharpen()
    log('input', `double-click zoom → ${this.stage.getZoom().toFixed(2)}`)
  }

  private onWheel(e: WheelEvent): void {
    if (!this.book.isOpen) return
    e.preventDefault()
    this.onInteract()
    this.stage.setZoom(this.stage.getZoom() * Math.exp(e.deltaY * 0.0011))
    this.scheduleSharpen()
  }

  private onKey(e: KeyboardEvent): void {
    if (e.metaKey || (e.ctrlKey && !(e.shiftKey && e.code === 'KeyD'))) return
    log('input', `key "${e.key}" (open=${this.book.isOpen})`)
    if (!this.book.isOpen) return
    if (this.book.presenting && ['Enter', ' ', 'ArrowRight', 'PageDown'].includes(e.key)) {
      e.preventDefault()
      this.onInteract()
      this.book.openFromPresentation()
      return
    }
    const jump = e.shiftKey ? 10 : 1
    switch (e.key) {
      case 'ArrowRight':
      case 'PageDown':
      case ' ':
        e.preventDefault()
        this.onInteract()
        this.book.goTo(this.book.currentSpread + jump)
        log('input', `key → spread ${this.book.currentSpread}`)
        break
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault()
        this.onInteract()
        this.book.goTo(this.book.currentSpread - jump)
        log('input', `key ← spread ${this.book.currentSpread}`)
        break
      case 'Home':
        e.preventDefault()
        this.book.goTo(0)
        break
      case 'End':
        e.preventDefault()
        this.book.goTo(this.book.sheetCount)
        break
      case '+':
      case '=':
        this.stage.setZoom(this.stage.getZoom() * 0.88)
        this.scheduleSharpen()
        break
      case '-':
        this.stage.setZoom(this.stage.getZoom() * 1.14)
        this.scheduleSharpen()
        break
      case '0':
        this.stage.setZoom(1)
        this.scheduleSharpen()
        break
      case 'f':
      case 'F':
        if (document.fullscreenElement) void document.exitFullscreen()
        else void document.documentElement.requestFullscreen()
        break
    }
  }
}
