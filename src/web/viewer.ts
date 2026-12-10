/**
 * The viewer an exported page boots into (`canvas/export-html.ts`): no IndexedDB, no server,
 * no sign-in — the board's own renderer drawing the snapshot the file carries, read-only.
 * It listens as the page's host before the page module runs, so it hears `ready`.
 */
import type { ExportSnapshot } from '../canvas/export-html'
import { hostDouble } from '../host-bridge'
import { FIT_ALL, fitAllWhenPresent, focusWhenPresent } from './focus'

export async function startViewer(snapshot: ExportSnapshot) {
  const double = hostDouble()
  let started = false
  const start = () => {
    if (started) return
    started = true
    const api = window.copperCanvas
    if (!api) return
    api.theme(snapshot.theme)
    api.init({
      docId: `export:${snapshot.exportedAt}`,
      name: snapshot.name,
      kind: 'personal',
      me: { id: 'viewer', name: 'Viewer', color: '#6b7280' },
      state: snapshot.state,
      online: false,
      readOnly: true,
      place: 'in this file',
    })
    if (snapshot.focus) focusWhenPresent(api, snapshot.focus, { onGiveUp: () => api.zoomTo([], FIT_ALL) })
    else fitAllWhenPresent(api)
  }
  double.onMessage = msg => {
    if (msg.type === 'ready') setTimeout(start, 0)
    else if (msg.type === 'openUrl') window.open(msg.url, '_blank', 'noopener,noreferrer')
  }
  document.title = document.title || snapshot.name
  await import('../main')
  if (double.messages.some(m => m.type === 'ready')) setTimeout(start, 0)
}
