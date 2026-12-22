import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type App, openApp } from "./app.ts";
import { BackupError, backup, inspect, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { type Config, ConfigError, dbPath, loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import {
    fetchGumroad,
    type GumroadExport,
    gumroadToken,
    importGumroad,
    parseGumroadCsv,
} from "./importer/gumroad.ts";
import { type FetchLike, ImportError } from "./importer/http.ts";
import { fetchLemonSqueezy, importLemonSqueezy, lemonSqueezyKey } from "./importer/lemonsqueezy.ts";
import { deliver, LogMailer, type Mailer, SmtpMailer } from "./mail.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    stdin?: Readable;
    stdout?: Writable;
    /** Lets tests replace the network for imports. */
    fetch?: FetchLike;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const COMMANDS = new Map<string, Operation>(OPERATIONS.map((op) => [kebab(op.name), op]));

const HELP = `keystall ${VERSION}: sell downloads and software licences on your own Stripe account

Server:
  keystall serve                     run the web server (settings come from the environment)
  keystall create-seller --email you@example.com --yes
                                     make a seller account; prints its password and TOTP secret once
  keystall upload --product SLUG FILE [--name NAME] [--yes]
                                     copy a file into the files directory and attach it
  keystall backup FILE               copy the database to FILE (safe while the server runs)
  keystall restore FILE [--yes]      replace the database with a backup (server stopped)
  keystall import lemonsqueezy [--store ID] [--yes]
                                     import from Lemon Squeezy's API (key in LEMONSQUEEZY_API_KEY)
  keystall import gumroad [--csv FILE] [--yes]
                                     import from Gumroad's API (GUMROAD_ACCESS_TOKEN) or its sales CSV
  keystall mcp [--allow-changes]     an MCP server on stdin and stdout, read-only by default
  keystall openapi                   print the OpenAPI document

API (every operation of the JSON API; run "keystall ops" for the list):
  keystall create-product --name "My App" --licence-keys true --yes
  keystall create-variant --product my-app --name Personal --amount 2900 --activation-limit 3 --yes
  keystall list-orders --status paid

Changes are dry runs unless --yes is given. Commands work on the local database
(KEYSTALL_DATA_DIR) as the operator, or on a server when KEYSTALL_URL and KEYSTALL_TOKEN are set.
`;

/** "--name value", "--name=value" and bare "--flag" (true). Flags are kebab-case; params camelCase. */
function parseArgs(args: string[]): { positional: string[]; flags: Map<string, string> } {
    const positional: string[] = [];
    const flags = new Map<string, string>();
    const camel = (s: string) => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) flags.set(camel(a.slice(2, eq)), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            flags.set(camel(a.slice(2)), args[++i] as string);
        else flags.set(camel(a.slice(2)), "true");
    }
    return { positional, flags };
}

function appFor(config: Config, log?: (m: string) => void): App {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    return openApp({
        dbPath: config.dbPath,
        baseUrl: config.baseUrl,
        stripe: config.stripe,
        shop: {
            name: config.shopName,
            live: config.stripe?.live ?? false,
            tax: config.stripe?.tax ?? null,
            checkoutDomain: config.stripe?.checkoutDomain ?? null,
            downloadLinkHours: config.downloadLinkHours,
            filesDir: config.filesDir,
            s3: config.s3,
            webhookSecret: config.stripe?.webhookSecret ?? null,
        },
        ...(log ? { log } : {}),
    });
}

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.KEYSTALL_URL;
    if (url) {
        const file = io.env.KEYSTALL_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.KEYSTALL_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "KEYSTALL_URL is set, so KEYSTALL_TOKEN (or KEYSTALL_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token), close: () => {} };
    }
    const app = appFor(loadConfig(io.env));
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

async function runOperation(op: Operation, flags: Map<string, string>, io: Io): Promise<number> {
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    const params: Record<string, unknown> = Object.fromEntries(flags);
    if (isChange(op)) params.dryRun = yes ? "false" : "true";
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, true);
        if (r.status >= 400) {
            io.err(
                `error ${r.status}: ${(r.data as { error?: string }).error ?? JSON.stringify(r.data)}\n`,
            );
            return 1;
        }
        io.out(`${JSON.stringify(r.data, null, 2)}\n`);
        if (isChange(op) && !yes)
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        if (op.name === "createSeller" && yes)
            io.err(
                "Save the password and add the TOTP secret (or the otpauth link) to your authenticator app now: they are not shown again.\n",
            );
        return 0;
    } finally {
        close();
    }
}

async function serve(io: Io): Promise<number> {
    const config = loadConfig(io.env);
    const log = (m: string) => io.err(`${new Date().toISOString()} ${m}\n`);
    const app = appFor(config, log);
    mkdirSync(config.filesDir, { recursive: true, mode: 0o700 });
    const owner = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    if (!takeLease(app.db, owner, Date.now())) {
        io.err("another keystall server is using this database\n");
        return 1;
    }
    let mailer: Mailer;
    if (config.smtpUrl) mailer = new SmtpMailer(config.smtpUrl, config.mailFrom);
    else {
        log("KEYSTALL_SMTP_URL is not set: emails are written to this log instead of being sent");
        mailer = new LogMailer(log);
    }
    if (config.stripe === null)
        log(
            "KEYSTALL_STRIPE_SECRET_KEY is not set: the shop shows products but can't sell paid ones",
        );
    else
        log(
            `Stripe ${config.stripe.live ? "LIVE mode: real payments" : "test mode"}${config.stripe.webhookSecret ? "" : "; KEYSTALL_STRIPE_WEBHOOK_SECRET is not set, so payments won't be confirmed"}`,
        );
    let sending = false;
    let again = false;
    const send = () => {
        if (sending) {
            again = true;
            return;
        }
        sending = true;
        deliver(app.db, mailer, Date.now, log)
            .catch((err: unknown) => log(`sending email failed: ${(err as Error).message}`))
            .finally(() => {
                sending = false;
                if (again) {
                    again = false;
                    send();
                }
            });
    };
    app.onCommit.fn = send;
    let server: Awaited<ReturnType<typeof listen>>;
    try {
        server = await listen((req, ip) => app.web.handle(req, ip), {
            host: config.host,
            port: config.port,
            baseUrl: config.baseUrl,
            trustProxy: config.trustProxy,
            log,
        });
    } catch (err) {
        releaseLease(app.db, owner);
        app.db.close();
        throw err;
    }
    const timers = [
        setInterval(send, 10_000),
        setInterval(() => {
            if (!takeLease(app.db, owner, Date.now()))
                log("lost the database lease to another server");
        }, 30_000),
    ];
    log(
        `keystall ${VERSION} listening on ${config.host}:${config.port}, served as ${config.baseUrl}`,
    );
    send();
    await new Promise<void>((resolve) => {
        const stop = () => {
            for (const t of timers) clearInterval(t);
            server.close(() => resolve());
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
    });
    releaseLease(app.db, owner);
    app.db.close();
    log("stopped");
    return 0;
}

async function importer(
    source: string | undefined,
    flags: Map<string, string>,
    io: Io,
): Promise<number> {
    if (source !== "lemonsqueezy" && source !== "gumroad")
        throw new ConfigError("usage: keystall import lemonsqueezy|gumroad [--yes]");
    const yes = flags.get("yes") === "true";
    const log = (line: string) => io.err(`  ${line}\n`);
    const fetchFn = io.fetch ? { fetch: io.fetch } : {};
    let run: (app: App) => unknown;
    if (source === "lemonsqueezy") {
        io.err("Reading from Lemon Squeezy's API (read-only)…\n");
        const store = flags.get("store");
        const data = await fetchLemonSqueezy(lemonSqueezyKey(io.env), {
            log,
            ...fetchFn,
            ...(store ? { store } : {}),
        });
        run = (app) => importLemonSqueezy(app.ctx, data, "import:lemonsqueezy");
    } else {
        let data: GumroadExport;
        const csv = flags.get("csv");
        if (csv) data = parseGumroadCsv(readFileSync(csv, "utf8"));
        else {
            io.err("Reading from Gumroad's API (read-only)…\n");
            data = await fetchGumroad(gumroadToken(io.env), { log, ...fetchFn });
        }
        run = (app) => importGumroad(app.ctx, data, "import:gumroad");
    }
    const app = appFor(loadConfig(io.env));
    try {
        const report = yes ? app.db.tx(() => run(app)) : app.db.rollback(() => run(app));
        io.out(`${JSON.stringify(report, null, 2)}\n`);
        io.err(
            yes
                ? "Imported. Nobody was emailed; imported keys validate at once. The API key is not stored.\n"
                : "Dry run: nothing was changed. Rerun with --yes to import.\n",
        );
        return 0;
    } finally {
        app.db.close();
    }
}

async function upload(
    file: string | undefined,
    flags: Map<string, string>,
    io: Io,
): Promise<number> {
    const product = flags.get("product");
    if (!file || !product)
        throw new ConfigError("usage: keystall upload --product SLUG FILE [--name NAME] [--yes]");
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new ConfigError(`${file} is not a regular file`);
    const config = loadConfig(io.env);
    const location = join(product, basename(file));
    const params = { product, location, name: flags.get("name") ?? basename(file) };
    if (flags.get("yes") !== "true") {
        io.out(
            `${JSON.stringify({ copy: file, to: join(config.filesDir, location), bytes: stat.size, attach: params }, null, 2)}\n`,
        );
        io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        return 0;
    }
    mkdirSync(join(config.filesDir, product), { recursive: true, mode: 0o700 });
    // COPYFILE_EXCL: never overwrite a file buyers may already be downloading.
    copyFileSync(file, join(config.filesDir, location), constants.COPYFILE_EXCL);
    const app = appFor(config);
    try {
        const r = await app.api.call({ kind: "operator" }, "local", "addFile", params);
        if (r.status >= 400) {
            io.err(`error ${r.status}: ${(r.data as { error: string }).error}\n`);
            return 1;
        }
        io.out(`${JSON.stringify(r.data, null, 2)}\n`);
        return 0;
    } finally {
        app.db.close();
    }
}

export async function main(argv: string[], io: Io): Promise<number> {
    const [command, ...rest] = argv;
    const { positional, flags } = parseArgs(rest);
    try {
        switch (command) {
            case undefined:
            case "help":
            case "--help":
            case "-h":
                io.out(HELP);
                return 0;
            case "--version":
            case "version":
                io.out(`${VERSION}\n`);
                return 0;
            case "serve":
                return await serve(io);
            case "openapi":
                io.out(`${JSON.stringify(buildOpenApi(), null, 2)}\n`);
                return 0;
            case "ops":
                for (const [name, op] of COMMANDS)
                    io.out(
                        `${name.padEnd(24)}${op.summary}${isChange(op) ? "" : " (read-only)"}\n`,
                    );
                return 0;
            case "mcp": {
                const { client: c, close } = client(io);
                try {
                    await serveStdio(
                        new McpServer(c, { allowChanges: flags.get("allowChanges") === "true" }),
                        io.stdin ?? process.stdin,
                        io.stdout ?? process.stdout,
                    );
                } finally {
                    close();
                }
                return 0;
            }
            case "backup": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: keystall backup FILE");
                const db = new Db(dbPath(io.env));
                try {
                    const r = backup(db, file);
                    io.out(`Backed up to ${r.file} (${r.bytes} bytes)\n`);
                } finally {
                    db.close();
                }
                return 0;
            }
            case "restore": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: keystall restore FILE [--yes]");
                io.out(`${file} holds ${JSON.stringify(inspect(file))}\n`);
                if (flags.get("yes") !== "true") {
                    io.err(
                        "Dry run: nothing was changed. Rerun with --yes to replace the database with it.\n",
                    );
                    return 0;
                }
                mkdirSync(loadConfig(io.env).dataDir, { recursive: true, mode: 0o700 });
                const r = restore(dbPath(io.env), file, Date.now(), (path) => new Db(path));
                io.out(
                    `Restored.${r.saved ? ` The previous database is saved as ${r.saved}` : ""}\n`,
                );
                return 0;
            }
            case "import":
                return await importer(positional[0], flags, io);
            case "upload":
                return await upload(positional[0], flags, io);
            default: {
                const op = COMMANDS.get(command);
                if (op === undefined) {
                    io.err(`unknown command ${command}; see keystall help\n`);
                    return 2;
                }
                return await runOperation(op, flags, io);
            }
        }
    } catch (err) {
        if (
            err instanceof ConfigError ||
            err instanceof ImportError ||
            err instanceof BackupError
        ) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
