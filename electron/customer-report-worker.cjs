// One bounded, local worker per consented export. Sending a snapshot keeps the
// calculation away from Electron's event loop and isolates it from later writes.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
if (!isMainThread && workerData?.task === 'customer-report') {
  const { customerReport } = require('./customer-report.cjs');
  const { lang, ...input } = workerData.snapshot;
  parentPort.postMessage(customerReport(input, lang));
}

function renderInWorker(snapshot) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { task: 'customer-report', snapshot } });
    const timeout = setTimeout(() => {
      worker.terminate().catch(() => {});
      reject(new Error('report timed out'));
    }, 30000);
    worker.once('message', html => { clearTimeout(timeout); resolve(html); });
    worker.once('error', error => { clearTimeout(timeout); reject(error); });
    worker.once('exit', () => { clearTimeout(timeout); reject(new Error('report worker closed without a result')); });
  });
}
module.exports = { renderInWorker };
