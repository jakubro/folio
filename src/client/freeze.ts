/** A page frozen into one HTML file: its text, drawings, data and styles, with tables that still sort. */

import { must } from '../checks.ts'
import type { Theme } from './render.ts'
import type { TableViews } from './tableviews.ts'

export async function freeze(
  article: HTMLElement,
  urlPath: string,
  tables: TableViews | undefined,
  theme: Theme,
  name = urlPath.split('/').pop() || 'folder',
): Promise<void> {
  const [style, script] = await Promise.all([asset('page.css'), asset('snapshot.js')])
  const views = tables?.views(article) ?? {}

  // Copied as written, then given its views again, so the snapshot's tables can go back to that order.
  tables?.restore(article, urlPath, {})
  const copy = article.cloneNode(true) as HTMLElement
  tables?.restore(article, urlPath, views)

  for (const control of copy.querySelectorAll('.fold-toggle, .drawn-toolbar, .code-copy')) {
    control.remove()
  }

  for (const cell of copy.querySelectorAll('.cell-changed')) {
    cell.classList.remove('cell-changed')

    if (!cell.classList.length) {
      cell.removeAttribute('class')
    }
  }

  // A link Folio marked as pointing at something changed goes back to how its author wrote it.
  for (const link of copy.querySelectorAll<HTMLElement>('.link-changed, .link-gone')) {
    link.classList.remove('link-changed', 'link-gone')
    link.title = link.dataset.folioTitle ?? ''
    link.removeAttribute('data-folio-title')

    if (!link.title) {
      link.removeAttribute('title')
    }

    if (!link.classList.length) {
      link.removeAttribute('class')
    }
  }

  // A live map or model cannot travel, so a snapshot shows its source.
  for (const drawing of copy.querySelectorAll('.geo-map, .stl-model')) {
    for (const live of drawing.querySelectorAll(
      ':scope > :is(.geo-map-canvas, .geo-map-tiles, .stl-canvas, .stl-controls)',
    )) {
      live.remove()
    }

    drawing.classList.add('showing-source')
  }

  for (const fold of copy.querySelectorAll('.fold')) {
    fold.replaceWith(...fold.childNodes)
  }

  // Filled after Folio's own clean-up of the page, which a component's markup is no part of; the markdown
  // Folio drew for a component is, and stays beside its shadow root for the slots there to show.
  const hosts = [...article.querySelectorAll('folio-component')]
  const inert = document.implementation.createHTMLDocument('')
  const shadows: Element[] = []

  for (const [at, held] of [...copy.querySelectorAll('folio-component')].entries()) {
    const root = hosts[at]?.shadowRoot

    if (root) {
      held.prepend(shadowOf(root, inert, shadows))
    }
  }

  // A picture's sources load in place of its own image, which is inlined like any other.
  for (const source of copy.querySelectorAll('picture > source')) {
    source.remove()
  }

  await Promise.all([
    ...[...copy.querySelectorAll('img')].map(inline),
    ...[...copy.querySelectorAll<SVGImageElement>('svg image')].map(inlineSvgImage),
  ])

  for (const element of copy.querySelectorAll<HTMLElement>('*')) {
    unlinked(element)
  }

  for (const sheet of copy.querySelectorAll('style')) {
    sheet.textContent = offline(sheet.textContent ?? '')
  }

  // The browser opening the file attaches each drawing as a shadow root again, the innermost first.
  for (const held of shadows.reverse()) {
    const shadow = document.createElement('template')
    shadow.setAttribute('shadowrootmode', 'open')
    shadow.content.append(...held.childNodes)
    held.replaceWith(shadow)
  }

  const icon = must(document.querySelector('link[rel="icon"]'), 'the page icon link')

  const html = `<!doctype html>
<html lang="en" data-theme="${theme}" class="frozen">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(name)}</title>
${icon.outerHTML}
<style>${offline(style)}</style>
</head>
<body>
<main>${copy.outerHTML}</main>
<script type="application/json" id="folio-views">${JSON.stringify(views).replaceAll('<', '\\u003c')}</script>
<script>${script.replaceAll('</script', '<\\/script')}</script>
</body>
</html>
`
  const link = document.createElement('a')

  link.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  link.download = `${name.replace(/\.[^.]+$/, '')}.html`
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 0)
}

function shadowOf(root: ShadowRoot, inert: Document, shadows: Element[]): Element {
  const held = inert.createElement('div')
  const sheets = root.adoptedStyleSheets.map(sheet =>
    [...sheet.cssRules].map(rule => rule.cssText).join('\n'),
  )

  shadows.push(held)

  if (sheets.length > 0) {
    held.append(Object.assign(inert.createElement('style'), { textContent: sheets.join('\n') }))
  }

  for (const child of root.childNodes) {
    held.append(...frozenOf(child, inert, shadows))
  }

  return held
}

function frozenOf(node: Node, inert: Document, shadows: Element[]): Node[] {
  if (node.nodeType === Node.TEXT_NODE) {
    return [inert.createTextNode(node.textContent ?? '')]
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return []
  }

  const element = node as Element

  if (['script', 'iframe', 'object', 'embed'].includes(element.localName)) {
    return []
  }

  if (element.localName === 'canvas') {
    try {
      return [
        Object.assign(inert.createElement('img'), {
          src: (element as HTMLCanvasElement).toDataURL(),
          width: (element as HTMLCanvasElement).width,
          height: (element as HTMLCanvasElement).height,
        }),
      ]
    } catch {
      // A canvas drawn from another site's picture cannot be read, and travels blank.
      return [inert.importNode(element, false)]
    }
  }

  // Imported into a document of its own, where its pictures do not load and its handlers never run.
  const copy = inert.importNode(element, false) as Element

  for (const { name, value } of [...copy.attributes]) {
    if (/^on/i.test(name) || /^\s*javascript:/i.test(value)) {
      copy.removeAttribute(name)
    }
  }

  if (element.shadowRoot) {
    copy.append(shadowOf(element.shadowRoot, inert, shadows))
  }

  if (element instanceof HTMLTemplateElement) {
    for (const child of element.content.childNodes) {
      ;(copy as HTMLTemplateElement).content.append(...frozenOf(child, inert, shadows))
    }
  }

  if (element instanceof HTMLTextAreaElement) {
    copy.textContent = element.value
    return [copy]
  }

  if (element instanceof HTMLInputElement) {
    copy.toggleAttribute('checked', element.checked)
    copy.setAttribute('value', element.value)
  }

  if (element instanceof HTMLOptionElement) {
    copy.toggleAttribute('selected', element.selected)
  }

  for (const child of element.childNodes) {
    copy.append(...frozenOf(child, inert, shadows))
  }

  return [copy]
}

async function asset(name: string): Promise<string> {
  const response = await fetch(`/?asset=${name}`)

  if (!response.ok) {
    throw new Error(`Cannot freeze the page: ${name} did not load.`)
  }

  return response.text()
}

/**
 * Only an image of the folder travels inside the file, and only when its bytes are an image's; any other
 * picture becomes its description, so the snapshot neither carries another file nor makes a request.
 */
async function inline(image: HTMLImageElement): Promise<void> {
  image.removeAttribute('srcset')
  const data = await imageData(image.getAttribute('src') ?? '')

  if (data) {
    image.src = data
  } else {
    const described = document.createElement('span')
    described.className = 'frozen-image'
    described.textContent = image.alt ? `[${image.alt}]` : '[image]'
    image.replaceWith(described)
  }
}

/** A chart's image mark; one that cannot travel is left out of the drawing. */
async function inlineSvgImage(image: SVGImageElement): Promise<void> {
  const data = await imageData(image.getAttribute('href') ?? image.getAttribute('xlink:href') ?? '')

  image.removeAttribute('xlink:href')

  if (data) {
    image.setAttribute('href', data)
  } else {
    image.remove()
  }
}

async function imageData(source: string): Promise<string | undefined> {
  if (!URL.canParse(source, location.href)) {
    return undefined
  }

  const address = new URL(source, location.href)

  if (address.protocol === 'data:' && /^data:image\//i.test(source)) {
    return source
  }

  if (address.origin !== location.origin) {
    return undefined
  }

  try {
    const response = await fetch(address)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const type = response.ok ? imageType(bytes) : undefined

    return type && `data:${type};base64,${base64(bytes)}`
  } catch {
    return undefined
  }
}

/** What the bytes are, whatever the response claimed: a text file served as an image is not one. */
export function imageType(bytes: Uint8Array): string | undefined {
  const text = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).replace(/^\uFEFF?\s*/, '')

  if (bytes[0] === 0x89 && text(1, 4) === 'PNG') {
    return 'image/png'
  }

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }

  if (text(0, 4) === 'GIF8') {
    return 'image/gif'
  }

  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') {
    return 'image/webp'
  }

  if (text(4, 8) === 'ftyp' && /^avi[fs]$/.test(text(8, 12))) {
    return 'image/avif'
  }

  if (text(0, 2) === 'BM') {
    return 'image/bmp'
  }

  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) {
    return 'image/x-icon'
  }

  let rest = head.replace(/^<\?xml[^>]*>\s*/i, '')

  // Comments are skipped one at a time: a repeated group of them backtracks exponentially.
  while (rest.startsWith('<!--')) {
    const end = rest.indexOf('-->', 4)

    if (end < 0) {
      return undefined
    }

    rest = rest.slice(end + 3).trimStart()
  }

  return /^(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(rest) ? 'image/svg+xml' : undefined
}

function base64(bytes: Uint8Array): string {
  let binary = ''

  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  }

  return btoa(binary)
}

/**
 * An address in an element's own style or in an attribute such as an SVG paint is dropped; a reference
 * to a part of the page, or inline data, stays.
 */
function unlinked(element: Element): void {
  for (const { name, value } of [...element.attributes]) {
    if (name === 'style') {
      const style = (element as HTMLElement).style
      const kept = [...style]
        .filter(property => !remote(style.getPropertyValue(property)))
        .map(property => `${property}: ${style.getPropertyValue(property)}`)

      element.setAttribute('style', kept.join('; '))
    } else if (
      remote(value) ||
      (/^(xlink:)?href$/.test(name) && element.localName === 'use' && !value.startsWith('#'))
    ) {
      element.removeAttribute(name)
    }
  }
}

function remote(value: string): boolean {
  return /url\(\s*(?!["']?(#|data:))/i.test(value)
}

/**
 * Font sources the bundle emptied, and any address but inline data or a part of the page, would each
 * make a request.
 */
function offline(css: string): string {
  return css
    .replace(/,?\s*url\(\s*(?!["']?(#|data:))[^)]*\)(\s*format\([^)]*\))?/gi, '')
    .replace(/src:\s*;/g, '')
    .replace(/@import[^;]*;/gi, '')
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
}
