import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import AppError from "../utils/AppError.js";

// bcryptjs yields only between slices of CPU work. Isolate those slices from
// the HTTP loop. The queue is bounded per process, even across client IPs.
const capacity = Math.max(1, Math.min(3, availableParallelism() - 1));
const waiting = [];
const pool = new Set();
const busy = () => new AppError("Login busy. Please try again shortly.", 503);

function startWorker() {
    const worker = new Worker(new URL("./passwordWorker.js", import.meta.url), {
        env: {}, execArgv: [],
    });
    const slot = { worker, job: null, timer: null };
    pool.add(slot);

    function retire() {
        if (!pool.delete(slot)) return;
        clearTimeout(slot.timer);
        slot.job?.reject(busy());
        slot.job = null;
        worker.terminate().catch(() => {});
        dispatch();
    }
    worker.once("error", retire);
    worker.once("exit", retire);
    worker.on("message", result => {
        if (!slot.job) return;
        if (typeof result === "boolean") slot.job.resolve(result);
        else slot.job.reject(busy());
        slot.job = null;
        worker.unref();
        slot.timer = setTimeout(retire, 20000).unref();
        dispatch();
    });
    return slot;
}

function dispatch() {
    while (waiting.length) {
        let slot = [...pool].find(s => !s.job);
        if (!slot) {
            if (pool.size === capacity) return;
            try { slot = startWorker(); }
            catch {
                for (const job of waiting.splice(0)) job.reject(busy());
                return;
            }
        }
        clearTimeout(slot.timer);
        const { password, hash, resolve, reject } = waiting.shift();
        slot.job = { resolve, reject };
        slot.worker.ref();
        slot.worker.postMessage({ password, hash });
    }
}

export function checkPassword(password, hash) {
    if (waiting.length >= 1024) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
        waiting.push({ password, hash, resolve, reject });
        dispatch();
    });
}
