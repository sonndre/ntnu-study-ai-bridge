import { Worker } from "node:worker_threads";

export async function boundedWait<T>(promise: Promise<T>, milliseconds: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), milliseconds); })]);
  } finally { clearTimeout(timer); }
}

export type IntegrityResult = { integrity: string; checkedAt: string; error?: string };
export function checkDatabaseIntegrity(filename: string): Promise<IntegrityResult> {
  return new Promise(resolve => {
    let settled = false;
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: IntegrityResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void (worker?.terminate() ?? Promise.resolve()).then(() => resolve(result), () => resolve(result));
    };
    const failed = (error: unknown) => finish({ integrity: "check_failed", checkedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
    try {
      worker = new Worker(`
        const {parentPort,workerData}=require('node:worker_threads');
        const {DatabaseSync}=require('node:sqlite');
        const database=new DatabaseSync(workerData,{readOnly:true});
        database.exec('PRAGMA busy_timeout=250');
        const rows=database.prepare('PRAGMA quick_check').all();
        database.close();
        parentPort.postMessage({integrity:rows.map(row=>row.quick_check).join('; '),checkedAt:new Date().toISOString()});
      `, { eval: true, workerData: filename, execArgv: [], stdout: true, stderr: true });
      worker.stdout.resume();
      worker.stderr.resume();
      worker.once("message", finish);
      worker.once("error", failed);
      worker.once("exit", code => { if (!settled) failed(`Integrity worker exited (${code})`); });
      timer = setTimeout(() => failed("Integrity check timed out; indexed-data tools remain available"), 2_000);
    } catch (error) { failed(error); }
  });
}
