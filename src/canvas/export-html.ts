/**
 * "Download as HTML": a board (or one frame of it) as a single self-contained, read-only
 * `.html` file anyone can open in a browser — no sign-in, no server, no network.
 *
 * The file is this app's own built page (its inlined script and styles, the *template*) with a
 * snapshot of the board in `<script type="application/json" id="canvas-export">`. Opened, the
 * page boots as a viewer (`web/main.tsx`): it draws the snapshot with the board's own renderer,
 * read-only, so it looks exactly like the canvas, and it can still be panned and zoomed.
 *
 * The snapshot is a fresh document holding only what is shown:
 * - the whole board, or a frame and the shapes lying wholly inside it (and arrows between them);
 * - no comments, chat, agents, assistants or edit history (a new Y.Doc, written once);
 * - live web frames become link cards (a file can't show someone else's site);
 * - links to internal hosts (`isInternalUrl`) are removed unless the person keeps them;
 * - pictures already are `data:` URLs on most boards; `https:` ones are inlined when they can
 *   be fetched (`inlineImages`), else kept as public URLs (internal ones are dropped).
 * The page's CSP allows no connections and no frames; `img-src https:` only when a public
 * picture could not be inlined.
 */
import * as Y from 'yjs'
import { fromBase64, toBase64 } from './base64'
import { containsBox, type Box } from './geometry'
import { bareId, readEndpoint, readShape } from './doc'
import type { Shape } from './types'

export const EXPORT_ELEMENT_ID = 'canvas-export'
export const EXPORT_FORMAT = 'canvas-html'

/** What the exported page reads at boot (`web/main.tsx`). */
export interface ExportSnapshot {
  format: typeof EXPORT_FORMAT
  version: 1
  /** The canvas's name (the title pill). */
  name: string
  /** The exported frame's id: the viewer fits it; else the whole board. */
  focus: string | null
  /** base64 of `Y.encodeStateAsUpdate` of the snapshot document. */
  state: string
  /** The exporter's theme, so the copy looks as it did. */
  theme: 'light' | 'dark'
  exportedAt: string
  exportedBy: string
}

/**
 * Hosts whose links must not leave the company in an external copy: Exowatt's internal app and
 * dev domains, `.internal`/`.local`/`.lan` names, localhost and private addresses, plus any the
 * caller adds (the canvas server's own host).
 */
const INTERNAL_SUFFIXES = ['.apps.exowatt.com', '.dev.exowatt.com', '.internal', '.local', '.lan', '.localhost']

export function isInternalUrl(url: string, extraHosts: readonly string[] = []): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return false
  }
  if (!host) return false
  if (extraHosts.some(h => h.toLowerCase() === host)) return true
  if (host === 'localhost' || INTERNAL_SUFFIXES.some(s => host.endsWith(s) || host === s.slice(1))) return true
  if (/^\[?(::1|f[cd][0-9a-f]{2}:)/i.test(host)) return true
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])]
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
  }
  return false
}

/** A markdown link `[label](url)`, or a bare http(s) URL. */
const LINK_OR_URL = /\[([^\]\n]+)\]\((https?:\/\/[^\s()<>]+(?:\([^\s()<>]*\))?[^\s()<>]*)\)|\bhttps?:\/\/[^\s<>()[\]]+/gi
const TRAILING = /[.,;:!?'"]+$/

/** A note's markdown with internal links removed: `[label](internal)` → `label`, a bare internal URL → `[internal link]`. */
export function stripInternalLinks(text: string, internal: (url: string) => boolean): string {
  return text.replace(LINK_OR_URL, (all: string, label: string | undefined, href: string | undefined) => {
    if (label !== undefined && href !== undefined) return internal(href) ? stripInternalLinks(label, internal) : all
    const tail = TRAILING.exec(all)?.[0] ?? ''
    const url = tail ? all.slice(0, -tail.length) : all
    return internal(url) ? `[internal link]${tail}` : all
  })
}

export interface SnapshotOptions {
  /** Export this frame and what lies wholly inside it; else the whole board. */
  frame?: string | null
  /** Keep links to internal hosts (default: remove them). */
  keepInternalLinks?: boolean
  /** Extra hosts counted as internal (the canvas server's own). */
  internalHosts?: readonly string[]
}

export interface Snapshot {
  /** base64 of the snapshot document. */
  state: string
  /** The frame exported (null: the whole board). */
  frame: Shape | null
  /** Shapes written. */
  count: number
  /** `https:` picture URLs still in the snapshot (to inline, or to allow in the CSP). */
  remoteImages: string[]
}

const isBox = (s: Shape): s is Shape & Box => s.type !== 'arrow'

/** The shapes an export holds: everything, or a frame plus what lies wholly inside it and the arrows among them. */
export function pickShapes(shapes: readonly Shape[], frameId: string | null | undefined): { frame: Shape | null; keep: Set<string> } {
  if (!frameId) return { frame: null, keep: new Set(shapes.map(s => s.id)) }
  const frame = shapes.find(s => s.id === frameId && s.type === 'frame')
  if (!frame) throw new Error('That frame is no longer on the canvas.')
  const keep = new Set([frame.id])
  for (const s of shapes) if (isBox(s) && s.id !== frame.id && containsBox(frame, s)) keep.add(s.id)
  const inside = (e: Shape['from']) => (!e ? false : 'ref' in e ? keep.has(bareId(e.ref)) : containsBox(frame, { x: e.x, y: e.y, w: 0, h: 0 }))
  for (const s of shapes) if (s.type === 'arrow' && inside(s.from) && inside(s.to)) keep.add(s.id)
  return { frame, keep }
}

/** A plain copy of a stored value (Yjs types as their JSON). */
const plainValue = (v: unknown): unknown => (v instanceof Y.AbstractType ? (v.toJSON() as unknown) : v)

/**
 * The snapshot document for an export: a fresh Y.Doc with the kept shapes only (no comments,
 * chat, agents, assistants, history), live frames as cards and internal links removed.
 */
export function buildSnapshot(stateB64: string, opts: SnapshotOptions = {}): Snapshot {
  const source = new Y.Doc()
  Y.applyUpdate(source, fromBase64(stateB64))
  const maps = source.getMap<Y.Map<unknown>>('shapes')
  const shapes: Shape[] = []
  maps.forEach((m, id) => {
    const s = readShape(id, m)
    if (s) shapes.push(s)
  })
  const { frame, keep } = pickShapes(shapes, opts.frame)
  const internal = (url: string) => !opts.keepInternalLinks && isInternalUrl(url, opts.internalHosts)

  const out = new Y.Doc()
  const target = out.getMap<Y.Map<unknown>>('shapes')
  const remote = new Set<string>()
  const picture = (src: unknown): string | undefined => {
    if (typeof src !== 'string' || !src) return undefined
    if (src.startsWith('data:')) return src
    if (!/^https:\/\//i.test(src) || isInternalUrl(src, opts.internalHosts)) return undefined
    remote.add(src)
    return src
  }
  let count = 0
  out.transact(() => {
    const meta = source.getMap<unknown>('meta')
    const name = meta.get('name')
    if (typeof name === 'string') out.getMap<unknown>('meta').set('name', name)
    maps.forEach((m, id) => {
      if (!keep.has(id) || !(m instanceof Y.Map)) return
      const type = m.get('type')
      const copy = new Y.Map<unknown>()
      for (const [key, raw] of m.entries()) {
        if (raw instanceof Y.Text) {
          const text = raw.toString()
          copy.set(key, new Y.Text(key === 'text' ? stripInternalLinks(text, internal) : text))
          continue
        }
        let v = plainValue(raw)
        if (type === 'link' && key === 'live') continue
        if (type === 'link' && key === 'url' && typeof v === 'string' && internal(v)) v = ''
        if (type === 'link' && key === 'favicon') v = picture(v)
        if (type === 'image' && key === 'src') v = picture(v) ?? ''
        if (type === 'frame' && key === 'image' && v && typeof v === 'object') {
          const src = picture((v as { src?: unknown }).src)
          v = src ? { ...(v as object), src } : undefined
        }
        if (key === 'text' && typeof v === 'string') v = stripInternalLinks(v, internal)
        if ((key === 'from' || key === 'to') && v !== undefined) v = readEndpoint(v) ?? undefined
        if (v !== undefined) copy.set(key, v)
      }
      target.set(id, copy)
      count++
    })
  })
  return { state: toBase64(Y.encodeStateAsUpdate(out)), frame, count, remoteImages: [...remote] }
}

/**
 * Replace `https:` pictures in a snapshot with `data:` URLs where `fetchDataUrl` can read them
 * (CORS permitting); the rest stay as they are. Returns the new state and what is still remote.
 */
export async function inlineImages(
  stateB64: string,
  fetchDataUrl: (url: string) => Promise<string | null>
): Promise<{ state: string; remoteImages: string[] }> {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, fromBase64(stateB64))
  const maps = doc.getMap<Y.Map<unknown>>('shapes')
  const wanted = new Set<string>()
  const remote = (v: unknown): v is string => typeof v === 'string' && /^https:\/\//i.test(v)
  maps.forEach(m => {
    for (const key of ['src', 'favicon']) if (remote(m.get(key))) wanted.add(m.get(key) as string)
    const image = m.get('image') as { src?: unknown } | undefined
    if (image && remote(image.src)) wanted.add(image.src)
  })
  const got = new Map<string, string>()
  await Promise.all(
    [...wanted].map(async url => {
      try {
        const data = await fetchDataUrl(url)
        if (data?.startsWith('data:image/')) got.set(url, data)
      } catch {
        // Kept as a URL.
      }
    })
  )
  doc.transact(() => {
    maps.forEach(m => {
      for (const key of ['src', 'favicon']) {
        const v = m.get(key)
        if (remote(v) && got.has(v)) m.set(key, got.get(v))
      }
      const image = m.get('image') as { src?: unknown } | undefined
      if (image && remote(image.src) && got.has(image.src)) m.set('image', { ...image, src: got.get(image.src) })
    })
  })
  // A fresh encode: the replaced URLs leave no trace beyond Yjs's deleted-item markers.
  const clean = new Y.Doc()
  Y.applyUpdate(clean, Y.encodeStateAsUpdate(doc))
  return { state: toBase64(Y.encodeStateAsUpdate(clean)), remoteImages: [...wanted].filter(u => !got.has(u)) }
}

/** The built page's own parts: its inlined styles and module scripts, in order. */
export interface PageTemplate {
  styles: string[]
  scripts: string[]
}

/**
 * Read the template from a built page's `<head>` (the single-file build inlines everything).
 * Throws on a dev page, whose scripts are separate files.
 */
export function readTemplate(doc: Document): PageTemplate {
  const scripts = [...doc.head.querySelectorAll<HTMLScriptElement>('script[type="module"]')]
  if (!scripts.length || scripts.some(s => s.src)) throw new Error('Download as HTML needs the built app (bun run build), not the dev server.')
  const styles = [...doc.head.querySelectorAll<HTMLStyleElement>('style')].map(s => s.textContent ?? '')
  return { styles, scripts: scripts.map(s => s.textContent ?? '') }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** JSON that is safe inside a `<script>` element. */
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export function exportCsp(remoteImages: boolean): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src data: blob:${remoteImages ? ' https:' : ''}`,
    "frame-src 'none'",
    "connect-src 'none'",
    'font-src data:',
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

export const exportFooter = (product: string, by: string, date: string) =>
  `Exported from ${product} by ${by} on ${date}. Confidential — shared with the intended recipients; please do not forward.`

/** The whole exported file. */
export function exportHtml({
  template,
  snapshot,
  title,
  footer,
  remoteImages,
}: {
  template: PageTemplate
  snapshot: ExportSnapshot
  title: string
  footer: string
  remoteImages: boolean
}): string {
  const footerStyle = [
    // Bottom left: between the edge and the tool bar (bottom centre); the zoom bar is bottom right.
    'position:fixed',
    'left:12px',
    'bottom:12px',
    'z-index:2147483647',
    'max-width:max(160px,calc(50vw - 110px))',
    'padding:5px 10px',
    'border-radius:10px',
    'font:11.5px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif',
    'color:var(--ink-3,#555)',
    'background:var(--surface,rgba(255,255,255,.85))',
    'box-shadow:0 1px 3px rgba(0,0,0,.12)',
    'text-align:left',
    'pointer-events:none',
  ].join(';')
  return [
    '<!doctype html>',
    `<html lang="en" data-theme="${snapshot.theme}">`,
    '<head>',
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />',
    '<meta name="color-scheme" content="light dark" />',
    '<meta name="robots" content="noindex" />',
    `<meta http-equiv="Content-Security-Policy" content="${exportCsp(remoteImages)}" />`,
    `<title>${escapeHtml(title)}</title>`,
    `<script type="application/json" id="${EXPORT_ELEMENT_ID}">${scriptJson(snapshot)}</script>`,
    ...template.styles.map(css => `<style>${css}</style>`),
    ...template.scripts.map(js => `<script type="module">${js}</script>`),
    '</head>',
    '<body>',
    '<div id="root"></div>',
    '<div id="web-root"></div>',
    `<div id="canvas-export-footer" role="note" style='${footerStyle}'>${escapeHtml(footer)}</div>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

const fileSafe = (s: string) =>
  s
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '')

/** `<canvas-name>-<frame>-<date>.html` (no frame part for a whole board). */
export function exportFileName(canvasName: string, frameTitle: string | null, date: Date): string {
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const parts = [fileSafe(canvasName) || 'canvas', frameTitle !== null ? fileSafe(frameTitle) || 'frame' : null, day].filter(Boolean)
  return `${parts.join('-')}.html`
}

/** Read the snapshot an exported page carries, or null on any other page. */
export function readExportSnapshot(doc: Document): ExportSnapshot | null {
  const el = doc.getElementById(EXPORT_ELEMENT_ID)
  if (!el) return null
  try {
    const v = JSON.parse(el.textContent ?? '') as ExportSnapshot
    return v && v.format === EXPORT_FORMAT && typeof v.state === 'string' ? v : null
  } catch {
    return null
  }
}
