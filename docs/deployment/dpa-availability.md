# DPA enforcement and withdrawal availability

Apply this check **before rollout**, before enabling a new cutoff and again just before a scheduled cutoff takes effect. Include existing paid, trial and grandfathered shops, including shops that have not recently opened the admin. No new database migration is required for this change.

## Acceptance policy

- Leave `DPA_REQUIRED_FROM_UTC` unset by default. An existing valid acceptance continues across token refreshes and reinstalls that preserve the same shop record. A deleted shop recreated after redaction needs explicit acceptance.
- Set a cutoff only for an approved agreement change. Use an ISO UTC time ending in `Z`, with seconds and optional milliseconds. The timestamp is inclusive. On or after that instant an earlier acceptance requires renewal. Future cutoffs do not activate early. Invalid values prevent startup. Use the same setting and synchronized clocks on all instances.
- Verify that the existing [merchant agreement link](https://gl6.com/dpa) displays the intended terms before asking merchants to accept them. The stored field records time only. Do not infer agreement from installation, billing status, shop age or form copy. Do not backfill acceptance or remove an approved cutoff to clear a warning.

## Required check

1. An authorized operator runs `node scripts/checkDpaAvailability.js` using a read-only database connection, the intended environment and no request or SQL debugging. The script reads only installed shops' acceptance times and emits aggregate counts. It checks the rollout policy now and anticipates any configured future cutoff. It cannot verify independently operated withdrawal channels.
2. Exit 0 means all installed records checked are current under that policy. Exit 1 indicates a configuration or execution failure. Resolve the failure and rerun. Exit 2 means **hold rollout for individual review**. Identify affected shops in the authorized database console using the query below. Set the parameter to the same cutoff as the app or SQL NULL if unset. Keep results within the authorized operational system.
3. For each affected live shop, record either a verified explicit acceptance or evidence that a separate working withdrawal function is already available to its customers. Verify that customers can find it, submit a statement and receive confirmation, including on mobile and for existing orders. A support address, policy link, contact form or untested URL alone does not establish continuity. Arrange merchant outreach through the approved channel. No outbound communication is automated by this change.
4. **Do not roll out while any affected live shop lacks both safeguards.** Recheck after any merchant changes and immediately before rollout. For a future cutoff, an earlier click cannot count as acceptance at or after that instant. Arrange uninterrupted independent coverage before scheduling the cutoff. Repeat the check after activation. Require the same readiness before making a newly installed shop's withdrawal launcher the only channel.

```sql
-- Run with a bound timestamptz parameter. Prisma stores UTC in timestamp(3).
WITH policy AS (SELECT $1::timestamptz AT TIME ZONE 'UTC' AS required_from)
SELECT s."id", s."shopDomain"
FROM "Shop" s CROSS JOIN policy p
WHERE s."uninstalledAt" IS NULL AND (
    s."dpaAcceptedAt" IS NULL
    OR s."dpaAcceptedAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    OR s."dpaAcceptedAt" < p.required_from
);
```

## Coordinated rollout

- Build the admin bundle and the storefront asset. Verify the generated asset with `node scripts/buildStorefrontTranslations.js --check`. Confirm earlier webhook migration prerequisites separately.
- Switch the API and its matching admin bundle together. Drain earlier API workers and invalidate stale caches. Verify the new settings response before publishing the updated extension. The new asset requires an explicit availability flag. Old cached admin bundles must reload to send the new explicit agreement fields. Old storefront bundles may still render a form but the updated server rejects ineligible requests before parsing the body.
- Verify a newly installed shop can select a language, read the agreement, check the box and continue to billing. Verify an existing accepted shop can still view its requests and complete a test withdrawal using authorized test data. In both theme blocks verify a shop without acceptance presents localized alternatives and never reports a successful submission. Use a test environment with email disabled.
- Keep the independent channel in service while investigating a disruption. Do not bypass either acceptance or entitlement. Mandatory privacy webhooks and retention jobs continue on their existing authenticated routes.
