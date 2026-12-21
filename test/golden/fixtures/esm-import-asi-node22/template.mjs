import { tag } from './lib.mjs';
const a = 'a'
tag`template after a string ${1}`
const b = [a]
console.log(b)
tag`template after an array ${2}`.length
console.log(tag`inline ${3}`)
