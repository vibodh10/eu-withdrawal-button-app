import "./lib/processDiagnostics.js";
import '@shopify/shopify-api/adapters/node';
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import express from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { log, requestDiagnostics, requestFailure } from "./lib/diagnostics.js";
import cookieParser from 'cookie-parser';
import { fileURLToPath } from 'url';

import { publicRouter } from './routes/public.js';
import { adminRouter } from './routes/admin.js';
import { billingRouter } from './routes/billing.js';
import { webhookRouter } from './routes/webhooks.js';

import { prisma } from "./lib/db.js";
import cronRouter from "./routes/cron.js";
import {shopify} from "./lib/shopify.js";
import {exchangeOfflineToken} from "./lib/offlineTokens.js";
import {persistCredentialPairForObservedState} from "./lib/managedInstallation.js";
import {isShopBlocked, normalizeShopDomain} from "./lib/blockedShops.js";
import { proxyRouter } from "./routes/proxy.js";
import { frameAncestors } from "./middleware/frameAncestors.js";

const app = express();

app.set("query parser", "simple");

const port = Number(process.env.PORT || 3000);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webDistPath = path.resolve(__dirname, '../web/dist');

app.use(requestDiagnostics);

app.disable('x-powered-by');
app.set('trust proxy', true);

app.use(frameAncestors);
app.use(
    helmet({
      frameguard: false,
      crossOriginOpenerPolicy: false,
      crossOriginResourcePolicy: false,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: [
            "'self'",
            "https://cdn.shopify.com"
          ],
          connectSrc: [
            "'self'",
            "https://cdn.shopify.com",
            "https://admin.shopify.com",
            "https://*.myshopify.com"
          ],
          frameAncestors: [(_req, res) => res.locals.frameAncestors],
        },
      },
    })
);

app.use((req, res, next) => {
  res.removeHeader("X-Frame-Options");
  res.removeHeader("Cross-Origin-Opener-Policy");
  res.removeHeader("Cross-Origin-Resource-Policy");
  next();
});

app.use(compression());
app.use(cookieParser());

// Verify identity and DPA eligibility before parsing protected submissions.
// The webhook parser below still captures Shopify's original bytes.
app.use("/admin", adminRouter);
app.use("/proxy", proxyRouter);

app.use(express.json({
  limit: '2mb',
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));

app.use(express.urlencoded({
  extended: true,
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return res.json({ ok: true });
  } catch (err) {
    log.healthFailed(err);
    return res.status(503).json({ ok: false });
  }
});

app.get("/auth", async (req, res) => {
    try {
        const shop = normalizeShopDomain(req.query.shop);

        if (!shop) {
            return res.status(400).send("Invalid shop domain.");
        }

        if (isShopBlocked(shop)) {
            log.oauthBlocked();

            return res.status(403).send(
                "This store cannot install this application."
            );
        }

        return await shopify.auth.begin({
            shop,
            callbackPath: "/auth/callback",
            isOnline: false,
            rawRequest: req,
            rawResponse: res,
        });
    } catch (error) {
        log.oauthStartFailed(error);

        return res.status(500).send(
            "Could not start app installation."
        );
    }
});

app.get("/auth/callback", async (req, res) => {
    try {
        const authResult = await shopify.auth.callback({
            rawRequest: req,
            rawResponse: res,
        });

        const shop = normalizeShopDomain(
            authResult.session?.shop
        );

        const oldAccessToken =
            authResult.session?.accessToken;

        if (!shop) {
            throw new Error(
                "Missing or invalid shop from Shopify auth callback"
            );
        }

        if (isShopBlocked(shop)) {
            log.oauthBlocked();

            return res.status(403).send(
                "This store cannot install this application."
            );
        }

        if (!oldAccessToken) {
            throw new Error(
                "Missing offline access token from Shopify auth callback"
            );
        }

        log.oauthValidated();

        const observedShop = await prisma.shop.findUnique({
            where: {
                shopDomain: shop,
            },
        });

        const exchanged = await exchangeOfflineToken({
            shop,
            oldAccessToken,
        });

        log.tokenExchanged();

        await persistCredentialPairForObservedState({
            prisma,
            shopDomain: shop,
            observedShop,
            credentials: exchanged,
        });

        const redirectUrl =
            await shopify.auth.getEmbeddedAppUrl({
                rawRequest: req,
                rawResponse: res,
            });

        return res.redirect(redirectUrl);
    } catch (err) {
        log.oauthCallbackFailed(err);

        return res.status(500).send(`
      <h1>App installation failed</h1>
      <p>Please try again or contact support.</p>
    `);
    }
});

app.use('/public', publicRouter);
app.use('/billing', billingRouter);
app.use('/webhooks', webhookRouter);
app.use('/cron', cronRouter);

if (fs.existsSync(webDistPath)) {
  app.use(express.static(webDistPath));

  app.get('*', (req, res) => {
    res.sendFile(path.join(webDistPath, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.type('html').send(`<h1>Backend running</h1>`);
  });
}

app.use((_req, res) => res.status(404).send("Not found."));
app.use(requestFailure);

app.listen(port, () => {
  log.listening(port);
});
