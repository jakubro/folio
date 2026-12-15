/** Links to any block: a mark beside the block under the pointer, and landing where such a link points. */

import { must } from '../checks.ts'
import { copyButton } from './copy.ts'
import { reveal } from './folds.ts'
import { ICONS } from './icons.ts'
import { href } from './tree.ts'

const MARGIN_PX = 24

export class BlockLinks {
  readonly #main: HTMLElement
  readonly #mark = document.createElement('a')
  readonly #past = document.createElement('a')
  readonly #why = document.createElement('button')
  readonly #gone = document.createElement('p')
  readonly #copy = copyButton(
    () => (this.#block && this.copyOf(this.#block)) ?? '',
    'Copy this block as markdown',
    'block-copy',
  )
  #block: HTMLElement | undefined
  #placed = ''
  #pointer: { x: number; y: number } | undefined
  /** Opens where the block under the pointer came from. */
  onProvenance: (block: HTMLElement, button: HTMLElement) => void = () => {}
  onVersions: (block: HTMLElement, button: HTMLElement) => void = () => {}
  copies: (block: HTMLElement) => boolean = () => false
  copyOf: (block: HTMLElement) => string | undefined = () => undefined

  constructor(main: HTMLElement) {
    this.#main = main
    this.#mark.className = 'block-link'
    this.#mark.hidden = true
    this.#gone.className = 'block-gone'
    this.#gone.textContent = 'The block this link points to is no longer on this page.'
    this.#gone.hidden = true
    main.prepend(this.#gone)
    this.#past.className = 'block-history'
    this.#past.innerHTML = ICONS.clock
    this.#past.title = "This block's past versions"
    this.#past.hidden = true
    this.#past.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
        return
      }

      event.preventDefault()

      if (this.#block) {
        this.onVersions(this.#block, this.#past)
      }
    })
    this.#why.className = 'block-provenance'
    this.#why.type = 'button'
    this.#why.innerHTML = ICONS.info
    this.#why.title = 'Where this block came from'
    this.#why.hidden = true
    this.#why.addEventListener(
      'click',
      () => this.#block && this.onProvenance(this.#block, this.#why),
    )
    this.#copy.hidden = true
    main.append(this.#mark, this.#past, this.#why, this.#copy)
    main.addEventListener('pointerover', event => this.#over(event))
    main.addEventListener('pointermove', event => this.#over(event))
    main.addEventListener('pointerleave', () => this.#left())
    // A leave is lost when the element under the pointer is replaced while it is there.
    document.addEventListener('pointerover', event => {
      if (!(event.target instanceof Node && main.contains(event.target))) {
        this.#left()
      }
    })
    // A pointer at rest sends no event, so the block under it is found again where it stays.
    document.addEventListener('folio:redraw', () => {
      const pointer = this.#pointer
      const on = pointer && document.elementFromPoint(pointer.x, pointer.y)
      // A button can stand below a short block, so one under the pointer keeps its block.
      const kept = on && this.#isButton(on) ? this.#block?.dataset.folioId : undefined
      this.#hide()
      const block = kept === undefined ? undefined : this.find(`#^${encodeURIComponent(kept)}`)
      const element = pointer && document.elementFromPoint(pointer.x, pointer.y)

      if (block) {
        this.#show(block)
      } else if (pointer && element && main.contains(element)) {
        this.#point(element, pointer.y)
      }
    })
    this.#mark.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
        return
      }

      event.preventDefault()
      this.gone(false)

      if (this.#block) {
        history.replaceState(history.state, '', this.#mark.hash)
        landOn(this.#block)
      }
    })
  }

  /** The block an address's `#^<id>` names: null when it is gone, undefined for any other address. */
  find(hash: string): HTMLElement | null | undefined {
    const id = fragmentOf(hash)

    return id.startsWith('^')
      ? this.#main.querySelector<HTMLElement>(
          `.markdown-body [data-folio-id="${CSS.escape(id.slice(1))}"]`,
        )
      : undefined
  }

  gone(shown: boolean): void {
    this.#gone.hidden = !shown
  }

  #over({ target, clientX, clientY }: PointerEvent): void {
    this.#pointer = { x: clientX, y: clientY }
    this.#point(target as Element, clientY)
  }

  #point(element: Element, clientY: number): void {
    if (this.#isButton(element)) {
      return
    }

    const block =
      element.closest<HTMLElement>('.markdown-body [data-folio-id]') ??
      (element.closest('.mark-panel, .table-panel') ? undefined : this.#levelWith(clientY))

    if (block === undefined) {
      this.#hide()
    } else if (block) {
      this.#show(block)
    }
  }

  /** The block level with a height on the screen: null between two blocks, undefined past them all. */
  #levelWith(y: number): HTMLElement | null | undefined {
    const box = this.#main.querySelector(':scope > .markdown-body')?.getBoundingClientRect()

    if (!box || y < box.top || y >= box.bottom) {
      return undefined
    }

    // A block narrower than the page, such as a table, does not reach its right edge.
    for (const x of [box.right - 1, box.left + 1]) {
      const block = document
        .elementFromPoint(x, y)
        ?.closest<HTMLElement>('.markdown-body [data-folio-id]')

      if (block) {
        return block
      }
    }

    return null
  }

  #show(block: HTMLElement): void {
    const article = must(block.closest('.markdown-body'), 'the page text around a block')
    const box = article.getBoundingClientRect()
    const placed = `${block.getBoundingClientRect().top + scrollY} ${box.left} ${box.right}`
    // A heading carries its own link mark, so only its provenance is offered here.
    const heading = block.matches('h1, h2, h3, h4, h5, h6')

    if (block === this.#block && placed === this.#placed) {
      return
    }

    this.#placed = placed

    this.#block?.classList.remove('pointed')
    block.classList.toggle('pointed', heading)
    // Placed against the document: a positioned ancestor would change how the article's text is drawn.
    this.#block = block
    this.#mark.href = `#^${encodeURIComponent(block.dataset.folioId ?? '')}`
    this.#mark.setAttribute('aria-label', 'Link to this block')
    this.#mark.style.top = `${block.getBoundingClientRect().top + scrollY}px`
    this.#mark.style.left = `${article.getBoundingClientRect().left + scrollX - MARGIN_PX}px`
    this.#mark.hidden = heading
    this.#past.href = `${href(block.dataset.folioSource ?? '')}?history&block=${encodeURIComponent(block.dataset.folioId ?? '')}`
    this.#past.style.top = this.#mark.style.top
    this.#past.style.left = `${article.getBoundingClientRect().right + scrollX}px`
    this.#past.hidden = heading
    this.#why.style.top = `calc(${this.#mark.style.top} + ${heading ? 0 : 1.25}em)`
    this.#why.style.left = this.#past.style.left
    this.#why.hidden = false
    this.#copy.style.top = `calc(${this.#mark.style.top} + ${heading ? 1.25 : 2.5}em)`
    this.#copy.style.left = this.#past.style.left
    this.#copy.hidden = !this.copies(block)
  }

  #isButton(element: Element): boolean {
    return (
      element === this.#mark ||
      this.#past.contains(element) ||
      this.#why.contains(element) ||
      this.#copy.contains(element)
    )
  }

  #left(): void {
    this.#pointer = undefined
    this.#hide()
  }

  #hide(): void {
    this.#block?.classList.remove('pointed')
    this.#block = undefined
    this.#placed = ''
    this.#mark.hidden = true
    this.#past.hidden = true
    this.#why.hidden = true
    this.#copy.hidden = true
  }
}

/** The forced reflow between removing and adding the class replays the fade on a second landing. */
export function landOn(block: HTMLElement): void {
  reveal(block)
  block.scrollIntoView()
  block.classList.remove('landed')
  void block.offsetWidth
  block.classList.add('landed')
  block.addEventListener('animationend', () => block.classList.remove('landed'), { once: true })
}

/** An address's fragment as text: one holding an escape that does not decode is read as written. */
export function fragmentOf(hash: string): string {
  try {
    return decodeURIComponent(hash.slice(1))
  } catch {
    return hash.slice(1)
  }
}
