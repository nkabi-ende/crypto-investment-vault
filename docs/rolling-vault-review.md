# CIV Rolling Vault — review specification

Status: internal proposal; not approved for public collection. No production configuration, existing balances, eligibility contracts, or funding endpoints are changed by this draft.

## Proposed model
- Continuous account registrations; no fixed cycle admission windows.
- Three nominal stablecoin contribution choices: 100, 200, 500 USDC or USDT. Asset balances remain separate; labels do not guarantee USD conversion.
- No registration or activation fee. Any applicable third-party network/ramp fees must be disclosed separately.
- Each independently verified contribution receives its own 60-day accounting period. The review date is settlement review, not a claim of guaranteed maturity or payout.
- Existing Big 7, Shaka, ADA, MiniPay and Circle infrastructure remains unchanged pending separate review.
- Reinvestments must derive from reconciled, eligible settled amounts; no future contribution may fund another member's payout.
- No fixed daily returns, loss-free language, projected earnings or guaranteed liquidity.

## Review-only member journey
Open `rolling-vault-preview.html` locally. It demonstrates selecting three nominal amounts, date math and the proposed journey. It does not create accounts, accept payments, access wallets or execute requests.

## Production gates
1. Obtain written regulatory classification and required authorisation, and approve the exact membership terms, custody model, contribution eligibility, refund and withdrawal rules.
2. Review existing partner rewards, including source of compensation; do not create a $500 acquisition reward automatically.
3. Define how a 60-day accounting review interacts with any withdrawal rights, early exit, settlement delays and losses.
4. Define explicit capacity/exposure limits and a halt mechanism that does not obstruct reconciliation of funds already received.
5. Design immutable per-contribution records tied to confirmed receipts; use asset-specific ledger entries, canonical receipt IDs, exact amount constraints, transaction finality and idempotent reconciliation. Existing data and historical contracts remain unchanged.
6. With isolated test data, verify the three options, invalid amounts, duplicate receipts, multiple same-member periods, exact UTC start/review boundaries, leap days, late receipts, refunds, KYC, authorization and disabled-public-collection behavior.
7. Independently verify liquidity, custody, trade execution, reporting and approved settlement operations before public funding. Never count customer principal as revenue.

## Implementation boundary
Production is configured as a private canary with public funding disabled in the existing repository. This review must not alter that gate. Existing product rules still allow only 100/200 token amounts in the current funding path. The additional nominal 500 option in the preview has no backend payment wiring. Do not merge a change that advertises these as currently available funding options or implies returns.
