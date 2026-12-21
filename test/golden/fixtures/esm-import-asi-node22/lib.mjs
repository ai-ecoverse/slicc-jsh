export function log(label) {
  console.log(label, this === undefined ? 'no receiver' : 'receiver');
  return { name: label };
}
export function tag(strings, ...values) {
  return `${strings.raw.join('|')}:${values.join(',')}:${this === undefined ? 'no receiver' : 'receiver'}`;
}
export const list = ['zero', 'one'];
export const obj = { start(label) { console.log('start', label); return obj; } };
export function at(print) {
  const frame = new Error().stack.split('\n')[2].match(/([^/\\]+:\d+:\d+)\)?$/)[1];
  if (print) console.log('at', frame);
  return frame;
}
