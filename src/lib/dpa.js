// The agreement has no automatic age limit. Neither installation dates,
// billing history nor the withdrawal form's legal copy imply acceptance.
export function parseDpaCutoff(value) {
    if (value === undefined || value === "") return null;
    const iso = typeof value === "string" &&
        /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(value);
    const time = iso ? Date.parse(value) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString() !==
        `${iso[1]}.${(iso[2] || "").padEnd(3, "0")}Z`) {
        throw new Error("DPA_REQUIRED_FROM_UTC must be a UTC ISO timestamp ending in Z.");
    }
    return time;
}

// Validate once on startup. An invalid configuration must never silently
// disable a reacceptance requirement.
export const dpaCutoff = parseDpaCutoff(process.env.DPA_REQUIRED_FROM_UTC);

export function dpaState(shop, now = Date.now(), cutoff = dpaCutoff) {
    const active = cutoff !== null && cutoff <= now ? cutoff : null;
    const timestamp = shop?.dpaAcceptedAt;
    const time = timestamp instanceof Date ? timestamp.getTime() : NaN;
    const valid = Number.isFinite(time) && time <= now;
    const current = valid && (active === null || time >= active);
    return {
        current,
        requiredFrom: active === null ? null : new Date(active).toISOString(),
        status: current ? "accepted" : valid ? "outdated" : "missing",
    };
}

export function sendDpaRequired(res) {
    return res.status(403).json({
        code: "DPA_REQUIRED",
        error: "Review and accept the Data Processing Agreement in the app to continue.",
    });
}
