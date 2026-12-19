import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import express from "express";
import { SignJWT } from "jose";
import { dpaState, dpaCutoff, parseDpaCutoff } from "../src/lib/dpa.js";
import { prisma } from "../src/lib/db.js";
import { abuseProtection } from "../src/lib/abuseProtection.js";
import { requestFailure } from "../src/lib/diagnostics.js";

process.env.SHOPIFY_API_KEY ||= "dpa-test";
process.env.SHOPIFY_API_SECRET ||= "dpa-fixture";
process.env.RESEND_API_KEY ||= "dpa-fixture";

const { shopify } = await import("../src/lib/shopify.js");
const { adminRouter } = await import("../src/routes/admin.js");
const { proxyRouter } = await import("../src/routes/proxy.js");
const { billingRouter } = await import("../src/routes/billing.js");
const domain = "dpa-test.myshopify.com";
const other = "dpa-other.myshopify.com";
const email = "buyer@example.invalid";
const submission = { customerName: "Fixture", customerEmail: email, orderNumber: "#105", locale: "fr" };
const key = "synthetic-dpa-secret";
const apiKey = "synthetic-dpa-key";
const appId = "gid://shopify/App/152";
const nativeFetch = globalThis.fetch;
const terms = dpaState({}).requiredFrom;
const consent = { accepted: true, adminLocale: "fr", dpaRequiredFrom: terms };

test("acceptance has no default age limit or installation, billing or legal copy substitute", () => {
    const now = Date.UTC(2026, 9, 1);
    const old = new Date(Date.UTC(2021, 0, 1));
    assert.equal(dpaState({ installedAt: new Date(now), dpaAcceptedAt: old }, now, null).current, true);
    for (const value of [null, undefined, true, 1, "yes", {}, new Date(NaN), new Date(now + 1)]) {
        assert.equal(dpaState({
            dpaAcceptedAt: value, legalCopyVersion: "v1", grandfatheredFreeAt: old,
            plan: "PRO", currentSubscriptionStatus: "ACTIVE",
        }, now, null).current, false);
    }
});

test("only an explicit, active UTC cutoff requires renewed acceptance, including millisecond boundaries", () => {
    assert.equal(parseDpaCutoff(""), null);
    assert.equal(parseDpaCutoff(undefined), null);
    const cutoff = parseDpaCutoff("2026-06-01T00:00:00.001Z");
    const previous = { dpaAcceptedAt: new Date(cutoff - 1) };
    assert.equal(dpaState(previous, cutoff - 1, cutoff).status, "accepted");
    assert.equal(dpaState(previous, cutoff, cutoff).status, "outdated");
    assert.equal(dpaState({ dpaAcceptedAt: new Date(cutoff) }, cutoff, cutoff).current, true);
    assert.equal(dpaState({ dpaAcceptedAt: new Date(cutoff + 1) }, cutoff + 2, cutoff).current, true);
    assert.equal(parseDpaCutoff("2026-06-01T00:00:00Z"), cutoff - 1);
    for (const value of ["2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-01-01",
        "2026-05-01T00:00:00", "2026-01-01T00:00:00+02:00", "invalid", " "]) {
        assert.throws(() => parseDpaCutoff(value), /UTC/);
    }
});

function stub(t, object, name, value) {
    const original = object[name];
    object[name] = value;
    t.after(() => { object[name] = original; });
    assert.equal(object[name], value);
}

async function fixture(t, overrides = {}) {
    for (const [k, v] of Object.entries({
        SHOPIFY_API_KEY: apiKey, SHOPIFY_API_SECRET: key, EMAIL_DELIVERY_ENABLED: "false",
        SHOPIFY_PARTNER_APP_ID: appId, SHOPIFY_PARTNER_ACCESS_TOKEN: "fixture",
        SHOPIFY_PARTNER_ORGANIZATION_ID: "101", SHOPIFY_APP_PRICING_PAID_HANDLES: "pro",
        SHOPIFY_MANAGED_PRICING_BASIC_HANDLE: "basic", SHOPIFY_MANAGED_PRICING_PRO_HANDLE: "pro",
    })) {
        const old = process.env[k];
        process.env[k] = v;
        t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
    }
    const shop = {
        id: "merchant", shopDomain: domain, adminLocale: "de", uninstalledAt: null,
        authVersion: 42, installedAt: new Date(), dpaAcceptedAt: null,
        tokenType: "EXPIRING_OFFLINE", tokenStatus: "ACTIVE", accessToken: "fixture",
        refreshToken: "fixture", accessTokenExpiresAt: new Date(Date.now() + 3600000),
        refreshTokenExpiresAt: new Date(Date.now() + 86400000), supportEmail: "contact@example.invalid",
        plan: "PRO", currentSubscriptionStatus: "ACTIVE", billingSyncedAt: new Date(),
        enabledLanguages: '["en","de","fr"]', smtpUsername: "private@example.invalid",
        ...overrides,
    };
    const alternate = { ...shop, id: "another", shopDomain: other, dpaAcceptedAt: new Date() };
    const events = [];
    const rows = [];
    const changes = [];
    const state = { shop, alternate, events, rows, changes, beforeWrite: null, afterReservation: null };
    stub(t, prisma.shop, "findUnique", async ({ where, select }) => {
        const record = where.shopDomain === other ? alternate : shop;
        if (where.shopDomain !== record.shopDomain && where.id !== record.id) return null;
        return select ? Object.fromEntries(Object.keys(select).map(k => [k, record[k]])) : { ...record };
    });
    stub(t, prisma.shop, "update", async ({ where, data }) => {
        state.beforeWrite?.();
        if (!Object.entries(where).every(([k, v]) => shop[k] === v)) {
            throw Object.assign(new Error("stale"), { code: "P2025" });
        }
        changes.push({ where, data });
        return { ...Object.assign(shop, data) };
    });
    stub(t, prisma.shop, "updateMany", async ({ data }) => {
        events.push("billing");
        Object.assign(shop, data);
        return { count: 1 };
    });
    stub(t, prisma.withdrawalRequest, "findMany", async ({ where }) => {
        events.push(["list", where.shopId]);
        return rows;
    });
    stub(t, prisma.withdrawalRequest, "findFirst", async ({ where }) => {
        events.push(["duplicate", where.shopId]);
        return rows.find(row => row.shopId === where.shopId && row.customerEmail === where.customerEmail);
    });
    stub(t, prisma.withdrawalRequest, "create", async ({ data }) => {
        events.push("write");
        const record = { id: "request", status: "RECEIVED", ...data };
        rows.push(record);
        return record;
    });
    stub(t, prisma.dataAccessAudit, "create", async ({ data }) => events.push(["audit", data.shopId]));
    stub(t, abuseProtection, "acquireSubmission", async ({ shopDomain, recipient }) => {
        events.push(["reserve", shopDomain, recipient]);
        state.afterReservation?.();
        return "lease";
    });
    stub(t, abuseProtection, "release", async lease => events.push(["release", lease]));
    stub(t, abuseProtection, "recordEmailDecision", async ({ status }) => events.push(["email", status]));
    stub(t, shopify.clients, "Graphql", class {
        constructor({ session }) { events.push(["order", session.shop]); }
        async request() {
            return { data: { orders: { nodes: [{
                id: "gid://shopify/Order/105", name: "#105", email, createdAt: new Date().toISOString(),
            }] } } };
        }
    });
    stub(t, globalThis, "fetch", async url => {
        events.push("pricingQuery");
        const identity = { app: { id: appId, apiKey }, shop: { id: "gid://shopify/Shop/100", myshopifyDomain: domain } };
        const data = url.startsWith("https://partners.shopify.com/") ? { activeSubscription: null } : identity;
        return { status: 200, ok: true, json: async () => ({ data }) };
    });
    const app = express();
    app.use("/admin", adminRouter);
    app.use("/billing", billingRouter);
    app.use("/proxy", proxyRouter);
    app.use(requestFailure);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const base = "http://127.0.0.1:" + server.address().port;
    const token = await new SignJWT({ iss: "https://" + domain + "/admin", dest: "https://" + domain })
        .setProtectedHeader({ alg: "HS256" }).setAudience(apiKey).setNotBefore(0)
        .setExpirationTime("5m").sign(new TextEncoder().encode(key));

    state.request = async (path, method = "GET", body, auth = true) => {
        const bearer = typeof auth === "string" ? auth : token;
        const res = await nativeFetch(base + path, {
            method, redirect: "manual",
            headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + bearer } : {}) },
            body: typeof body === "string" ? body : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, headers: res.headers, data: text.startsWith("{") ? JSON.parse(text) : text };
    };
    state.proxy = (body, shopDomain = domain) => {
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = createHmac("sha256", key).update("shop=" + shopDomain + "timestamp=" + timestamp).digest("hex");
        const params = new URLSearchParams({ shop: shopDomain, timestamp, signature });
        return state.request("/proxy/" + (body === undefined ? "settings" : "withdrawal-request") + "?" + params,
            body === undefined ? "GET" : "POST", body, false);
    };
    return state;
}

for (const plan of ["PRO", "BASIC", "PAYMENT_REQUIRED"]) {
    test(plan + " direct admin requests require acceptance even with spoofed flags or malformed bodies", async t => {
        const { request, events, changes } = await fixture(t, { plan, grandfatheredFreeAt: new Date() });
        for (const layer of adminRouter.stack) {
            const route = layer.route;
            if (!route || ["/me", "/dpa/accept", "/admin-locale"].includes(route.path)) continue;
            for (const verb of Object.keys(route.methods)) {
                const path = "/admin" + route.path.replace(":id", "request") + "?dpaAcceptedAt=true&shop=" + other;
                const result = await request(path, verb.toUpperCase(), verb === "get" ? undefined : "{bad-json");
                assert.equal(result.status, 403, verb + " " + path);
                assert.equal(result.data.code, "DPA_REQUIRED");
                assert.equal(result.headers.get("x-shopify-retry-invalid-session-request"), null);
                assert.equal(result.headers.get("location"), null);
            }
        }
        const attempted = await request("/admin/settings", "PATCH", { accepted: true, dpaAcceptedAt: new Date() });
        assert.equal(attempted.status, 403);
        assert.deepEqual(events, []);
        assert.deepEqual(changes, []);
    });
}

test("admin onboarding and billing reject a signed non-Admin token and accept a fresh Admin session", async t => {
    const { request, shop, changes, events } = await fixture(t);
    const wrongContext = await new SignJWT({
        iss: "https://" + domain + "/account", dest: "https://" + domain,
    }).setProtectedHeader({ alg: "HS256" }).setAudience(apiKey).setNotBefore(0)
        .setExpirationTime("1m").sign(new TextEncoder().encode(key));
    for (const [path, method, body] of [
        ["/admin/me", "GET"], ["/admin/dpa/accept", "POST", consent],
        ["/billing/status", "GET"], ["/billing/manage", "POST", {}], ["/billing/sync", "POST", {}],
    ]) {
        const result = await request(path + "?shop=" + domain, method, body, wrongContext);
        assert.equal(result.status, 401);
        assert.equal(result.data, "Auth failed");
        assert.equal(result.headers.get("x-shopify-retry-invalid-session-request"), "1");
        assert.equal(result.headers.get("location"), null);
    }
    assert.equal(shop.dpaAcceptedAt, null);
    assert.deepEqual(changes, []);
    assert.deepEqual(events, []);
    assert.equal((await request("/admin/me")).status, 200);
    const billing = await request("/billing/manage?shop=" + other, "POST", { shop: other });
    assert.equal(billing.status, 200);
    assert.match(billing.data.confirmationUrl, /^https:\/\/admin\.shopify\.com\/store\/dpa-test\/charges\//);
});

test("onboarding requires a verified session and an explicit boolean for current terms, never just a locale", async t => {
    const { request, shop, changes, events } = await fixture(t, { plan: "PAYMENT_REQUIRED" });
    for (const [path, method] of [["/admin/me", "GET"], ["/admin/dpa/accept", "POST"], ["/admin/admin-locale", "PATCH"]]) {
        assert.equal((await request(path, method, method === "GET" ? undefined : consent, false)).status, 401);
    }
    const boot = await request("/admin/me");
    assert.equal(boot.status, 200);
    assert.deepEqual(boot.data, { shop: {
        adminLocale: "de", dpaAcceptedAt: null, dpaStatus: "missing", dpaRequiredFrom: terms,
    } });
    assert.equal(boot.headers.get("cache-control"), "no-store");
    assert.equal((await request("/billing/status")).status, 200);
    assert.equal((await request("/billing/manage", "POST", {})).status, 200);
    assert.deepEqual(events, []);
    for (const accepted of [false, undefined, "true", 1, {}, [true]]) {
        const result = await request("/admin/dpa/accept", "POST", { ...consent, accepted });
        assert.equal(result.status, 400);
    }
    assert.equal((await request("/admin/dpa/accept", "POST", { ...consent, adminLocale: "xx" })).status, 400);
    assert.equal((await request("/admin/dpa/accept", "POST", { ...consent, dpaRequiredFrom: "obsolete" })).status, 403);
    assert.equal(changes.length, 0);
    assert.equal((await request("/admin/admin-locale", "PATCH", { ...consent, dpaAcceptedAt: new Date() })).status, 200);
    assert.equal(shop.dpaAcceptedAt, null);
    assert.deepEqual(changes[0].data, { adminLocale: "fr" });
});

test("new shop accepts explicitly once, reloads into pricing and still needs entitlement", async t => {
    const { request, shop, changes, alternate } = await fixture(t, { plan: "PAYMENT_REQUIRED" });
    const before = Date.now();
    const accepted = await request("/admin/dpa/accept", "POST", {
        ...consent, dpaAcceptedAt: "2000-01-01", shopDomain: other, id: alternate.id,
    });
    assert.equal(accepted.status, 200);
    assert.ok(shop.dpaAcceptedAt.getTime() >= before);
    assert.equal(changes[0].where.id, shop.id);
    assert.equal(changes[0].where.shopDomain, domain);
    const timestamp = shop.dpaAcceptedAt;
    assert.equal((await request("/admin/dpa/accept", "POST", consent)).status, 200);
    assert.equal(shop.dpaAcceptedAt, timestamp);
    assert.deepEqual(changes[1].data, { adminLocale: "fr" });
    const boot = await request("/admin/me");
    assert.equal(boot.status, 200);
    assert.equal(boot.data.shop.dpaAcceptedAt, timestamp.toISOString());
    assert.equal(boot.data.shop.entitlement.kind, "PAYMENT_REQUIRED");
    assert.equal((await request("/admin/requests")).status, 402);
});

test("a concurrent acceptance, uninstall or credential replacement cannot be overwritten", async t => {
    const state = await fixture(t);
    for (const change of [{ dpaAcceptedAt: new Date() }, { uninstalledAt: new Date() }, { authVersion: 43 }]) {
        Object.assign(state.shop, { dpaAcceptedAt: null, uninstalledAt: null, authVersion: 42 });
        state.beforeWrite = () => Object.assign(state.shop, change);
        const res = await state.request("/admin/dpa/accept", "POST", consent);
        assert.equal(res.status, 403);
        assert.equal(res.data.code, "DPA_REQUIRED");
        assert.equal(state.changes.length, 0);
    }
});

for (const plan of ["PRO", "BASIC"]) {
    test(plan + " current acceptance permits scoped reads, verified withdrawal and duplicate handling", async t => {
        const stamp = new Date();
        const { shop, events, proxy, rows, request } = await fixture(t, {
            dpaAcceptedAt: stamp, plan, grandfatheredFreeAt: plan === "BASIC" ? stamp : null,
        });
        const list = await request("/admin/requests");
        assert.equal(list.status, 200);
        assert.deepEqual(events[0], ["list", shop.id]);
        events.length = 0;
        const settings = await proxy();
        assert.equal(settings.data.withdrawalAvailable, true);
        const first = await proxy({ ...submission, shopDomain: other });
        assert.equal(first.status, 201);
        assert.equal(rows[0].shopId, shop.id);
        assert.equal(rows[0].verificationStatus, "VERIFIED");
        assert.deepEqual(events, [["reserve", domain, email], ["duplicate", shop.id], ["order", domain],
            ["audit", shop.id], "write", ["email", "DEFERRED"], ["release", "lease"]]);
        events.length = 0;
        const duplicate = await proxy(submission);
        assert.equal(duplicate.status, 200);
        assert.equal(duplicate.data.reference, first.data.reference);
        assert.equal(duplicate.data.duplicate, true);
        assert.deepEqual(events, [["reserve", domain, email], ["duplicate", shop.id], ["release", "lease"]]);
        assert.equal(rows.length, 1);
        assert.equal(shop.dpaAcceptedAt, stamp);
        assert.equal(shop.plan, plan);
    });
}

test("signed storefront requests fail before body parsing, recipient hashing, duplicates, orders and mail", async t => {
    const { request, proxy, events, rows, shop } = await fixture(t);
    const settings = await proxy();
    assert.equal(settings.data.withdrawalAvailable, false);
    assert.equal(settings.data.emailConfirmationsEnabled, false);
    assert.equal(settings.data.supportEmail, shop.supportEmail);
    assert.equal(settings.headers.get("cache-control"), "no-store");
    assert.equal(Object.hasOwn(settings.data, "dpaAcceptedAt"), false);
    assert.equal((await proxy(undefined, other)).data.withdrawalAvailable, true);
    for (const value of ["{bad-json", { ...submission, ...consent, dpaAcceptedAt: new Date(), shopDomain: other }]) {
        const result = await proxy(value);
        assert.equal(result.status, 403);
        assert.equal(result.data.code, "WITHDRAWAL_UNAVAILABLE");
    }
    assert.equal((await request("/proxy/withdrawal-request", "POST", submission)).status, 401);
    assert.deepEqual(events, []);
    assert.deepEqual(rows, []);
    assert.equal((await request("/admin/dpa/accept", "POST", consent)).status, 200);
    assert.equal((await proxy()).data.withdrawalAvailable, true);
    assert.equal((await proxy(submission)).status, 201);
});

test("proxy rechecks the shop after reservation and always releases the lease", async t => {
    const state = await fixture(t, { dpaAcceptedAt: new Date() });
    state.afterReservation = () => { state.shop.dpaAcceptedAt = null; };
    assert.equal((await state.proxy(submission)).status, 403);
    assert.deepEqual(state.events, [["reserve", domain, email], ["release", "lease"]]);
    state.events.length = 0;
    state.shop.dpaAcceptedAt = new Date();
    state.afterReservation = () => { state.shop.id = "replacement"; };
    assert.equal((await state.proxy(submission)).status, 403);
    assert.deepEqual(state.events, [["reserve", domain, email], ["release", "lease"]]);
});

test("pre-existing acceptance never overrides uninstall, billing or order ownership checks", async t => {
    const state = await fixture(t, { dpaAcceptedAt: new Date(), uninstalledAt: new Date() });
    assert.equal((await state.proxy(submission)).status, 404);
    state.shop.uninstalledAt = null;
    state.shop.plan = "PAYMENT_REQUIRED";
    assert.equal((await state.proxy(submission)).status, 402);
    state.shop.plan = "PRO";
    assert.equal((await state.proxy({ ...submission, customerEmail: "someone-else@example.invalid" })).status, 422);
    assert.deepEqual(state.rows, []);
});

test("historic timestamps follow only the configured agreement boundary on both routers", async t => {
    const past = new Date("2020-02-01T00:00:00Z");
    const state = await fixture(t, { dpaAcceptedAt: past });
    const outdated = dpaCutoff !== null && dpaCutoff > past.getTime() && dpaCutoff <= Date.now();
    assert.equal((await state.request("/admin/requests")).status, outdated ? 403 : 200);
    assert.equal((await state.proxy()).data.withdrawalAvailable, !outdated);
    assert.equal((await state.proxy(submission)).status, outdated ? 403 : 201);
    if (outdated) {
        assert.deepEqual(state.events, []);
        assert.equal((await state.request("/admin/me")).data.shop.dpaStatus, "outdated");
        assert.equal((await state.request("/admin/dpa/accept", "POST", { ...consent, dpaRequiredFrom: null })).status, 403);
        assert.equal(state.shop.dpaAcceptedAt, past);
        assert.equal((await state.request("/admin/dpa/accept", "POST", consent)).status, 200);
        assert.ok(state.shop.dpaAcceptedAt > past);
        assert.equal((await state.proxy(submission)).status, 201);
    }
});

test("the onboarding control sends only checked, current terms and reloads once after success", async () => {
    const source = await readFile(new URL("../web/src/pages/DpaPage.jsx", import.meta.url), "utf8");
    const begin = source.indexOf("async function acceptDpa()");
    const end = source.indexOf("\n    return (", begin);
    assert.ok(begin >= 0 && end > begin);
    const calls = [];
    const context = vm.createContext({
        checked: false, loading: false, language: "fr", requiredFrom: terms,
        setLoading(value) { context.loading = value; }, setError() {},
        apiSend: async (path, method, data) => calls.push([path, method, { ...data }]),
        onAccepted: async () => calls.push("reload"),
    });
    vm.runInContext(source.slice(begin, end), context);
    await context.acceptDpa();
    context.checked = true;
    context.loading = true;
    await context.acceptDpa();
    assert.deepEqual(calls, []);
    context.loading = false;
    await context.acceptDpa();
    assert.deepEqual(calls, [["/admin/dpa/accept", "POST", consent], "reload"]);
    assert.equal(context.loading, false);
});

test("stale admin pages request onboarding without retrying, redirecting or replaying the original action", async () => {
    const source = await readFile(new URL("../web/src/api.js", import.meta.url), "utf8");
    const calls = [];
    const context = vm.createContext({
        getSessionToken: async () => "fixture", app: {}, publicMessage: () => "",
        window: { dispatchEvent: event => calls.push(event.type) }, Event,
        fetch: async url => {
            calls.push(url);
            return new Response(JSON.stringify({ code: "DPA_REQUIRED", redirectTo: "ignored" }), { status: 403 });
        },
    });
    vm.runInContext(source.replace(/^import .+;\r?$/gm, "").replace(/^export /gm, ""), context);
    await assert.rejects(context.apiSend("/admin/requests/123", "PATCH", {}), error =>
        error.status === 403 && context.apiRedirect(error) === undefined);
    await assert.rejects(context.apiDownload("/admin/export.csv"));
    assert.deepEqual(calls, ["/admin/requests/123", "app:dpa-required", "/admin/export.csv", "app:dpa-required"]);
});

test("status-only edits use minimal projections, preserve audit and send no customer data", async t => {
    const { request, shop } = await fixture(t, { dpaAcceptedAt: new Date() });
    const record = {
        id: "request", shopId: shop.id, status: "RECEIVED", resolvedAt: null,
        customerName: "Fixture", customerEmail: email, reason: "private fixture",
    };
    const reads = [], updates = [], audits = [];
    stub(t, prisma, "$transaction", async run => run({
        withdrawalRequest: {
            async findFirst(args) {
                reads.push(args);
                return args.where.id === record.id && args.where.shopId === shop.id ? { ...record } : null;
            },
            async update(args) {
                updates.push(args);
                // Even an unexpected wider database result must not escape.
                return { ...Object.assign(record, args.data) };
            },
        },
        dataAccessAudit: { async create({ data }) { audits.push(data); } },
    }));
    const patch = status => request("/admin/requests/request", "PATCH", { status, shopId: "another" });
    assert.equal((await patch("INVALID")).status, 400);
    assert.equal(reads.length, 0);
    let previous = record.status;
    let resolved;
    for (const status of ["CONFIRMED", "APPROVED", "REJECTED", "REVIEWED", "RECEIVED"]) {
        const result = await patch(" " + status.toLowerCase() + " ");
        assert.equal(result.status, 204);
        assert.equal(result.data, "");
        assert.equal(result.headers.has("content-type"), false);
        assert.equal(result.headers.has("etag"), false);
        assert.equal(result.headers.get("cache-control"), "no-store");
        const where = { id: record.id, shopId: shop.id };
        assert.deepEqual(reads.at(-1), { where, select: { id: true, status: true, resolvedAt: true } });
        assert.deepEqual(updates.at(-1).where, where);
        assert.deepEqual(updates.at(-1).select, { id: true });
        assert.equal(record.status, status);
        if (status === "APPROVED") {
            assert.ok(record.resolvedAt instanceof Date);
            resolved = record.resolvedAt;
        } else if (status === "REJECTED") assert.equal(record.resolvedAt, resolved);
        else assert.equal(record.resolvedAt, null);
        assert.equal(audits.at(-1).action, "WITHDRAWAL_UPDATED");
        assert.equal(audits.at(-1).recordId, record.id);
        assert.equal(audits.at(-1).shopId, shop.id);
        assert.equal(audits.at(-1).reason, "Status changed from " + previous + " to " + status);
        previous = status;
    }
    assert.equal(audits.length, 5);
});

test("status edits keep authentication, DPA, billing and tenant boundaries before updating", async t => {
    const { request, shop, alternate } = await fixture(t, { dpaAcceptedAt: new Date() });
    const calls = [];
    stub(t, prisma, "$transaction", async run => run({
        withdrawalRequest: {
            async findFirst({ where }) {
                calls.push(where);
                return where.shopId === alternate.id ? { id: where.id, status: "RECEIVED" } : null;
            },
            async update() { calls.push("write"); },
        },
        dataAccessAudit: { async create() { calls.push("audit"); } },
    }));
    const edit = (auth = true) => request("/admin/requests/foreign?shop=" + other, "PATCH",
        { shopId: alternate.id, status: "REVIEWED" }, auth);
    assert.equal((await edit(false)).status, 401);
    const missing = await edit();
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.data, { error: "Request not found" });
    shop.dpaAcceptedAt = null;
    assert.equal((await edit()).status, 403);
    shop.dpaAcceptedAt = new Date();
    shop.plan = "PAYMENT_REQUIRED";
    shop.currentSubscriptionStatus = null;
    assert.equal((await edit()).status, 402);
    assert.deepEqual(calls, [{ id: "foreign", shopId: shop.id }]);
});

test("the requests UI applies a 204 locally and retains the existing row on failure", async () => {
    const api = await readFile(new URL("../web/src/api.js", import.meta.url), "utf8");
    const view = await readFile(new URL("../web/src/pages/RequestsPage.jsx", import.meta.url), "utf8");
    const rows = [{ id: "selected", status: "RECEIVED", customerEmail: email }, { id: "other", status: "RECEIVED" }];
    const calls = [], busy = [], errors = [];
    let current = rows;
    let responseStatus = 204;
    const context = vm.createContext({
        getSessionToken: async () => "fixture", app: {}, publicMessage: () => "",
        setUpdatingId: id => busy.push(id), setRows: fn => { current = fn(current); },
        alert: msg => errors.push(msg), t: k => k, report: { update() {} },
        fetch: async (url, options) => {
            calls.push([url, options.method, JSON.parse(options.body)]);
            return new Response(null, { status: responseStatus });
        },
    });
    vm.runInContext(api.replace(/^import .+;\r?$/gm, "").replace(/^export /gm, ""), context);
    vm.runInContext(view.slice(view.indexOf("async function updateStatus("), view.indexOf("async function exportCSV(")), context);
    await context.updateStatus("selected", "APPROVED");
    assert.deepEqual(calls, [["/admin/requests/selected", "PATCH", { status: "APPROVED" }]]);
    assert.deepEqual({ ...current[0] }, { ...rows[0], status: "APPROVED" });
    assert.equal(current[1], rows[1]);
    assert.deepEqual(errors, []);
    responseStatus = 500;
    await context.updateStatus("selected", "REJECTED");
    assert.equal(current[0].status, "APPROVED");
    assert.deepEqual(errors, ["requests.errors.update"]);
    assert.deepEqual(busy, ["selected", null, "selected", null]);
});
