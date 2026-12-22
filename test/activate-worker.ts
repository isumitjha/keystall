// A separate server process, as far as SQLite can tell: its own connection to the same file.
import { parentPort, workerData } from "node:worker_threads";
import { openApp } from "../src/app.ts";
import { lsLicence } from "../src/core/licences.ts";

const data = workerData as { db: string; key: string; n: number; tries: number; startAt: number };
const app = openApp({ dbPath: data.db, baseUrl: "https://shop.example.com" });
await new Promise((resolve) => setTimeout(resolve, Math.max(0, data.startAt - Date.now())));
let activated = 0;
for (let i = 0; i < data.tries; i++) {
    const r = lsLicence(app.ctx, "activate", `10.0.${data.n}.${i}`, {
        license_key: data.key,
        instance_name: `worker ${data.n} try ${i}`,
    });
    if (r.status === 200) activated++;
}
app.db.close();
parentPort?.postMessage(activated);
