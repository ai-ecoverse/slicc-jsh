import { log, obj } from './lib.mjs';
const a = 1
obj.start('member after a number')
log('x')
obj.start('member after a call')
const b = 'b'
console.log(log('member of a call after a string').name)
const c = 'c'
log('member of a call after a string, at the line start').name
