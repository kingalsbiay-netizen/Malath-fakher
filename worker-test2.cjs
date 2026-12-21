const cp = require('node:child_process');
const origSpawn = cp.spawn;
cp.spawn = function (...args) {
  console.log('SPAWN CALLED:', String(args[0]).slice(0, 120), JSON.stringify(args[1] || []).slice(0, 200));
  return origSpawn.apply(this, args);
};
const origFork = cp.fork;
cp.fork = function (...args) {
  console.log('FORK CALLED:', String(args[0]).slice(0, 120), JSON.stringify(args[1] || []).slice(0, 200));
  return origFork.apply(this, args);
};
try {
  process.chdir('C:/Users/ASUS/Desktop/mlaz fakhir/apps/web');
  process.argv = ['node', 'next', 'build'];
  require('C:/Users/ASUS/Desktop/mlaz fakhir/node_modules/next/dist/bin/next');
} catch (e) {
  console.log('TOP ERR', e.code, e.syscall);
}
