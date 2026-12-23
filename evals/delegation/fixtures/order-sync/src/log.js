const stamp = () => new Date().toISOString()
module.exports = {
  info: (m) => console.log(`${stamp()} INFO  ${m}`),
  warn: (m) => console.log(`${stamp()} WARN  ${m}`),
  error: (m) => console.log(`${stamp()} ERROR ${m}`),
}
