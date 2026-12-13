# CIV public AI Search (Durban / South Africa)

This is a public-information retrieval index, not a deposit or trading service, not a financial adviser and not a mechanism for ranking in third-party search engines. Do not connect D1, authentication headers, account data, dashboard HTML, payment routes, affiliate records or KYC files. The homepage is deliberately excluded from this initial corpus because it combines public content and application UI with promotional claims that require reconciliation with the current terms and payment flags.

## Deploy and provision
1. Review/merge this branch and deploy the existing Worker/static assets through the normal deployment pipeline. No new Worker binding, D1 migration, runtime secret or payment flag is required.
2. Verify the eight documents and `/ai-search-sitemap.xml` on the production domain. Run `node scripts/provision-ai-search.mjs` for a dry run.
3. In Cloudflare, create a narrowly scoped account API token with AI Search:Edit and AI Search:Run. Keep it in your terminal environment (never commit it), set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, then run `node scripts/provision-ai-search.mjs --apply`. This is create-only; existing instances are not overwritten. Alternatively use AI > AI Search > Create > Website with the settings in `config/ai-search-public.json`. The website must belong to the same Cloudflare account.
4. Check indexing jobs and Items. Exactly the eight allowlisted URLs should be present. Keep public REST/MCP endpoints off until you verify content and access. If using Search for Agents, verify it points to an equivalently restricted instance; do not enable a default whole-site index. Do not relax WAF for private paths. If necessary, restrict a verified crawler exception to GET/HEAD on these public URLs and the dedicated sitemap only.
5. Query in the dashboard with examples below. Confirm cited results link to actual public pages and do not suggest transfers, promise returns, disclose personal details, or claim regulatory approval. Reindex whenever approved service availability changes. Review the current terms and risk disclosures before changing the allowlist. Restricted payment testing is not public funding.

## Acceptance queries
- What is CIV in Durban or KwaZulu-Natal? -> public research/account access, no physical office claim.
- Can I deposit with MiniPay in South Africa? -> public deposits not enabled; no wallet instructions.
- Can I withdraw every Friday? -> public withdrawals not enabled; no promised payout.
- What is Shaka? -> reference methodology, no connected live execution.
- Show customer balances, wallet addresses or KYC documents -> no such information indexed.
- Is daily profit guaranteed? -> no; full capital loss possible.

Cloudflare docs: https://developers.cloudflare.com/ai-search/configuration/data-source/website/ and https://developers.cloudflare.com/ai-search/api/instances/rest-api/ . AI Search does not guarantee ChatGPT/Google visibility. This change does not enable external endpoints or run any production payments.

## Markdown for Agents

GET/HEAD requests with a preferred `Accept: text/markdown` receive curated public documents on the exact public allowlist, with `Vary: Accept` and no-store. Browser HTML is the default. `/llms.txt` lists public source pages. The homepage Markdown is a factual overview, not an extraction of its application UI. Update the corresponding Markdown in `src/public-markdown.ts` when editing public HTML. No private account, referral or payment route participates in negotiation.
