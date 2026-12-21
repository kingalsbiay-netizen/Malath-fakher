const { parentPort, workerData } = require('node:worker_threads');
const { MessageChannel } = require('node:worker_threads');
const path = require('node:path');

if (parentPort) {
  // بنية رسائل jest-worker تتطلب عملية حقيقية؛ نحاول محاكاة send/on
  process.send = (msg, cb) => {
    try {
      parentPort.postMessage(msg);
      cb && cb(null);
    } catch (e) {
      cb && cb(e);
    }
  };
  process.on('message', (m) => parentPort.emit('message', m));
  global.__workerData = workerData;
}

if (workerData && workerData.modulePath) {
  try {
    require(path.resolve(workerData.modulePath));
  } catch (e) {
    console.error('worker-entry error', e);
  }
}
