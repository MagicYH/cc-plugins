// 只支持本项目用到的两层缩进 key: value 子集
function parse(text) {
  const root = {}
  let section = null
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const indented = line.startsWith('  ')
    const [key, ...rest] = line.trim().split(':')
    const value = rest.join(':').trim()
    const parsed = value === '' ? {} : Number.isNaN(Number(value)) ? value : Number(value)
    if (!indented) {
      root[key] = parsed
      section = value === '' ? root[key] : null
    } else if (section) {
      section[key] = parsed
    }
  }
  return root
}

module.exports = { parse }
