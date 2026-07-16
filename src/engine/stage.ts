import * as THREE from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { log, debug } from '../ui/debug'

const ZERO2 = new THREE.Vector2()

/** Pages render on their own layer so only neutral document lights reach them. */
export const PAGE_LAYER = 1

/**
 * The studio: renderer, camera, lights, and the render loop.
 * A quiet warm void — one warm key, a cool fill, a brass rim, and a soft
 * halo of light breathing behind the book. No post-processing, no real-time
 * shadows: everything is budgeted to hold the display's native refresh rate.
 */
export class Stage {
  readonly renderer: THREE.WebGLRenderer
  readonly scene: THREE.Scene
  readonly camera: THREE.PerspectiveCamera

  /** Content this camera frames: height and width of the open book in world units. */
  private fitHeight = 1.9
  private fitWidth = 2.6
  private zoom = 1
  private zoomCurrent = 1

  private parallaxTarget = new THREE.Vector2()
  private parallax = new THREE.Vector2()
  private panTarget = new THREE.Vector2()
  private pan = new THREE.Vector2()
  private driftPhase = 0
  private readonly reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  private onTick: Array<(dt: number) => boolean> = []
  private running = false
  private lastTime = 0

  // fps accounting for the debug panel
  private frameDurations: number[] = []
  private fpsWindowStart = 0

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      stencil: false,
      powerPreference: 'high-performance',
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.toneMapping = THREE.NeutralToneMapping
    this.renderer.toneMappingExposure = 1.0

    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color('#0e0d0b')

    this.camera = new THREE.PerspectiveCamera(28, 1, 0.3, 30)
    this.camera.position.set(0, 0, 4)

    // environment for soft sheen on the paper
    const pmrem = new THREE.PMREMGenerator(this.renderer)
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    pmrem.dispose()

    // lights — warm key, cool fill, brass rim: the STUDIO (layer 0 scenery only)
    const key = new THREE.DirectionalLight('#fff1dd', 2.5)
    key.position.set(2.4, 3.2, 2.6)
    const fill = new THREE.DirectionalLight('#b9c4e0', 0.55)
    fill.position.set(-3.2, -1.2, 2.2)
    const rim = new THREE.DirectionalLight('#f0c896', 1.1)
    rim.position.set(-1.6, 2.2, -2.6)
    this.scene.add(key, fill, rim)

    // the PAGES live on layer 1, lit only by neutral white — warm studio light
    // must never tint or over-expose the document itself
    const pageKey = new THREE.DirectionalLight('#ffffff', 0.9)
    pageKey.position.copy(key.position)
    pageKey.layers.set(PAGE_LAYER)
    const pageFill = new THREE.DirectionalLight('#ffffff', 0.3)
    pageFill.position.copy(fill.position)
    pageFill.layers.set(PAGE_LAYER)
    this.scene.add(pageKey, pageFill)
    this.camera.layers.enable(PAGE_LAYER)

    this.scene.add(this.makeHalo())

    const gl = this.renderer.getContext()
    const info =
      gl.getParameter(gl.VERSION) + ' · dpr ' + Math.min(window.devicePixelRatio, 2).toFixed(2)
    debug.setGlInfo(info)
    log('gl', `renderer up — ${info}`)

    window.addEventListener('resize', () => this.resize())
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.pause()
      else this.start()
    })
    this.resize()
  }

  /** Soft warm pool of light behind the book — product-photography backdrop glow. */
  private makeHalo(): THREE.Mesh {
    const size = 512
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const ctx = canvas.getContext('2d')!
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
    g.addColorStop(0, 'rgba(58, 48, 34, 1)')
    g.addColorStop(0.45, 'rgba(34, 29, 22, 0.55)')
    g.addColorStop(1, 'rgba(14, 13, 11, 0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, size, size)
    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
    )
    mesh.position.z = -2.2
    mesh.renderOrder = -1
    return mesh
  }

  /** Frame the camera so content of this size fills ~62% of the viewport. */
  setContentSize(width: number, height: number): void {
    this.fitWidth = width
    this.fitHeight = height
    this.resize()
  }

  setZoom(z: number): void {
    this.zoom = THREE.MathUtils.clamp(z, 0.38, 1.6)
  }

  /** Device pixels that `worldH` at the book plane spans on screen (at the settled zoom). */
  screenHeightPx(worldH: number): number {
    const vFov = THREE.MathUtils.degToRad(this.camera.fov)
    const dist = this.baseDistance() * this.zoom
    const frac = worldH / (2 * dist * Math.tan(vFov / 2))
    return frac * this.renderer.domElement.height
  }

  getZoom(): number {
    return this.zoom
  }

  setParallax(nx: number, ny: number): void {
    this.parallaxTarget.set(nx, ny)
  }

  /** World-space camera pan — how reading glides across a zoomed page. */
  setPan(x: number, y: number): void {
    this.panTarget.set(x, y)
  }

  addTicker(fn: (dt: number) => boolean): void {
    this.onTick.push(fn)
  }

  private baseDistance(): number {
    const vFov = THREE.MathUtils.degToRad(this.camera.fov)
    const dH = this.fitHeight / 2 / Math.tan(vFov / 2) / 0.78
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.camera.aspect)
    const dW = this.fitWidth / 2 / Math.tan(hFov / 2) / 0.9
    return Math.max(dH, dW)
  }

  resize(): void {
    const w = window.innerWidth
    const h = window.innerHeight
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.lastTime = performance.now()
    const loop = (now: number) => {
      if (!this.running) return
      const dt = Math.min((now - this.lastTime) / 1000, 0.05)
      this.lastTime = now
      this.tick(now, dt)
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
    log('gl', 'render loop started')
  }

  pause(): void {
    this.running = false
    log('gl', 'render loop paused')
  }

  private tick(now: number, dt: number): void {
    for (const fn of this.onTick) fn(dt)

    // camera life: pointer parallax + a slow breathing drift, all transform-only;
    // both stilled entirely for readers who prefer reduced motion
    this.driftPhase += dt * 0.22
    const k = 1 - Math.exp(-4.5 * dt)
    this.parallax.lerp(this.reduceMotion ? ZERO2 : this.parallaxTarget, k)
    this.pan.lerp(this.panTarget, 1 - Math.exp(-3.5 * dt))
    this.zoomCurrent += (this.zoom - this.zoomCurrent) * (1 - Math.exp(-7 * dt))

    const dist = this.baseDistance() * this.zoomCurrent
    const drift = this.reduceMotion ? 0 : 0.018
    const px = this.parallax.x * 0.16 + Math.sin(this.driftPhase) * drift
    const py = this.parallax.y * 0.1 + Math.sin(this.driftPhase * 0.7 + 1.3) * drift * 0.6
    this.camera.position.set(this.pan.x + px * dist * 0.22, this.pan.y + py * dist * 0.16, dist)
    this.camera.lookAt(this.pan.x + px * 0.05, this.pan.y + py * 0.03, 0)

    this.renderer.render(this.scene, this.camera)

    // fps window for the debug panel
    this.frameDurations.push(dt * 1000)
    if (now - this.fpsWindowStart > 500) {
      const n = this.frameDurations.length
      if (n > 0) {
        const avg = this.frameDurations.reduce((a, b) => a + b, 0) / n
        const sorted = [...this.frameDurations].sort((a, b) => b - a)
        const worst = sorted[Math.max(0, Math.floor(n * 0.01))]
        debug.setFps(1000 / avg, 1000 / worst, avg)
      }
      this.frameDurations.length = 0
      this.fpsWindowStart = now
    }
  }
}
