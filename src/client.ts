import { type Api, type CallResult, validate } from "./api.ts";
import { BY_NAME, isChange, type Operation } from "./operations.ts";

/** The API as the CLI and the MCP server see it: in this process, or on a server. */
export interface Client {
    call(op: string, params: Record<string, unknown>, fromStrings?: boolean): Promise<CallResult>;
}

/** Straight to the database, as the operator: for commands run on the server itself. */
export class LocalClient implements Client {
    private readonly api: Api;

    constructor(api: Api) {
        this.api = api;
    }

    async call(
        op: string,
        params: Record<string, unknown>,
        fromStrings = false,
    ): Promise<CallResult> {
        return this.api.call({ kind: "operator" }, "local", op, params, fromStrings);
    }
}

type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

/**
 * A path parameter for a URL. URL parsing drops "." and ".." segments, which would send the
 * request to a different path, and "/", "\" or "%" could be read as separators by whatever
 * decodes the path next. No slug, discount code, order reference or instance ID contains them.
 */
function segment(key: string, value: unknown): string {
    const text = String(value);
    if (text === "" || text === "." || text === ".." || /[/\\%]/.test(text))
        throw new Error(`${key} can't be empty, "." or "..", or contain "/", "\\" or "%"`);
    return encodeURIComponent(text);
}

/** Over HTTP with an API token, acting as the admin who owns the token. */
export class HttpClient implements Client {
    private readonly base: string;
    private readonly token: string;
    private readonly fetch: FetchLike;

    constructor(base: string, token: string, fetchFn: FetchLike = fetch) {
        this.base = base.replace(/\/+$/, "");
        this.token = token;
        this.fetch = fetchFn;
    }

    /** `op`'s URL on the server, refused unless parsing it leaves the path exactly as built. */
    private url(op: Operation, params: Record<string, unknown>): URL {
        const path = op.path.replace(/\{(\w+)\}/g, (_m, key: string) => segment(key, params[key]));
        const url = new URL(this.base + path);
        if (url.pathname !== new URL(this.base).pathname.replace(/\/+$/, "") + path)
            throw new Error(`refusing to send ${path} to ${url.pathname}`);
        return url;
    }

    async call(
        name: string,
        raw: Record<string, unknown>,
        fromStrings = false,
    ): Promise<CallResult> {
        const op = BY_NAME.get(name);
        if (op === undefined)
            return { status: 404, data: { error: `no operation called ${name}` } };
        let checked: ReturnType<typeof validate>;
        let url: URL;
        try {
            // Checked and typed here too, so command-line strings travel as proper JSON.
            checked = validate(op, raw, fromStrings);
            url = this.url(op, checked.params);
        } catch (err) {
            return { status: 400, data: { error: (err as Error).message } };
        }
        const { params, dryRun } = checked;
        const body: Record<string, unknown> = {};
        for (const p of op.params) {
            const value = params[p.name];
            if (value === undefined || p.in === "path") continue;
            if (p.in === "query") url.searchParams.set(p.name, String(value));
            else body[p.name] = value;
        }
        if (isChange(op) && dryRun) url.searchParams.set("dryRun", "true");
        const res = await this.fetch(url, {
            method: op.method,
            headers: {
                authorization: `Bearer ${this.token}`,
                "content-type": "application/json",
                accept: "application/json",
            },
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
            ...(isChange(op) ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch {
            data = { error: text.trim().slice(0, 300) || res.statusText };
        }
        return { status: res.status, data };
    }
}
