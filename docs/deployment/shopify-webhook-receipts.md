# Shopify webhook rollout and privacy operations

## Before rollout

- Keep the existing webhook subscriptions, app credentials and merchant scopes.
  Preserve the original JSON bytes and Shopify headers at the HTTPS ingress.
- Confirm that the app's existing Partner API client has **Manage apps**
  permission and can read relationship history for the configured app and shop.
  The existing pricing configuration uses Partner API version 2026-07. Verify
  the app GID and API key match this app. Allow for the shared Partner API
  limit of four requests per second per client.
- Back up the database and build Prisma Client from the updated schema.
  Review pending migrations before applying the additive
  `20261213120000_webhook_receipts` migration with the normal migration
  process. It creates one table and its unique keys. It does not rewrite shops,
  credentials, pricing, settings or withdrawals.
- Drain the old webhook handlers before admitting deliveries to the updated
  ones. Avoid mixed versions because old handlers can still apply unguarded
  changes. Keep the receipt table across rollbacks. If the release must stop,
  pause delivery processing and preserve retries until safe handlers are ready.
- Before live traffic, check the four registered topics in a development shop,
  including rapid reinstall, a session with a rejected cached token and an
  older delivery. Confirm that the identity and event timestamps returned by
  the Partner API match the development shop.

## Delivery handling

For uninstall and shop erasure, the service verifies the latest app and shop
relationship through the Partner API, including the application API key, shop
GID and canonical domain. The query looks back 365 days and has a 2.5 second
timeout. A newer installation takes precedence. Shop erasure also requires
48 hours to have elapsed since the confirmed uninstall. Only verified current
uninstalls revoke local credentials and reset the local billing cache.

Monitor webhook status codes. Investigate repeated 400 or 401 responses for
payload, identity, header or secret mismatches. A 503 requests a retry when
history or storage is unavailable or ambiguous. Shopify retries failures
eight times over four hours. Check delivery failures before that window ends,
reconcile missing events with Shopify and arrange verified redelivery or
manual privacy handling if retries are exhausted. Never edit receipts to force
a retry. A committed receipt and its effects are one transaction.

Receipts have no shop foreign key. They keep digests and creation time across
erasure and reinstall. Purging receipts can enable replay. Include them in the
security retention review and restrict access to receipts and privacy audits.
Avoid copying signed bodies, customer details or credentials into support logs.

## Privacy operations

Assign an owner to check the following `DataAccessAudit` actions daily and
complete verified requests within Shopify's deadlines. The HTTP response
only acknowledges delivery. There is no automatic customer-data email.

- For `CUSTOMER_DATA_REQUESTED`, `recordId` is the Shopify data request ID.
  Find the same shop's `CUSTOMER_DATA_REQUEST_MATCH` entries with the reason
  `Shopify data request <ID>`. Each points to a withdrawal ID. Always use
  both the verified shop ID and the withdrawal ID when retrieving a match.
  Confirm the request and store owner independently through the authorized
  Shopify channel and deliver the relevant data to that owner securely.
  Review zero matches if the request lacks a searchable email or order ID.
- For `CUSTOMER_REDACTION_REVIEW`, confirm the original request with Shopify.
  A repeated signed body with a different delivery ID could be a new request.
  The service groups those notices for the same body by UTC day. Earlier
  redactions without receipts also leave ambiguity. For such shops automatic
  erasure stops at the earliest unkeyed redaction audit. Check later records
  manually for each genuine request. The review's `recordId` is the SHA-256
  hex digest of the UTF-8 JSON array containing the topic, Shopify Shop GID,
  the string `delivery` and the Shopify webhook ID, with no extra whitespace.
  Correlate it in a restricted environment. Use only the verified shop and
  signed customer or order identifiers. Never infer authorization from a header.
- A normal uninstall retains merchant configuration and grandfathering.
  A confirmed `shop/redact` erases the shop and related data, including
  entitlement, under the existing privacy policy.

See Shopify's [delivery verification](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries),
[privacy requirements](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance),
[Partner permissions and limits](https://shopify.dev/docs/api/partner/latest)
and [relationship events](https://shopify.dev/docs/api/partner/2026-07/queries/events).
