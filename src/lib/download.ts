/** Save `text` as a file. The browser does not say whether it was kept. */
export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  // Safari may still be reading it once the click is over.
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}
