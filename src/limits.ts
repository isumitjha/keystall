import { ApiError } from "./errors.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** [how many, per how many milliseconds]. Sellers and the local CLI are not limited. */
export const LIMITS = {
    // Lemon Squeezy allows 60 licence calls a minute; an office behind one address needs more.
    licenceIp: [120, MINUTE],
    licenceKey: [60, MINUTE],
    downloadIp: [60, HOUR],
    checkoutIp: [30, 10 * MINUTE],
    thanksIp: [60, 10 * MINUTE],
    loginIp: [10, 15 * MINUTE],
    loginEmail: [5, 15 * MINUTE],
    magicEmail: [3, 15 * MINUTE],
    magicIp: [20, HOUR],
} as const satisfies Record<string, readonly [number, number]>;

export type LimitName = keyof typeof LIMITS;

/**
 * The key an address is limited under. IPv6 users usually hold a whole /64, so the limit applies
 * to the /64; IPv4 addresses (also IPv4-mapped IPv6) count one by one.
 */
export function ipKey(ip: string): string {
    const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
    if (v4) return v4[1] as string;
    if (!ip.includes(":")) return ip;
    const [head = "", tail = ""] = ip.toLowerCase().split("%")[0]?.split("::") ?? [];
    const left = head === "" ? [] : head.split(":");
    const right = tail === "" ? [] : tail.split(":");
    const groups = ip.includes("::")
        ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
        : left;
    return `${groups
        .slice(0, 4)
        .map((g) => g.replace(/^0+(?=.)/, ""))
        .join(":")}::/64`;
}

/**
 * Fixed-window counters kept in memory. One process serves everything, so this is exact for
 * the process; the counters start again after a restart.
 */
export class Limiter {
    private readonly windows = new Map<string, { count: number; resetAt: number }>();
    private readonly now: () => number;

    constructor(now: () => number = Date.now) {
        this.now = now;
    }

    /** Counts one hit for `key`; throws 429 once it is over the limit. */
    take(name: LimitName, key: string): void {
        const [max, windowMs] = LIMITS[name];
        const now = this.now();
        const id = `${name}\u0000${key}`;
        let w = this.windows.get(id);
        if (w === undefined || w.resetAt <= now) {
            w = { count: 0, resetAt: now + windowMs };
            this.windows.set(id, w);
            if (this.windows.size > 50_000) this.prune(now);
        }
        w.count++;
        if (w.count > max) {
            throw new ApiError(
                429,
                "too many requests; try again later",
                Math.ceil((w.resetAt - now) / 1000),
            );
        }
    }

    private prune(now: number): void {
        for (const [id, w] of this.windows) if (w.resetAt <= now) this.windows.delete(id);
    }
}
