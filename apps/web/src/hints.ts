import './hints.css'

// A single noninteractive popover also works inside a modal and clipped toolbars.
const hint = document.createElement('div')
hint.className = 'control-hint'
hint.setAttribute('role', 'tooltip')
hint.popover = 'manual'
let timer = 0
let owner: HTMLElement | null = null
function hide() {
  clearTimeout(timer)
  if (hint.isConnected) hint.hidePopover?.()
  hint.remove()
  owner = null
}
function show(event: Event) {
  const button =
    event.target instanceof Element ? event.target.closest<HTMLElement>('button, a, [data-tip]') : null
  if (!button || button === owner) return
  hide()
  const caption = button.innerText?.trim()
  const icon = !caption || button.classList.contains('icon')
  const text = button.dataset.tip || (icon && button.getAttribute('aria-label'))
  if (!text) return
  // A clipped filename or task title still needs its complete label.
  if (
    text === caption &&
    button.scrollWidth <= button.clientWidth &&
    !Array.from(button.querySelectorAll('span')).some((span) => span.scrollWidth > span.clientWidth)
  )
    return
  owner = button
  timer = window.setTimeout(
    () => {
      if (!button.isConnected || !button.getClientRects().length) return hide()
      const box = button.getBoundingClientRect()
      hint.textContent = text
      ;(button.closest('dialog') ?? document.body).append(hint)
      hint.showPopover?.()
      hint.style.left =
        Math.max(
          6,
          Math.min(innerWidth - hint.offsetWidth - 6, box.left + (box.width - hint.offsetWidth) / 2),
        ) + 'px'
      hint.style.top =
        Math.max(
          6,
          box.bottom + 8 + hint.offsetHeight > innerHeight - 6
            ? box.top - hint.offsetHeight - 8
            : box.bottom + 8,
        ) + 'px'
    },
    event.type === 'focusin' ? 0 : 150,
  )
}
document.addEventListener('pointerover', (event) => {
  if (event.pointerType !== 'touch') show(event)
})
document.addEventListener('focusin', (event) => {
  if (event.target instanceof Element && event.target.matches(':focus-visible')) show(event)
})
document.addEventListener('pointerout', (event) => {
  if (owner && (!(event.relatedTarget instanceof Node) || !owner.contains(event.relatedTarget))) hide()
})
document.addEventListener('focusout', hide)
document.addEventListener('close', hide, true)
document.addEventListener('pointerdown', hide, true)
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key === 'Escape' && hint.isConnected) {
      event.preventDefault()
      event.stopPropagation()
      hide()
    }
  },
  true,
)
window.addEventListener('blur', hide)
window.addEventListener('hashchange', hide)
window.addEventListener('resize', hide)
window.addEventListener('scroll', hide, true)
