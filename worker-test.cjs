const { Worker } = require('node:worker_threads');
try {
  const w = new Worker("console.log('worker ok')", { eval: true });
  w.on('error', (e) => console.log('worker err', e.code || e.message));
  w.on('exit', (c) => console.log('worker exit', c));
} catch (e) {
  console.log('throw', e.code || e.message);
}
setTimeout(() => {}, 1200);
