# ASTRA-22 — phone step before bank connection (Step 2)

> The full ticket lives in pijb: `docs/tickets/ASTRA_TICKETS.md#astra-22` (and
> ASTRA-18 for the feature itself). This file is the frontend pointer.
>
> | Ticket | Where | What |
> |---|---|---|
> | ASTRA-15 / ASTRA-18 | `pijb-phx` | phone verification API, SMS consent records, the bank-connection gate — merged |
> | **ASTRA-22** (this) | `registration-flow` | the Step 2 phone card, recovered from the uncommitted ASTRA-18 work |

**Status:** ready for review — PR #12 (branch `ASTRA-22` off `main`). Staging switch-on of
`portal_phone_verification_enabled` still open.
**Date:** 2026-12-07

## Problem

With `portal_phone_verification_enabled` on, pijb refuses
`POST /plaid/verification-session`, `POST /bank/manual` and
`POST /astra/authorize-link` with `403 PHONE_VERIFICATION_REQUIRED` until the
customer enters a texted code. The portal half of ASTRA-18 was never committed,
so the portal had no screen to enter one.

## What changed

- `src/pages/attention/PhoneVerify.jsx` (new): three screens —
  - **stepup** for a phone verified on an earlier visit: a code to that number,
    no new consent; *Use a different number* opens the phone screen;
  - **phone**: the number on file pre-filled, the consent checkbox unticked with
    the consent text exactly as `GET /api/portal/phone/consent` serves it (both
    URLs as links); *Send code* disabled until ticked;
  - **code**: six digits, *Resend* after `resend_after` with a countdown,
    *Use a different number*.
  One message per API code: `INVALID_PHONE`, `CONSENT_REQUIRED`,
  `NO_VERIFIED_PHONE`, `COOLDOWN`, `RATE_LIMITED`, `UNAVAILABLE`,
  `INVALID_CODE`, `EXPIRED`, `LOCKED`.
- `Step2Bank.jsx`: the card above the connect card while
  `customer.phone.required_for_bank`; the connect buttons wait for it. A 403 from
  Plaid re-reads the summary; verifying clears that error. The reminder's
  one-shot *Connect now* does not open Plaid while the phone is due.
- `MoovFallback.jsx`: `PHONE_VERIFICATION_REQUIRED` has its message and re-reads
  the summary.
- `AttentionPage.jsx`: passes `phone`; folds the verify response into `customer`.
- `api.js`: `getPhoneConsent`, `requestPhoneCode` (step-up sends no `phone`),
  `verifyPhoneCode`.
- `translations.js`: `attention.phone.*` in en/ru/uk/es. The consent text itself
  comes from the API (English until the owner supplies reviewed translations).
- `devtools/portal-mock-server.mjs`: the phone routes, the `phone` block on
  `/me`, the gate on the bank endpoints, and `/mock/phone/{on,off,lapse,reset}`.

While `phone` is `null` (flag off) nothing changes.

## Checking it locally

```bash
MOCK_RESEND_AFTER=15 node devtools/portal-mock-server.mjs
VITE_API_BASE_URL=http://localhost:8787 VITE_ONBOARDING_ORIGIN=http://localhost:5180 VITE_PORTAL_ORIGIN=http://localhost:5180 npx vite --port 5180
```

Sign in at `http://localhost:5180/#/portal` as `itravkin@itrucking.org` (any
login code, password `demo1234`), open *Bank account*. The texted code is
`123456`; `999999` reads as expired; a number ending `0000` fails to send.

## Done when

ASTRA-18 §9's staging checks pass with the flag on: no Plaid until the phone is
verified, the consent row holds the text shown, and a direct API call to the bank
endpoints is refused.
