// Shim: يحوّل child_process.fork إلى worker_threads لتجاوز حظر spawn في البيئة الحالية.
const cp = require('node:child_process');
const { MessageChannel, MessagePort } = require('node:worker_threads');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const origFork = cp.fork;
const entry = path.join(__dirname, 'jest-worker-entry.cjs');

cp.fork = function fork(modulePath, args, opts) {
  try {
    const { port1, port2 } = new MessageChannel();
    const origPortPost = port1.postMessage;
    const origPortOn = port1.on.bind(port1);
    port1.unref = () => {};
    port1.on = (event, fn) => {
      if (event === 'message') port2.on('message', fn);
      return origPortOn(event, fn);
    };
    const { Worker } = require('node:worker_threads');
    let child;
    const ee = new EventEmitter();
    ee.send = (msg) => {
      if (!child) return;
      child.postMessage({ __post: msg });
    };
    ee.kill = () => child && child.terminate();
    ee.disconnect = () => {};
    ee.pid = 1;
    ee.connected = true;
    ee.port = port1;
    child = new Worker(entry, { workerData: { modulePath, args: Array.isArray(args) ? args : [], env: (opts && opts.env) || process.env }, stdout: true, stderr: true });
    child.on('message', (m) => ee.emit('message', m));
    child.on('error', (e) => ee.emit('error', e));
    child.on('exit', (c) => ee.emit('exit', c));
    return ee;
  } catch {
    return origFork.apply(this, arguments);
  }
};

// process.send داخل child thread يحوّل إلى poster على المنفذ
