const entries = [
  './m.mjs',
  './call.mjs',
  './member.mjs',
  './template.mjs',
  './after-binding.mjs',
  './blocks.mjs',
  './removed.mjs',
  './stack.mjs',
];
for (const spec of entries) {
  console.log(`-- ${spec}`);
  try {
    await import(spec);
  } catch (e) {
    console.log(`${e.name}: ${e.message}`);
  }
}
