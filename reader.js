const by = id => document.getElementById(id)
const rows = [...document.querySelectorAll('.chapter')]
const sections = [...document.querySelectorAll('[data-slide]')]
const times = rows.map(row => Number(row.dataset.time))
const video = document.querySelector('video')
const viewer = by('lightbox')
let index = 0
let watching = false
let pendingSeek = null
let touch = null

function urlFor(i, movie) {
  const kind = movie ? '#video' : '#slides'
  return i ? kind + '-' + (i + 1) : kind
}
function page(i) {
  return 'pages/' + (i + 1) + '.png'
}
function update(i, save = true) {
  index = i
  rows.forEach((row, n) => {
    sections[n].hidden = n !== i
    row.href = urlFor(n, watching)
    if (n === i) row.setAttribute('aria-current', 'step')
    else row.removeAttribute('aria-current')
  })
  by('prev').disabled = by('back').disabled = i === 0
  by('next').disabled = by('forward').disabled = i === rows.length - 1
  by('position').textContent = by('page').textContent = (i + 1) + ' / ' + rows.length
  for (const img of [by('slide'), by('big')]) {
    if (img === by('big') && !viewer.open) continue
    img.src = page(i)
    img.alt = sections[i].querySelector('h2').lastChild.textContent
  }
  if (save && location.hash !== urlFor(i, watching)) history.replaceState(null, '', urlFor(i, watching))
}
function play() {
  by('play').hidden = true
  video.play().catch(() => {
    if (watching && video.paused) by('play').hidden = false
  })
}
function show(movie, i, start = false, save = true, resume = false) {
  if (!rows[i]) return
  const sameTime = resume && i === index && video.readyState > 0 && !video.ended && !video.error
  watching = movie
  by('read').setAttribute('aria-pressed', String(!movie))
  by('watch').setAttribute('aria-pressed', String(movie))
  by('bar').hidden = by('zoom').hidden = movie
  video.hidden = !movie
  by('play').hidden = !movie || !video.paused
  by('error').hidden = true
  update(i, save)
  if (!movie) {
    video.pause()
    pendingSeek = null
    return
  }
  if (!video.src || video.error) video.src = 'Agent-Linker.mp4'
  if (!sameTime) {
    video.poster = page(i)
    pendingSeek = times[i]
    if (video.readyState >= 1) seek()
  }
  if (start) play()
}
function seek() {
  if (pendingSeek === null) return
  video.currentTime = pendingSeek
  pendingSeek = null
}
video.onloadedmetadata = seek
video.onplaying = () => { by('play').hidden = true }
video.onended = () => { if (watching) by('play').hidden = false }
video.onerror = () => { if (watching) by('error').hidden = false }
video.ontimeupdate = () => {
  if (!watching || pendingSeek !== null || video.seeking) return
  let n = times.length - 1
  while (n > 0 && video.currentTime + 0.001 < times[n]) n--
  if (index !== n) update(n)
}
by('read').onclick = () => show(false, index)
by('watch').onclick = () => show(true, index, true, true, true)
by('play').onclick = play
rows.forEach((row, i) => {
  row.onclick = e => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    e.preventDefault()
    show(watching, i, watching)
    if (matchMedia('(max-width:840px)').matches) by('media').scrollIntoView({block:'start'})
  }
})
function move(delta) {
  if (!watching && rows[index + delta]) update(index + delta)
}
by('prev').onclick = by('back').onclick = () => move(-1)
by('next').onclick = by('forward').onclick = () => move(1)
by('zoom').onclick = by('expand').onclick = () => {
  viewer.showModal()
  update(index)
  by('close').focus()
}
by('close').onclick = () => viewer.close()
document.addEventListener('keydown', e => {
  if (watching || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault()
    move(e.key === 'ArrowLeft' ? -1 : 1)
  }
})
for (const element of [by('zoom'), by('big')]) {
  element.addEventListener('touchstart', e => {
    touch = e.touches.length === 1 ? e.touches[0] : null
  }, {passive:true})
  element.addEventListener('touchend', e => {
    if (!touch || !e.changedTouches.length || e.touches.length) return
    const dx = e.changedTouches[0].clientX - touch.clientX
    const dy = e.changedTouches[0].clientY - touch.clientY
    touch = null
    if (Math.abs(dx) > Math.max(50, Math.abs(dy) * 1.8)) {
      if (e.cancelable) e.preventDefault()
      move(dx < 0 ? 1 : -1)
    }
  }, {passive:false})
}
function loadLocation() {
  const match = location.hash.match(/^#(video|slides)(?:-([1-9]))?$/)
  if (viewer.open) viewer.close()
  show(match?.[1] === 'video', Number(match?.[2] || 1) - 1, false, false)
}
window.addEventListener('hashchange', loadLocation)
window.addEventListener('beforeprint', () => {
  sections.forEach((section, i) => {
    if (section.querySelector('img')) return
    const image = new Image()
    image.src = page(i)
    image.hidden = true
    section.prepend(image)
  })
})
loadLocation()
