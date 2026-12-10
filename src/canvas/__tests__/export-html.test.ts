// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { fromBase64, toBase64 } from '../base64'
import { CanvasStore } from '../doc'
import {
  EXPORT_ELEMENT_ID,
  buildSnapshot,
  exportCsp,
  exportFileName,
  exportFooter,
  exportHtml,
  inlineImages,
  isInternalUrl,
  readExportSnapshot,
  readTemplate,
  stripInternalLinks,
  type ExportSnapshot,
} from '../export-html'

const PNG = 'data:image/png;base64,iVBORw0KGgo='

function board() {
  const doc = new Y.Doc()
  const store = new CanvasStore(doc)
  doc.getMap('meta').set('name', 'RGS Notes')
  store.create({ type: 'frame', id: 'page', x: 0, y: 0, w: 1000, h: 800, title: 'Edition 21' })
  store.create({ type: 'text', id: 'head', x: 20, y: 20, w: 400, h: 40, text: 'See [the session](https://rgs.apps.exowatt.com/s/1) and https://example.com/a.' })
  store.create({ type: 'sticky', id: 'note', x: 500, y: 20, text: 'raw https://canvas.dev.exowatt.com/#/c/x, ok' })
  store.create({ type: 'image', id: 'pic', x: 20, y: 100, w: 200, h: 100, src: PNG, naturalW: 2, naturalH: 1 })
  store.create({ type: 'link', id: 'rgs', x: 20, y: 300, url: 'https://rgs.apps.exowatt.com/sessions/1', title: 'Session' })
  store.create({ type: 'link', id: 'vid', x: 400, y: 300, url: 'https://www.youtube.com/embed/abc', title: 'Video', live: true } as never)
  store.create({ type: 'arrow', id: 'a1', from: { ref: 'head' }, to: { ref: 'note' } })
  store.create({ type: 'sticky', id: 'outside', x: 2000, y: 0, text: 'elsewhere' })
  store.create({ type: 'arrow', id: 'a2', from: { ref: 'note' }, to: { ref: 'outside' } })
  // Things an external copy never carries.
  doc.getMap('comments').set('t1', new Y.Map())
  doc.getArray('chat').push([{ text: 'private' }])
  doc.getMap('assistants').set('bot', { name: 'Bot', chat: 'https://bot.apps.exowatt.com/chat', addedAt: 1 })
  return { doc, state: toBase64(Y.encodeStateAsUpdate(doc)) }
}

const open = (b64: string) => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, fromBase64(b64))
  return doc
}

describe('isInternalUrl', () => {
  it('knows internal app, dev and private hosts', () => {
    expect(isInternalUrl('https://rgs.apps.exowatt.com/x')).toBe(true)
    expect(isInternalUrl('https://canvas.dev.exowatt.com/#/c/1')).toBe(true)
    expect(isInternalUrl('http://provisioning-api.lab.exowatt.internal:8000')).toBe(true)
    expect(isInternalUrl('http://192.168.56.10/')).toBe(true)
    expect(isInternalUrl('http://localhost:5173')).toBe(true)
    expect(isInternalUrl('https://exowatt.com/')).toBe(false)
    expect(isInternalUrl('https://example.com/')).toBe(false)
    expect(isInternalUrl('https://my.server.test/', ['my.server.test'])).toBe(true)
    expect(isInternalUrl('not a url')).toBe(false)
  })
})

describe('stripInternalLinks', () => {
  const internal = (u: string) => isInternalUrl(u)
  it('keeps a markdown link label and drops a bare internal URL, leaving public ones', () => {
    expect(stripInternalLinks('See [the session](https://rgs.apps.exowatt.com/s/1) and https://example.com/a.', internal)).toBe('See the session and https://example.com/a.')
    expect(stripInternalLinks('raw https://canvas.dev.exowatt.com/#/c/x, ok', internal)).toBe('raw [internal link], ok')
    expect(stripInternalLinks('[public](https://example.com)', internal)).toBe('[public](https://example.com)')
  })
})

describe('buildSnapshot', () => {
  it('exports a frame with what lies inside it, and nothing private', () => {
    const { state } = board()
    const snap = buildSnapshot(state, { frame: 'page' })
    expect(snap.frame?.title).toBe('Edition 21')
    const doc = open(snap.state)
    const shapes = doc.getMap<Y.Map<unknown>>('shapes')
    expect([...shapes.keys()].sort()).toEqual(['a1', 'head', 'note', 'page', 'pic', 'rgs', 'vid'])
    expect(doc.getMap('comments').size).toBe(0)
    expect(doc.getArray('chat').length).toBe(0)
    expect(doc.getMap('assistants').size).toBe(0)
    expect(doc.getMap('meta').get('name')).toBe('RGS Notes')
    expect(String(shapes.get('head')!.get('text'))).toBe('See the session and https://example.com/a.')
    expect(shapes.get('head')!.get('text')).toBeInstanceOf(Y.Text)
    expect(shapes.get('rgs')!.get('url')).toBe('')
    expect(shapes.get('vid')!.get('live')).toBeUndefined()
    expect(shapes.get('vid')!.get('url')).toBe('https://www.youtube.com/embed/abc')
    expect(shapes.get('pic')!.get('src')).toBe(PNG)
    expect(snap.remoteImages).toEqual([])
  })

  it('exports the whole board, keeping internal links when asked', () => {
    const { state } = board()
    const snap = buildSnapshot(state, { keepInternalLinks: true })
    const shapes = open(snap.state).getMap<Y.Map<unknown>>('shapes')
    expect(snap.frame).toBeNull()
    expect(shapes.size).toBe(9)
    expect(shapes.get('rgs')!.get('url')).toBe('https://rgs.apps.exowatt.com/sessions/1')
  })

  it('carries no deleted history from the source board', () => {
    const { doc } = board()
    const store = new CanvasStore(doc)
    store.update('note', { text: 'secret draft' })
    store.update('note', { text: 'final' })
    const snap = buildSnapshot(toBase64(Y.encodeStateAsUpdate(doc)), { frame: 'page' })
    expect(atob(snap.state)).not.toContain('secret draft')
  })

  it('drops internal pictures, lists public remote ones and rejects a missing frame', () => {
    const { doc } = board()
    const store = new CanvasStore(doc)
    store.create({ type: 'image', id: 'pub', x: 30, y: 400, src: 'https://example.com/a.png', naturalW: 10, naturalH: 10 })
    store.create({ type: 'image', id: 'int', x: 30, y: 500, src: 'https://files.apps.exowatt.com/a.png', naturalW: 10, naturalH: 10 })
    const state = toBase64(Y.encodeStateAsUpdate(doc))
    const snap = buildSnapshot(state, { frame: 'page' })
    expect(snap.remoteImages).toEqual(['https://example.com/a.png'])
    expect(open(snap.state).getMap<Y.Map<unknown>>('shapes').get('int')!.get('src')).toBe('')
    expect(() => buildSnapshot(state, { frame: 'nope' })).toThrow(/no longer on the canvas/)
  })
})

describe('inlineImages', () => {
  it('replaces fetchable pictures with data URLs and reports the rest', async () => {
    const doc = new Y.Doc()
    const store = new CanvasStore(doc)
    store.create({ type: 'image', id: 'a', src: 'https://example.com/a.png', naturalW: 1, naturalH: 1 })
    store.create({ type: 'image', id: 'b', src: 'https://example.com/b.png', naturalW: 1, naturalH: 1 })
    const out = await inlineImages(toBase64(Y.encodeStateAsUpdate(doc)), async url => (url.endsWith('a.png') ? PNG : null))
    const shapes = open(out.state).getMap<Y.Map<unknown>>('shapes')
    expect(shapes.get('a')!.get('src')).toBe(PNG)
    expect(out.remoteImages).toEqual(['https://example.com/b.png'])
  })
})

describe('exportHtml', () => {
  const snapshot: ExportSnapshot = {
    format: 'canvas-html',
    version: 1,
    name: 'RGS </script> Notes',
    focus: 'page',
    state: 'AAA=',
    theme: 'light',
    exportedAt: '2026-12-10T00:00:00.000Z',
    exportedBy: 'Tim',
  }

  it('writes one page: no connections, the snapshot readable back, a confidential footer', () => {
    const html = exportHtml({
      template: { styles: ['body{margin:0}'], scripts: ['console.log(1)'] },
      snapshot,
      title: 'Edition <21>',
      footer: exportFooter('Exowatt Canvas', 'Tim Child', 'Dec 10, 2026'),
      remoteImages: false,
    })
    expect(html).toContain("connect-src 'none'")
    expect(html).toContain("frame-src 'none'")
    expect(html).not.toContain('img-src data: blob: https:')
    expect(html).toContain('<title>Edition &lt;21&gt;</title>')
    expect(html).not.toContain('RGS </script>')
    expect(html).toContain('Exported from Exowatt Canvas by Tim Child on Dec 10, 2026. Confidential')
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.getElementById(EXPORT_ELEMENT_ID)).not.toBeNull()
    expect(readExportSnapshot(doc)).toEqual(snapshot)
    expect(readTemplate(doc)).toEqual({ styles: ['body{margin:0}'], scripts: ['console.log(1)'] })
  })

  it('allows https pictures only when some could not be inlined', () => {
    expect(exportCsp(true)).toContain('img-src data: blob: https:')
  })

  it('refuses a dev page and reads nothing from an ordinary one', () => {
    const doc = new DOMParser().parseFromString('<head><script type="module" src="/src/web/main.tsx"></script></head>', 'text/html')
    expect(() => readTemplate(doc)).toThrow(/built app/)
    expect(readExportSnapshot(doc)).toBeNull()
  })
})

describe('exportFileName', () => {
  it('is <canvas>-<frame>-<date>.html', () => {
    const d = new Date(2026, 11, 10)
    expect(exportFileName("Tim Child's RGS Notes · Thu Dec 10, 2026", 'Edition 21 · Thu Dec 10, 2026', d)).toBe('Tim-Child-s-RGS-Notes-Thu-Dec-10-2026-Edition-21-Thu-Dec-10-2026-2026-12-10.html')
    expect(exportFileName('Plan', null, d)).toBe('Plan-2026-12-10.html')
  })
})
