import * as THREE from 'three'
import { makePageMaterials, type PageMaterialPair } from './paper'
import { PAGE_LAYER } from './stage'

/**
 * One physical sheet of the book: a skinned plane driven by a chain of bones
 * hinged at the spine. Rotating each joint by a distributed share of the turn
 * angle bends the page without stretching it (arc length is preserved by the
 * bone chain), which is what makes the motion read as paper rather than rubber.
 *
 * turn progress t: 0 = resting on the right stack, 1 = resting on the left.
 */

export const SEGMENTS = 40 // joints along the page width — silhouette stays smooth at 4K
const JOINTS = SEGMENTS + 1

/** The feel of the paper — exposed so the debug panel can tune it live. */
export const paperFeel = {
  omega: 6.8, // spring frequency of a released page
  zeta: 0.94, // damping — just under critical for a whisper of overshoot
  curlShare: 0.5, // fraction of the turn angle that flows through the curl
  curlTravelFrom: 0.72, // bend centre at the start of a turn (near the free edge)
  curlTravelTo: 0.16, // bend centre at the end (near the spine)
  curlWidth: 0.16, // gaussian width of the bend
  curlWidthLively: 0.2, // extra width at mid-turn
  spineRise: 0.1, // rest-pose S-curve lift near the binding (radians) — kept shallow so the gutter valley doesn't expose the sheet beneath
  dragLag: 16, // how tightly a grabbed page follows the pointer
}

const tmpWeights = new Float32Array(JOINTS)

export class Sheet {
  readonly index: number
  readonly mesh: THREE.SkinnedMesh
  readonly materials: PageMaterialPair

  t = 0
  private vel = 0
  private target: 0 | 1 = 0
  grabbed = false
  private tPointer = 0
  private sleeping = true
  private poseDirty = true

  zTarget = 0
  /** 1 at the top of a stack, fading to 0 deep inside — squashes the rest curl. */
  restScale = 1
  fan = 0
  private zSnapped = false

  private readonly bones: THREE.Bone[]
  readonly stiffness: number // 1 = paper, < 1 = cover board

  constructor(
    index: number,
    geometry: THREE.BufferGeometry,
    grain: THREE.Texture,
    cover: boolean,
  ) {
    this.index = index
    this.stiffness = cover ? 0.3 : 1

    this.bones = []
    const segW = (geometry.boundingBox!.max.x - geometry.boundingBox!.min.x) / SEGMENTS
    for (let j = 0; j < JOINTS; j++) {
      const bone = new THREE.Bone()
      bone.position.x = j === 0 ? 0 : segW
      if (j > 0) this.bones[j - 1].add(bone)
      this.bones.push(bone)
    }

    this.materials = makePageMaterials(grain, cover)
    this.mesh = new THREE.SkinnedMesh(geometry, [this.materials.front, this.materials.back])
    this.mesh.add(this.bones[0])
    this.mesh.bind(new THREE.Skeleton(this.bones))
    this.mesh.frustumCulled = false
    this.mesh.matrixWorldAutoUpdate = true
    this.mesh.layers.set(PAGE_LAYER) // neutral document lighting only
  }

  /** Rest this sheet on a side without animating (initial layout). */
  settle(side: 0 | 1): void {
    this.t = side
    this.target = side
    this.vel = 0
    this.sleeping = true
    this.poseDirty = true
  }

  setTarget(side: 0 | 1): void {
    if (this.target !== side || this.grabbed) {
      this.target = side
      this.grabbed = false
      this.wake()
    }
  }

  get heading(): 0 | 1 {
    return this.grabbed ? (this.tPointer > 0.5 ? 1 : 0) : this.target
  }

  grab(): void {
    this.grabbed = true
    this.tPointer = this.t
    this.wake()
  }

  dragTo(t: number): void {
    this.tPointer = THREE.MathUtils.clamp(t, 0.001, 0.999)
  }

  /** Let go — momentum and position decide which way it falls. */
  release(): void {
    if (!this.grabbed) return
    this.grabbed = false
    const biased = this.t + this.vel * 0.22
    this.target = biased > 0.5 ? 1 : 0
    this.wake()
  }

  wake(): void {
    this.sleeping = false
  }

  markPoseDirty(): void {
    this.poseDirty = true
    this.wake()
  }

  get resting(): boolean {
    return this.sleeping && !this.grabbed
  }

  /** Advance physics + pose. Returns true if anything moved. */
  update(dt: number): boolean {
    let moved = false

    // z shuffle within the stacks
    const dz = this.zTarget - this.mesh.position.z
    if (this.zSnapped && Math.abs(dz) > 1e-5) {
      this.mesh.position.z += dz * Math.min(1, dt * 9)
      if (Math.abs(this.zTarget - this.mesh.position.z) < 1e-5) this.mesh.position.z = this.zTarget
      moved = true
    } else if (!this.zSnapped) {
      this.mesh.position.z = this.zTarget
      this.zSnapped = true
    }

    if (!this.sleeping) {
      if (this.grabbed) {
        const prev = this.t
        this.t += (this.tPointer - this.t) * (1 - Math.exp(-paperFeel.dragLag * dt))
        this.vel = dt > 0 ? (this.t - prev) / dt : 0
      } else {
        const { omega, zeta } = paperFeel
        const accel = omega * omega * (this.target - this.t) - 2 * zeta * omega * this.vel
        this.vel += accel * dt
        this.t += this.vel * dt
        if (Math.abs(this.t - this.target) < 5e-4 && Math.abs(this.vel) < 2e-3) {
          this.t = this.target
          this.vel = 0
          this.sleeping = true
        }
      }
      this.poseDirty = true
    }

    if (this.poseDirty) {
      this.applyPose()
      this.poseDirty = false
      moved = true
    }
    return moved
  }

  /**
   * Distribute the turn angle across the joints.
   * Root carries the rigid sweep; a travelling gaussian of bend carries the
   * rest, moving from the free edge toward the spine as the page comes over.
   * A soft S-curve near the binding keeps resting pages from looking laser-flat.
   */
  private applyPose(): void {
    const t = this.t
    const thetaTotal = -Math.PI * t
    const lively = Math.sin(Math.PI * t) // 0 at rest, 1 at mid-turn
    const curl = paperFeel.curlShare * this.stiffness * lively

    const centre = THREE.MathUtils.lerp(paperFeel.curlTravelFrom, paperFeel.curlTravelTo, t)
    const width = paperFeel.curlWidth + paperFeel.curlWidthLively * lively

    let sum = 0
    for (let j = 1; j < JOINTS; j++) {
      const u = j / SEGMENTS
      const g = Math.exp(-((u - centre) * (u - centre)) / (2 * width * width))
      tmpWeights[j] = g
      sum += g
    }
    const norm = sum > 0 ? (thetaTotal * curl) / sum : 0

    // rest S-curve: lift at the spine (toward the camera on either side — the
    // negative-θ direction both at 0 and past −π), counter-bend flattens the
    // page back out so the tip lies parallel again. Fades away mid-turn.
    const rise = paperFeel.spineRise * this.stiffness * this.restScale * (1 - lively)

    this.bones[0].rotation.y = thetaTotal * (1 - curl) - rise + this.fan
    for (let j = 1; j < JOINTS; j++) {
      let a = tmpWeights[j] * norm
      if (j <= 6) a += rise * ((7 - j) / 21) // 6+5+4+3+2+1 = 21 → shares sum to `rise`
      this.bones[j].rotation.y = a
    }
  }

  setFrontTexture(tex: THREE.Texture | null, fallback: THREE.Texture): void {
    const map = tex ?? fallback
    this.materials.front.map = map
    this.materials.front.emissiveMap = map // self-lit share keeps print colours true
    this.materials.front.needsUpdate = true
  }

  setBackTexture(tex: THREE.Texture | null, fallback: THREE.Texture): void {
    const map = tex ?? fallback
    this.materials.back.map = map
    this.materials.back.emissiveMap = map
    this.materials.back.needsUpdate = true
  }

  dispose(): void {
    this.materials.front.dispose()
    this.materials.back.dispose()
    this.mesh.skeleton.dispose()
  }
}

/** Build the shared page geometry: spine at x = 0, page extends +x, skinned to the joint chain. */
export function makeSheetGeometry(width: number, height: number): THREE.BufferGeometry {
  const geo = new THREE.PlaneGeometry(width, height, SEGMENTS, 8)
  geo.translate(width / 2, 0, 0)

  const pos = geo.attributes.position
  const segW = width / SEGMENTS
  const skinIndices = new Uint16Array(pos.count * 4)
  const skinWeights = new Float32Array(pos.count * 4)
  for (let v = 0; v < pos.count; v++) {
    const x = pos.getX(v)
    const f = THREE.MathUtils.clamp(x / segW, 0, SEGMENTS - 1e-4)
    const i = Math.floor(f)
    const frac = f - i
    skinIndices[v * 4] = i
    skinIndices[v * 4 + 1] = i + 1
    skinWeights[v * 4] = 1 - frac
    skinWeights[v * 4 + 1] = frac
  }
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndices, 4))
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeights, 4))

  // render the plane twice: FrontSide recto, BackSide verso
  const indexCount = geo.index!.count
  geo.clearGroups()
  geo.addGroup(0, indexCount, 0)
  geo.addGroup(0, indexCount, 1)

  geo.computeBoundingBox()
  return geo
}
