const x = [1]
export { x }
[1, 2].forEach((n) => console.log('after export', n))
console.log('a')
import { log } from './lib.mjs'
(console.log)('after import')
export * from './u.mjs'
`template after export star`.length
export { go as g } from './u.mjs'
;(log)('after export from')
