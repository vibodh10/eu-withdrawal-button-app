import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

process.env.SHOPIFY_API_KEY ||= "webhook-test";
process.env.SHOPIFY_API_SECRET ||= "webhook-fixture-only";
process.env.SHOPIFY_PARTNER_APP_ID ||= "gid://shopify/App/111";
process.env.SHOPIFY_APP_PRICING_PAID_HANDLES ||= "pro";

const { createWebhookHandler, webhookRouter } = await import("../src/routes/webhooks.js");
const { ensureManagedInstallation, persistCredentialPairForObservedState } =
    await import("../src/lib/managedInstallation.js");
const { ShopifyAdminUnauthorizedError, syncManagedPricingForShop } = await import("../src/lib/shopify.js");
const { refreshAndSaveOfflineToken } = await import("../src/lib/offlineTokens.js");

const now = Date.now();
const ago = hours => new Date(now - hours * 3600000);
const domain = "first-shop.myshopify.com";
const other = "second-shop.myshopify.com";
const gid = "gid://shopify/Shop/101";
const email = "customer@example.invalid";
const identity = { shop_domain: domain, shop_id: 101 };
const app = { id: process.env.SHOPIFY_PARTNER_APP_ID, apiKey: process.env.SHOPIFY_API_KEY };
const uninstall = "app/uninstalled";
const erase = "shop/redact";
const redact = "customers/redact";
const request = "customers/data_request";
const bodies = {
    [uninstall]: { id: 101, myshopify_domain: domain, domain: "store.example.invalid" },
    [erase]: identity,
    [redact]: { ...identity, customer: { email }, orders_to_redact: [] },
    [request]: { ...identity, customer: { email }, orders_requested: [], data_request: { id: 88 } },
};

function pair(suffix) {
    return {
        accessToken: "access-" + suffix, refreshToken: "refresh-" + suffix,
        accessTokenExpiresAt: new Date(now + 3600000),
        refreshTokenExpiresAt: new Date(now + 86400000),
    };
}

function installed(overrides = {}) {
    return {
        id: "a", shopDomain: domain, shopifyShopId: gid, ...pair("original"),
        authVersion: 4, tokenStatus: "ACTIVE", tokenType: "EXPIRING_OFFLINE",
        tokenRefreshClaimId: null, installedAt: ago(200), uninstalledAt: null,
        plan: "PRO", currentPlanHandle: "pro", currentSubscriptionId: "subscription",
        currentSubscriptionStatus: "ACTIVE", billingVersion: 7, billingSyncedAt: ago(110),
        grandfatheredFreeAt: ago(200), grandfatheredFreeRevokedAt: ago(180),
        brandingName: "Existing branding", dpaAcceptedAt: ago(199), ...overrides,
    };
}

function relationship(overrides = {}) {
    return {
        id: "uninstall-1", eventType: "RELATIONSHIP_UNINSTALLED",
        occurredAt: ago(96).toISOString(), shop: { id: gid, myshopifyDomain: domain },
        subject: app, ...overrides,
    };
}

function fixture(topic, { body = bodies[topic], headers = {}, raw, parsed = {}, id, time } = {}) {
    const rawBody = Buffer.from(raw ?? JSON.stringify(body, null, 2));
    return {
        rawBody, body: parsed,
        headers: {
            "x-shopify-hmac-sha256": createHmac("sha256", process.env.SHOPIFY_API_SECRET)
                .update(rawBody).digest("base64"),
            "x-shopify-shop-domain": domain, "x-shopify-topic": topic,
            "x-shopify-webhook-id": id || "delivery-" + topic,
            "x-shopify-triggered-at": (time || ago(topic === uninstall ? 96 : 24)).toISOString(),
            ...headers,
        },
    };
}

function matches(row, where) {
    return Object.entries(where).every(([key, value]) => {
        if (key === "OR") return value.some(part => matches(row, part));
        if (value instanceof Date) return +row[key] === +value;
        if (value?.lte) return row[key] <= value.lte;
        if (value?.in) return value.in.includes(value.mode === "insensitive" ? row[key].toLowerCase() : row[key]);
        return row[key] === value;
    });
}

function harness() {
    const state = {
        shops: [installed(), installed({ id: "b", shopDomain: other, shopifyShopId: "gid://shopify/Shop/202" })],
        records: [
            { id: "match", shopId: "a", customerEmail: email.toUpperCase(), createdAt: ago(80) },
            { id: "order", shopId: "a", customerEmail: "old@example.invalid", orderId: "gid://shopify/Order/4", createdAt: ago(80) },
            { id: "future", shopId: "a", customerEmail: email, createdAt: ago(1) },
            { id: "other", shopId: "b", customerEmail: email, orderId: "gid://shopify/Order/4", createdAt: ago(80) },
        ],
        receipts: [], audits: [],
    };
    const env = { state, timeline: [relationship()], queries: 0, partnerCalls: 0, failAudit: false };
    const db = {
        async $transaction(work) {
            const before = structuredClone(state);
            try { return await work(db); }
            catch (error) { Object.assign(state, before); throw error; }
        },
        async $queryRaw(sql, signedDomain, signedGid) {
            assert.match(sql.join("?"), /FOR UPDATE/);
            return structuredClone(state.shops.filter(s =>
                s.shopDomain === signedDomain || s.shopifyShopId === signedGid));
        },
        webhookReceipt: {
            async findUnique({ where }) {
                return state.receipts.find(r => matches(r, where));
            },
            async createMany({ data: [entry], skipDuplicates }) {
                assert.equal(skipDuplicates, true);
                if (state.receipts.some(r => r.key === entry.key ||
                    (entry.deliveryKey && r.deliveryKey === entry.deliveryKey))) return { count: 0 };
                state.receipts.push(entry);
                return { count: 1 };
            },
        },
        shop: {
            async findUnique({ where }) {
                return structuredClone(state.shops.find(s => matches(s, where)) || null);
            },
            async updateMany({ where, data }) {
                const shop = state.shops.find(s => matches(s, where));
                if (!shop) return { count: 0 };
                for (const [key, value] of Object.entries(data)) {
                    shop[key] = value?.increment ? shop[key] + value.increment : value;
                }
                return { count: 1 };
            },
            async create({ data }) {
                if (state.shops.some(s => s.shopDomain === data.shopDomain)) {
                    throw Object.assign(new Error("duplicate"), { code: "P2002" });
                }
                const row = { id: "created", ...data };
                state.shops.push(row);
                return structuredClone(row);
            },
            async delete({ where }) {
                state.shops = state.shops.filter(s => !matches(s, where));
            },
        },
        withdrawalRequest: {
            async deleteMany({ where }) {
                env.queries++;
                const before = state.records.length;
                state.records = state.records.filter(r => !matches(r, where));
                return { count: before - state.records.length };
            },
            async findMany({ where, select }) {
                env.queries++;
                assert.deepEqual(select, { id: true });
                return state.records.filter(r => matches(r, where)).map(({ id }) => ({ id }));
            },
        },
        dataAccessAudit: {
            async findFirst({ where }) {
                return state.audits.find(a => matches(a, where));
            },
            async create({ data }) {
                if (env.failAudit) throw new Error("simulated transaction failure");
                state.audits.push(data);
            },
            async createMany({ data }) { state.audits.push(...data); },
        },
    };
    env.db = db;
    env.send = async (topic, options = {}) => {
        const handler = createWebhookHandler(options.route || topic, {
            database: db,
            partnerQuery: async (query, variables) => {
                env.partnerCalls++;
                assert.match(query, /OCCURRED_AT_DESC/);
                assert.equal(variables.appId, app.id);
                assert.equal(variables.shopId, gid);
                if (env.beforeLock) await env.beforeLock();
                return { events: { edges: env.timeline.map(node => ({ node })) } };
            },
        });
        return handler(options.req || fixture(topic, options), { sendStatus: status => status });
    };
    return env;
}

test("the configured uninstall and all three compliance routes have POST handlers", () => {
    for (const name of Object.keys(bodies)) {
        assert.ok(webhookRouter.stack.some(layer =>
            layer.route?.path === "/" + name && layer.route.methods.post));
    }
});

for (const topic of Object.keys(bodies)) {
    test(topic + " authenticates original bytes only and rejects malformed deliveries", async () => {
        const env = harness();
        const before = structuredClone(env.state);
        for (const req of [
            { ...fixture(topic), rawBody: undefined, body: bodies[topic] },
            { ...fixture(topic), rawBody: Buffer.from(JSON.stringify(bodies[topic])) },
            fixture(topic, { headers: { "x-shopify-hmac-sha256": "invalid" } }),
        ]) assert.equal(await env.send(topic, { req }), 401);
        assert.equal(await env.send(topic, { raw: "{" }), 400);
        for (const key of ["topic", "shop-domain", "triggered-at", "webhook-id"]) {
            assert.equal(await env.send(topic, { headers: { ["x-shopify-" + key]: undefined } }), 400);
        }
        assert.deepEqual(env.state, before);
        assert.equal(env.partnerCalls, 0);
    });

    test(topic + " rejects swapped tenant headers, GID conflicts and cross-topic reuse", async () => {
        const env = harness();
        const before = structuredClone(env.state);
        assert.equal(await env.send(topic, { headers: { "x-shopify-shop-domain": other } }), 400);
        for (const different of Object.keys(bodies).filter(t => t !== topic)) {
            assert.equal(await env.send(topic, { route: different }), 400);
            assert.equal(await env.send(topic, { body: bodies[different] }), 400);
        }
        assert.deepEqual(env.state, before);
        env.state.shops[0].shopifyShopId = "gid://shopify/Shop/303";
        assert.equal(await env.send(topic), 400);
        env.state.shops[0].shopifyShopId = null;
        env.state.shops[1].shopifyShopId = gid;
        assert.equal(await env.send(topic), 400);
        assert.equal(env.queries, 0);
        assert.equal(env.state.receipts.length, 0);
    });
}

test("data requests leave only scoped references for owner fulfilment and return an acknowledgement", async () => {
    const env = harness();
    const body = { ...bodies[request], orders_requested: [4] };
    const parsed = { ...body, shop_domain: other, shop_id: 202 };
    assert.equal(await env.send(request, { body, parsed }), 200);
    assert.deepEqual(env.state.audits.map(a => a.recordId), ["88", "match", "order"]);
    assert.equal(env.state.audits[0].recordCount, 2);
    assert.ok(env.state.audits.every(a => a.shopId === "a"));
    assert.doesNotMatch(JSON.stringify(env.state.audits), /@/);
    assert.equal(await env.send(request, { body }), 200);
    assert.equal(await env.send(request, { body, id: "changed", time: ago(0) }), 200);
    assert.equal(env.queries, 1);
    assert.equal(env.state.records.length, 4);
    assert.equal(env.partnerCalls, 0);
    assert.equal(await env.send(request, {
        body: { ...body, data_request: { id: 89 } }, id: "another", time: ago(0),
    }), 200);
    assert.equal(env.state.audits[3].recordCount, 3);
});

test("a delayed email-only erasure preserves other tenants, other people and later records", async () => {
    const env = harness();
    env.state.shops[0].shopifyShopId = null;
    assert.equal(await env.send(redact, { parsed: bodies[request] }), 200);
    assert.deepEqual(env.state.records.map(r => r.id), ["order", "future", "other"]);
    assert.equal(env.state.audits[0].recordCount, 1);
    const after = structuredClone(env.state);
    assert.equal(await env.send(redact), 200);
    assert.deepEqual(env.state, after);
    env.state.shops[0].installedAt = ago(2);
    for (const id of ["different", "different", "different-again"]) {
        assert.equal(await env.send(redact, { time: ago(0), id }), 200);
    }
    assert.deepEqual(env.state.records, after.records);
    assert.equal(env.queries, 1);
    assert.deepEqual(env.state.audits.map(a => a.action),
        ["CUSTOMER_DATA_REDACTED", "CUSTOMER_REDACTION_REVIEW"]);
});

test("a historical unkeyed erasure cannot be reused to delete later records with a changed timestamp", async () => {
    const env = harness();
    env.state.audits.push({
        shopId: "a", action: "CUSTOMER_DATA_REDACTED", actorType: "SHOPIFY_WEBHOOK",
        recordId: null, createdAt: ago(60),
    });
    assert.equal(await env.send(redact, { time: ago(0) }), 200);
    assert.deepEqual(env.state.records.map(r => r.id), ["order", "future", "other"]);
    assert.equal(env.state.audits[1].action, "CUSTOMER_REDACTION_REVIEW");
    assert.equal(env.state.audits[2].recordCount, 1);
    assert.equal(await env.send(redact, { time: ago(0) }), 200);
    assert.equal(env.state.audits.length, 3);
});

test("order-only compliance requests remain scoped, including the legacy GDPR route", async () => {
    const env = harness();
    for (const topic of [request, redact]) {
        const body = { ...bodies[topic], customer: { id: 7, email: null },
            [topic === request ? "orders_requested" : "orders_to_redact"]: [4] };
        assert.equal(await env.send(topic, { body, route: "gdpr" }), 200);
    }
    assert.deepEqual(env.state.records.map(r => r.id), ["match", "future", "other"]);
    assert.deepEqual(env.state.audits.map(a => a.recordId).slice(0, 2), ["88", "order"]);
    assert.equal(await env.send(uninstall, { route: "gdpr" }), 400);
});

test("redaction matches literal email punctuation and ignores a different address", async () => {
    const env = harness();
    env.state.records[0].customerEmail = "A_B%@example.invalid";
    env.state.records[1].customerEmail = "axba@example.invalid";
    const body = { ...bodies[redact], customer: { email: " a_b%@example.invalid " } };
    assert.equal(await env.send(redact, { body }), 200);
    assert.deepEqual(env.state.records.map(r => r.id), ["order", "future", "other"]);
});

test("unknown merchants and customers without searchable fields never cause an unfiltered operation", async () => {
    const env = harness();
    for (const topic of [request, redact]) {
        assert.equal(await env.send(topic, { body: { ...bodies[topic], customer: { id: 7 } } }), 200);
    }
    env.state.shops.shift();
    for (const topic of [request, redact]) {
        assert.equal(await env.send(topic, { id: "missing" }), 200);
    }
    assert.equal(env.queries, 0);
    assert.equal(env.state.records.length, 4);
});

test("invalid signed fields and unsafe numeric IDs are rejected before querying any records", async () => {
    const env = harness();
    for (const extra of [
        { shop_domain: [domain] }, { shop_domain: "https://" + domain },
        { shop_id: 0 }, { shop_id: Number.MAX_SAFE_INTEGER + 1 },
        { shop_id: {} }, { customer: { email: {} } }, { orders_to_redact: [null] },
    ]) assert.equal(await env.send(redact, { body: { ...bodies[redact], ...extra } }), 400);
    assert.equal(await env.send(request, { body: { ...bodies[request], data_request: {} } }), 400);
    assert.equal(env.queries, 0);
});

for (const topic of [redact, request, erase]) {
    test(topic + " rolls back on audit failure, then accepts a retry exactly once", async () => {
        const env = harness();
        const before = structuredClone(env.state);
        env.failAudit = true;
        assert.equal(await env.send(topic), 503);
        assert.deepEqual(env.state, before);
        env.failAudit = false;
        assert.equal(await env.send(topic), 200);
        const after = structuredClone(env.state);
        assert.equal(await env.send(topic), 200);
        assert.deepEqual(env.state, after);
        assert.ok(after.audits.length > 0);
    });
}

test("uninstall, duplicate, managed reinstall and replay protect paid state and grandfathering", async () => {
    const env = harness();
    const before = structuredClone(env.state);
    assert.equal(await env.send(uninstall), 200);
    const shop = env.state.shops[0];
    assert.equal(shop.authVersion, 5);
    assert.equal(shop.accessToken, null);
    assert.equal(shop.refreshToken, null);
    assert.equal(shop.currentSubscriptionId, null);
    assert.deepEqual(shop.uninstalledAt, ago(96));
    assert.equal(await env.send(uninstall), 200);
    assert.equal(await env.send(uninstall, { id: "another" }), 200);
    assert.equal(shop.authVersion, 5);
    await ensureManagedInstallation({
        prisma: env.db, shopDomain: domain, idToken: "new-session", now: +ago(12),
        exchangeToken: async () => pair("new"),
    });
    assert.deepEqual(shop.installedAt, ago(12));
    assert.equal(shop.accessToken, "access-new");
    for (const field of ["grandfatheredFreeAt", "grandfatheredFreeRevokedAt", "brandingName", "dpaAcceptedAt"]) {
        assert.deepEqual(shop[field], before.shops[0][field]);
    }
    Object.assign(shop, { currentSubscriptionId: "new-plan", currentSubscriptionStatus: "ACTIVE", plan: "PRO" });
    const reinstalled = structuredClone(env.state);
    env.timeline.unshift(relationship({ eventType: "RELATIONSHIP_INSTALLED", occurredAt: ago(13).toISOString() }));
    assert.equal(await env.send(uninstall), 200);
    assert.equal(await env.send(uninstall, { id: "new-header" }), 200);
    assert.equal(await env.send(erase), 200);
    assert.equal(await env.send(uninstall, { id: "new-header", time: ago(1) }), 503);
    assert.deepEqual(env.state, reinstalled);
    env.timeline.unshift(relationship({ id: "uninstall-2", occurredAt: ago(2).toISOString() }));
    assert.equal(await env.send(uninstall, { id: "second-cycle", time: ago(2) }), 200);
    assert.equal(shop.authVersion, 7);
    assert.deepEqual(shop.uninstalledAt, ago(2));
    assert.deepEqual(env.state.shops[1], before.shops[1]);
});

test("an authoritative shop ID resolves a null uninstall domain and rejects a swapped header", async () => {
    const env = harness();
    const body = { id: "101", myshopify_domain: null };
    assert.equal(await env.send(uninstall, { body, headers: { "x-shopify-shop-domain": other } }), 400);
    assert.equal(await env.send(uninstall, { body }), 200);
    assert.equal(env.state.shops[0].accessToken, null);
    assert.equal(env.state.shops[1].accessToken, "access-original");
});

test("confirmed uninstall fences a pending first installation and allows a fresh one", async () => {
    const env = harness();
    env.state.shops.shift();
    assert.equal(await env.send(uninstall), 200);
    await assert.rejects(persistCredentialPairForObservedState({
        prisma: env.db, shopDomain: domain, observedShop: null, credentials: pair("stale"),
    }), /state changed/);
    const row = await ensureManagedInstallation({
        prisma: env.db, shopDomain: domain, idToken: "new-session",
        exchangeToken: async () => pair("fresh"),
    });
    assert.equal(row.authVersion, 2);
    assert.equal(row.accessToken, "access-fresh");
    assert.equal(row.shopifyShopId, gid);
});

test("shop erasure handles a missing uninstall, late uninstall and a valid subsequent cycle", async () => {
    const env = harness();
    assert.equal(await env.send(erase), 200);
    assert.deepEqual(env.state.shops.map(s => s.id), ["b"]);
    assert.deepEqual(env.state.records.map(r => r.id), ["other"]);
    assert.equal(await env.send(uninstall), 200);
    assert.deepEqual(env.state.shops.map(s => s.id), ["b"]);
    await ensureManagedInstallation({
        prisma: env.db, shopDomain: domain, idToken: "new-session", now: +ago(80),
        exchangeToken: async () => pair("fresh"),
    });
    assert.equal(await env.send(erase, { id: "replay" }), 503);
    assert.equal(env.state.shops.length, 2);
    env.timeline = [relationship({ id: "next-cycle", occurredAt: ago(60).toISOString() })];
    assert.equal(await env.send(erase, { id: "new-delivery", time: ago(10) }), 200);
    assert.equal(env.state.shops.length, 1);
    assert.equal(env.state.audits.length, 2);
});

for (const topic of [uninstall, erase]) {
    test(topic + " fails closed on unavailable, ambiguous or mismatched Partner history", async () => {
        const env = harness();
        const before = structuredClone(env.state);
        for (const timeline of [
            [], [relationship(), relationship()], [relationship({ subject: { ...app, apiKey: "different" } })],
            [relationship({ subject: { ...app, id: "different" } })],
            [relationship({ shop: { id: "wrong", myshopifyDomain: domain } })],
            [relationship({ occurredAt: "invalid" })], [relationship({ eventType: "unexpected" })],
        ]) {
            env.timeline = timeline;
            assert.equal(await env.send(topic), 503);
        }
        env.timeline = [relationship({ shop: { id: gid, myshopifyDomain: other } })];
        assert.equal(await env.send(topic), 400);
        assert.deepEqual(env.state, before);
    });

    test(topic + " cannot overwrite OAuth credentials persisted during Partner verification", async () => {
        const env = harness();
        env.beforeLock = () => persistCredentialPairForObservedState({
            prisma: env.db, shopDomain: domain, observedShop: structuredClone(env.state.shops[0]),
            credentials: pair("oauth"), now: +ago(7),
        });
        assert.ok([200, 503].includes(await env.send(topic)));
        assert.equal(env.state.shops[0].accessToken, "access-oauth");
        assert.equal(env.state.shops[0].currentSubscriptionId, "subscription");
        assert.equal(env.state.shops[0].plan, "PRO");
        assert.equal(env.state.shops[0].authVersion, 5);
        assert.equal(env.state.records.length, 4);
    });
}

test("shop redaction cannot run early for a newer uninstall", async () => {
    const env = harness();
    env.timeline = [relationship({ occurredAt: ago(12).toISOString() })];
    const before = structuredClone(env.state);
    assert.equal(await env.send(erase), 200);
    assert.equal(await env.send(erase, { time: ago(1) }), 503);
    assert.deepEqual(env.state, before);
});

test("out-of-order deliveries do not acquire the next uninstall's receipts", async () => {
    const env = harness();
    env.timeline = [relationship({ id: "later-cycle", occurredAt: ago(54).toISOString() })];
    const before = structuredClone(env.state);
    assert.equal(await env.send(uninstall, { time: ago(150) }), 200);
    assert.equal(await env.send(erase, { time: ago(100) }), 200);
    assert.deepEqual(env.state, before);
    assert.equal(await env.send(uninstall, { time: ago(54), id: "fresh" }), 200);
    assert.deepEqual(env.state.shops[0].uninstalledAt, ago(54));
    assert.equal(await env.send(erase, { time: ago(5), id: "fresh-redact" }), 200);
    assert.equal(env.state.shops.length, 1);
});

test("a stale relationship response cannot erase the tombstone of a newer installation", async () => {
    const env = harness();
    Object.assign(env.state.shops[0], {
        installedAt: ago(36), uninstalledAt: ago(12), accessToken: null, refreshToken: null,
    });
    const before = structuredClone(env.state);
    assert.equal(await env.send(erase, { time: ago(48) }), 200);
    assert.deepEqual(env.state, before);
});

test("an uninstall between failed refresh and session recovery prevents the old exchange", async () => {
    const env = harness();
    env.state.shops[0].accessTokenExpiresAt = ago(1);
    let exchanges = 0;
    await assert.rejects(ensureManagedInstallation({
        prisma: env.db, shopDomain: domain, idToken: "before-uninstall",
        refreshToken: async () => {
            await env.send(uninstall);
            throw new Error("refresh no longer valid");
        },
        exchangeToken: async () => { exchanges++; return pair("stale"); },
    }), /state changed/);
    assert.equal(exchanges, 0);
    assert.equal(env.state.shops[0].accessToken, null);
});

test("a rapid reinstall can recover a locally fresh but revoked pair only on Admin 401", async () => {
    const env = harness();
    let recoveries = 0;
    const original = structuredClone(env.state.shops[0]);
    const recoverRejectedToken = rejectedShop => ensureManagedInstallation({
        prisma: env.db, shopDomain: domain, idToken: "new-session", rejectedShop,
        refreshToken: (shop, options) => refreshAndSaveOfflineToken(shop, {
            ...options, refreshToken: async () => { throw new Error("revoked"); },
        }),
        exchangeToken: async () => { recoveries++; return pair("reinstalled"); },
    });
    const opts = {
        recoverRejectedToken,
        adminQuery: async shop => {
            if (shop.accessToken === "access-original") throw new ShopifyAdminUnauthorizedError();
            return { app, shop: { id: gid, myshopifyDomain: domain } };
        },
        partnerQuery: async () => ({
            activeSubscription: {
                app, shop: { id: gid, myshopifyDomain: domain }, legacySubscriptionId: "paid",
                items: [{ handle: "pro" }],
            },
        }),
    };
    await assert.rejects(syncManagedPricingForShop(env.db, original, {
        ...opts, adminQuery: async () => { throw new Error("transient"); },
    }), /transient/);
    assert.equal(recoveries, 0);
    const { shop } = await syncManagedPricingForShop(env.db, original, opts);
    assert.equal(recoveries, 1);
    assert.equal(shop.accessToken, "access-reinstalled");
    assert.equal(shop.currentSubscriptionId, "paid");
    assert.equal(shop.plan, "PRO");
    await assert.rejects(recoverRejectedToken(original), /state changed/);
    assert.equal(recoveries, 1);
    assert.equal(await env.send(uninstall), 200);
    assert.deepEqual(env.state.shops[0], shop);
});
