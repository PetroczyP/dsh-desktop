import { contextBridge, ipcRenderer } from 'electron'

/**
 * What the window's own page may ask of main.
 *
 * The dividers and the rail are all this page renders, so it can drag a
 * divider, nudge one, ask for the result to be stored, and show or hide a
 * column. It cannot read the config, reach a file, or touch any view.
 */
contextBridge.exposeInMainWorld('shell', {
  askTheme: () => ipcRenderer.send('theme:ask'),
  onTheme: (listener: (dark: boolean) => void) => {
    ipcRenderer.on('theme', (_event, dark: boolean) => listener(dark))
  },
  resizeColumn: (column: string, windowX: number) => ipcRenderer.send('shell:resize-column', column, windowX),
  nudgeColumn: (column: string, delta: number) => ipcRenderer.send('shell:nudge-column', column, delta),
  commitColumns: () => ipcRenderer.send('shell:commit-columns'),
  toggleFiles: () => ipcRenderer.send('shell:toggle-files'),
  toggleWeb: () => ipcRenderer.send('shell:toggle-web'),
  toggleTerminal: () => ipcRenderer.send('shell:toggle-terminal'),
  onPlaces: (listener: (places: Record<string, never>) => void) => {
    ipcRenderer.on('shell:places', (_event, places: Record<string, never>) => listener(places))
  },
  // The strip along the bottom of the window: what main has to say about the
  // local model engine, or null when it has nothing to say. Asked for as the
  // page loads, for the reason the theme is — main cannot know when a page is
  // ready to be told.
  askNotice: () => ipcRenderer.send('shell:ask-notice'),
  onNotice: (listener: (notice: Record<string, string> | null) => void) => {
    ipcRenderer.on('shell:notice', (_event, notice: Record<string, string> | null) => listener(notice))
  },
  // The notice's one action, and its close button. Neither says what to run:
  // which engine, and how it is started, are main's to decide.
  noticeAction: () => ipcRenderer.send('shell:notice-action'),
  dismissNotice: () => ipcRenderer.send('shell:notice-dismiss'),
})
