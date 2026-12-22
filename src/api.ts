import * as catalog from "./core/catalog.ts";
import type { Ctx, P, Principal, Viewer } from "./core/context.ts";
import * as licences from "./core/licences.ts";
import * as orders from "./core/orders.ts";
import * as sellers from "./core/sellers.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import {
    BY_NAME,
    isChange,
    OPERATIONS,
    type Operation,
    type OpName,
    type Param,
} from "./operations.ts";
import { VERSION } from "./version.ts";

export type { Principal } from "./core/context.ts";

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

type Handler = (ctx: Ctx, v: Viewer, p: P) => unknown;
type AsyncHandler = (ctx: Ctx, v: Viewer, p: P, dryRun: boolean) => Promise<unknown>;

const HANDLERS: Record<Exclude<OpName, "health" | "createCheckout" | "syncOrder">, Handler> = {
    listProducts: catalog.listProducts,
    getProduct: catalog.getProduct,
    createProduct: catalog.createProduct,
    updateProduct: catalog.updateProduct,
    createVariant: catalog.createVariant,
    updateVariant: catalog.updateVariant,
    listFiles: catalog.listFiles,
    addFile: catalog.addFile,
    removeFile: catalog.removeFile,
    listDiscounts: catalog.listDiscounts,
    createDiscount: catalog.createDiscount,
    updateDiscount: catalog.updateDiscount,
    listOrders: orders.listOrders,
    getOrder: orders.getOrder,
    createManualOrder: orders.createManualOrder,
    listLicences: licences.listLicences,
    getLicence: licences.getLicence,
    updateLicence: licences.updateLicence,
    removeActivation: licences.removeActivation,
    myPurchases: orders.myPurchases,
    deactivateMyInstance: licences.deactivateMyInstance,
    requestAccountLink: orders.requestAccountLink,
    listAudit: sellers.listAudit,
    listApiTokens: sellers.listApiTokens,
    createApiToken: sellers.createApiToken,
    revokeApiToken: sellers.revokeApiToken,
    createSeller: sellers.createSeller,
    resetSeller: sellers.resetSeller,
};

const ASYNC: Record<"createCheckout" | "syncOrder", AsyncHandler> = {
    createCheckout: orders.createCheckout,
    syncOrder: orders.syncOrder,
};

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/** Checks one value against its declared type. `loose` accepts the strings URLs and forms carry. */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            if (param.max !== undefined && value.length > param.max * 2)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer": {
            const n =
                loose && typeof value === "string" && /^-?\d{1,16}$/.test(value.trim())
                    ? Number(value)
                    : value;
            if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("an integer");
            if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
            if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
            return n;
        }
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((p) => [p.name, p]));
    if (isChange(op)) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw)) {
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    }
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        if (value === null || (loose && value === "")) value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

/** The JSON API: every operation in OPERATIONS, with its access rules and dry runs. */
export class Api {
    readonly ctx: Ctx;
    /** Called after every committed change (the server sends queued email then). */
    readonly afterCommit: () => void;
    private readonly routes: Route[];

    constructor(ctx: Ctx, afterCommit: () => void = () => {}) {
        this.ctx = ctx;
        this.afterCommit = afterCommit;
        this.routes = OPERATIONS.map((op) => {
            const names: string[] = [];
            const source = op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op, pattern: new RegExp(`^${source}$`), names };
        });
    }

    /** The operation for a request path and its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    viewer(principal: Principal, ip: string): Viewer {
        const seller =
            principal.kind === "seller" ? sellers.sellerById(this.ctx, principal.sellerId) : null;
        return { principal, seller, ip };
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    async call(
        principal: Principal,
        ip: string,
        name: string,
        raw: P,
        fromStrings = false,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            const { params, dryRun } = validate(op, raw, fromStrings);
            return await this.run(op, this.viewer(principal, ip), params, dryRun);
        } catch (err) {
            if (err instanceof ApiError) {
                return {
                    status: err.status,
                    data: { error: err.message },
                    ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
                };
            }
            if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
            throw err;
        }
    }

    private async run(op: Operation, v: Viewer, params: P, dryRun: boolean): Promise<CallResult> {
        const ctx = this.ctx;
        const operator = v.principal.kind === "operator";
        if (op.access === "operator" && !operator)
            throw forbidden("only the keystall CLI on the server can do this");
        if (op.access === "seller" && v.seller === null && !operator) {
            throw v.principal.kind === "seller" ? forbidden() : new ApiError(401, "sign in first");
        }
        if (op.access === "customer" && v.principal.kind !== "customer")
            throw new ApiError(401, "open the link from your email first");
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            return {
                status: 200,
                data: { status: "ok", name: "keystall", version: VERSION, live: ctx.shop.live },
            };
        }
        const created = isChange(op) && /^(create|add)/.test(op.name) ? 201 : 200;
        if (op.async) {
            const data = await ASYNC[op.name as keyof typeof ASYNC](ctx, v, params, dryRun);
            if (dryRun) return { status: 200, data: { dryRun: true, result: data } };
            this.afterCommit();
            return { status: created, data };
        }
        const handler = HANDLERS[op.name as keyof typeof HANDLERS];
        const work = () => handler(ctx, v, params);
        if (!isChange(op)) return { status: 200, data: work() };
        if (dryRun) return { status: 200, data: { dryRun: true, result: ctx.db.rollback(work) } };
        const data = ctx.db.tx(work);
        this.afterCommit();
        return { status: created, data };
    }
}
