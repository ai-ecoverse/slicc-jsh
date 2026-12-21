import { log, tag, list } from './lib.mjs';
const called = log
('paren after an import')
console.log(called)
const indexed = list
[1]
console.log(indexed)
const tagged = tag
`template after an import ${4}`
console.log(tagged)
console.log('x')
log
('paren after an import at the line start')
console.log('y')
list
[0]
console.log('z')
tag
`template after an import at the line start ${5}`.length
