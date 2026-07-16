import * as THREE from 'three'

export const PAPER_HEX = '#f7f4ec'
export const COVER_HEX = '#22201b'

/** Fine paper grain, tiled — used as roughness variation so light catches the tooth of the sheet. */
export function makeGrainTexture(): THREE.Texture {
  const size = 256
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  const img = ctx.createImageData(size, size)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    const v = 232 + Math.random() * 20
    d[i] = d[i + 1] = d[i + 2] = v
    d[i + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  const tex = new THREE.CanvasTexture(canvas)
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.repeat.set(3, 4)
  return tex
}

/**
 * Blank sheet with a ghost page number — what you see before the real page
 * rasterises. Kept small (256²-class): one can exist per page of a huge PDF.
 */
export function makePlaceholderTexture(pageNum: number | null): THREE.CanvasTexture {
  const w = 256
  const h = 340
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = PAPER_HEX
  ctx.fillRect(0, 0, w, h)
  if (pageNum !== null) {
    ctx.fillStyle = 'rgba(60, 54, 42, 0.14)'
    ctx.font = '300 42px Fraunces, georgia, serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(pageNum), w / 2, h / 2)
  }
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}

/**
 * Fore-edge striations — hairline sheets for the closed block of the book.
 * Stripes run along U so they stack along the block's depth axis.
 */
export function makeEdgeTexture(): THREE.CanvasTexture {
  const w = 1024
  const h = 64
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#e9e3d5'
  ctx.fillRect(0, 0, w, h)
  for (let x = 0; x < w; x += 2) {
    const shade = 200 + Math.random() * 34
    ctx.fillStyle = `rgb(${shade}, ${shade - 6}, ${shade - 22})`
    ctx.fillRect(x, 0, 1, h)
  }
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  return tex
}

/** Dark board with a hairline brass frame — the cover before its texture arrives. */
export function makeCoverPlaceholder(): THREE.CanvasTexture {
  const w = 512
  const h = 680
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = COVER_HEX
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = 'rgba(201, 168, 106, 0.5)'
  ctx.lineWidth = 2
  ctx.strokeRect(26, 26, w - 52, h - 52)
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}

export interface PageMaterialPair {
  front: THREE.MeshStandardMaterial
  back: THREE.MeshStandardMaterial
}

/**
 * A sheet renders twice over the same geometry: FrontSide with the recto texture,
 * BackSide with the verso texture (mirrored in U so it reads correctly from behind).
 *
 * Colour fidelity: the page texture is mostly self-lit (emissive) with a modest
 * diffuse share for curl shading — lit-and-tone-mapped diffuse alone washes out
 * saturated print, and a document viewer must reproduce the document.
 */
export function makePageMaterials(grain: THREE.Texture, cover: boolean): PageMaterialPair {
  const common = {
    // Calibrated so emissive + neutral-diffuse-at-rest = 1.0: a resting page
    // reproduces the raster exactly; the white page lights only shade the curl.
    // toneMapped false keeps the document out of the scene's tone curve, and
    // envMapIntensity 0 keeps the warm environment from tinting the print.
    color: new THREE.Color().setScalar(0.478),
    emissive: new THREE.Color('#ffffff'),
    emissiveIntensity: 0.69,
    toneMapped: false,
    roughness: cover ? 0.72 : 0.94,
    metalness: 0,
    roughnessMap: grain,
    envMapIntensity: 0,
  }
  const front = new THREE.MeshStandardMaterial({ ...common, side: THREE.FrontSide })
  const back = new THREE.MeshStandardMaterial({ ...common, side: THREE.BackSide })
  return { front, back }
}

/** Prepare a rasterised PDF bitmap for the GPU. */
export function bitmapToTexture(bitmap: ImageBitmap, maxAniso: number): THREE.Texture {
  const tex = new THREE.Texture(bitmap)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.flipY = false // worker already rasterises upside-down for GL
  tex.anisotropy = Math.min(16, maxAniso)
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.generateMipmaps = true
  tex.needsUpdate = true
  return tex
}

/**
 * Mirror a texture horizontally for BackSide rendering. Mutates in place —
 * every PDF page texture lives on exactly one side of one sheet.
 */
export function mirrorForBackside(tex: THREE.Texture): THREE.Texture {
  tex.wrapS = THREE.RepeatWrapping
  tex.repeat.x = -1
  return tex
}
