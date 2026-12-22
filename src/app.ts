import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Ctx, Shop } from "./core/context.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import { type FetchLike, StripeApi } from "./stripe.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
    /** Called after every committed change; the server uses it to send queued email at once. */
    onCommit: { fn: () => void };
}

export interface AppOptions {
    dbPath: string;
    baseUrl: string;
    shop?: Partial<Shop>;
    stripe?: { secretKey: string; apiBase: string; fetch?: FetchLike } | null;
    now?: () => number;
    log?: (m: string) => void;
}

export function openApp(o: AppOptions): App {
    const now = o.now ?? Date.now;
    const log = o.log ?? (() => {});
    const db = new Db(o.dbPath);
    const ctx: Ctx = {
        db,
        auth: new Auth(db, now),
        limiter: new Limiter(now),
        baseUrl: o.baseUrl,
        now,
        stripe: o.stripe ? new StripeApi(o.stripe) : null,
        shop: {
            name: "Shop",
            live: false,
            tax: null,
            checkoutDomain: null,
            downloadLinkHours: 72,
            filesDir: "./data/files",
            s3: null,
            webhookSecret: null,
            ...o.shop,
        },
        log,
    };
    const onCommit = { fn: () => {} };
    const api = new Api(ctx, () => onCommit.fn());
    const web = new Web({ api, baseUrl: o.baseUrl, log });
    return { db, ctx, api, web, onCommit };
}
