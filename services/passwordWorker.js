import { parentPort } from "node:worker_threads";
import bcrypt from "bcryptjs";

// Dedicated CPU work only. No application, secrets or database bootstrap.
parentPort.on("message", ({ password, hash }) => {
    try {
        parentPort.postMessage(bcrypt.compareSync(password, hash));
    } catch {
        parentPort.postMessage(null);
    }
});
