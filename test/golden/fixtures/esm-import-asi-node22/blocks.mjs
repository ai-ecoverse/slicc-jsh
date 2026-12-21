import assert from 'node:assert';
import { log, obj, tag } from './lib.mjs';
const loader = {
  load() {
    obj.start('load')

    assert(true)
    log('method body')
  },
};
loader.load()
function strict() {
  'use strict'
  log('after a directive')
}
strict()
{
  const a = 1
  log('block')
}
switch (1) {
  case 1:
    obj.start('case')
    log('switch case')
}
class K {
  static {
    const a = 1
    log('static block')
  }
}
const arrow = () => {
  const a = 1
  tag`arrow body ${6}`
}
console.log(arrow())
if (false) log('if never')
else log('else')
for (const i of []) log('for never')
while (false) log('while never')
label: log('label')
do log('do once')
while (false)
