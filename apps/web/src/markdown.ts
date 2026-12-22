import MarkdownIt from 'markdown-it'
import katex from 'katex'

const md = new MarkdownIt({ html: false, linkify: false, typographer: false })
const escape = md.utils.escapeHtml
// Reports render with no implicit network requests or active links.
md.disable(['image', 'link', 'autolink'])
function math(src: string, block: boolean, unclosed = false) {
  try {
    if (unclosed) throw Error('缺少结束定界符')
    if (!src.trim()) throw Error('公式为空')
    if (src.length > 8192) throw Error('公式超过长度限制')
    return katex.renderToString(src, {
      displayMode: block,
      output: 'mathml',
      trust: false,
      throwOnError: true,
      maxExpand: 500,
      maxSize: 30,
      strict: 'error',
    })
  } catch (e) {
    const delim = block ? '$$' : '$'
    return (
      '<span class="formula-error"><code>' +
      escape(delim + src + (unclosed ? '' : delim)) +
      '</code> · 公式解析失败，' +
      escape((e as Error).message.slice(0, 180)) +
      '</span>'
    )
  }
}
md.inline.ruler.before('escape', 'inline_math', (state, silent) => {
  const { src, pos } = state
  if (src[pos] !== '$') return false
  const delim = src[pos + 1] === '$' ? '$$' : '$'
  let end = src.indexOf(delim, pos + delim.length)
  while (end > 0 && src[end - 1] === '\\') end = src.indexOf(delim, end + delim.length)
  if (!silent) {
    const token = state.push('formula', 'math', 0)
    token.content = src.slice(pos + delim.length, end < 0 ? undefined : end)
    token.markup = delim
    token.info = end < 0 ? 'unclosed' : ''
  }
  state.pos = end < 0 ? src.length : end + delim.length
  return true
})
md.renderer.rules.formula = (tokens, i) =>
  math(tokens[i].content, tokens[i].markup === '$$', !!tokens[i].info)
export function markdown(text: string, latex: boolean) {
  if (latex && !text.includes('$')) {
    const src = text.trim().replace(/^\\\[|\\\]$/g, '')
    return math(src, true)
  }
  try {
    return md.render(text).replace(/ style="[^"]*"/g, '')
  } catch {
    return '<pre>' + escape(text) + '</pre>'
  }
}
