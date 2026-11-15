# Google Custom Search JSON API: Current Status (researched 2026-11-15)

## TL;DR

The owner's suspicion is **correct, and then some**. Google's Custom Search JSON API
(the `googleapis.com/customsearch/v1` endpoint used with `GOOGLE_SEARCH_API_KEY` + `GOOGLE_SEARCH_CX`)
**is closed to new customers and will be fully shut down on January 1, 2027.**
A third-party app can no longer sign up for it today; existing customers have a
grace period until 2027-01-01. Full-web search via Programmable Search Engine is
being discontinued entirely; Google's recommended path is Vertex AI Search
(site-restricted) or the new (invite/contact-only) "full web search solution".

## Facts and evidence

1. **API is closed to new customers; shutdown 2027-01-01.**
   Official overview page (last updated 2026-02-18):
   > "The following pricing applies only to existing Custom Search JSON API customers
   > until the service discontinuation on January 1, 2027. **This API is not available
   > for new customers.**"
   https://developers.google.com/custom-search/v1/overview

2. **Closure of new signups began in 2025; full-web search engines restricted.**
   The Programmable Search Engine blog announcement (2026-01-20):
   - All **new** engines must be configured with "Sites to search" (max 50 domains);
     the "Search the entire web" option is no longer available for new engines.
   - Existing engines may keep "Search the entire web" **until January 1, 2027**.
   - For Custom Search JSON API users: "Vertex AI Search is a favorable alternative
     for up to 50 domains. Alternatively, if your use case necessitates full web
     search, contact us to express your interest in and get more information about
     our full web search solution."
   https://programmablesearchengine.googleblog.com/2026/01/updates-to-our-web-search-products.html
   https://support.google.com/programmable-search/answer/12397162

3. **Support threads confirm no extensions and no access for new projects.**
   Google support staff (2026): "we have stopped Custom Search JSON API service from
   January 20, 2026 and no extensions can be provided"; new projects get 403
   "project has no access" even with the API enabled and an engine configured.
   https://support.google.com/programmable-search/thread/474893537

4. **Earlier, related shutdown (different product):** the Custom Search **Site
   Restricted** JSON API (`siterestrict` endpoint) already stopped serving traffic on
   **January 8, 2025**; customers were pointed to Vertex AI Search.
   https://developers.google.com/custom-search/v1/site_restricted_api

5. **Legacy pricing (for existing customers, until 2027-01-01):** 100 free queries/day,
   then $5 per 1,000 queries, hard cap 10,000 queries/day.
   https://developers.google.com/custom-search/v1/overview

## Replacement options

| Option | What it is | Fit for web search |
|---|---|---|
| **Vertex AI Search (Agent Search)** | Google Cloud enterprise search | Google's recommended alternative, but up to ~50 domains (site-restricted); enterprise pricing, GCP setup |
| **"Full web search solution" (new Google offering)** | Announced in the 2026-01-20 blog post; interest via contact form | Not generally available yet; "contact us" gating, later in 2026 |
| **Gemini grounding with Google Search** | Web-grounded Gemini responses (search results attached as sources) | Works via Gemini API; not a raw SERP API. Pricing (as of late 2026): 5,000 free search requests/month (Gemini 3+ models), then $14 per 1,000 requests, daily cap ~1,500 req/day. Grounding not available on free tier for Gemini 3 models |
| **Third-party SERP APIs** (Serper.dev, Brave Search API, Tavily, Exa, DuckDuckGo) | Independent web-search APIs | The practical path for general web search; most have free tiers |

## Recommendation for chibi-desktop

**Do not default to GOOGLE_SEARCH_API_KEY/CX.** The Custom Search JSON API cannot be
signed up for anymore, and existing engines lose full-web search on 2027-01-01. Keeping
it as a documented-but-legacy option is misleading for new users.

Suggested course:
1. Keep the settings key naming (backward compatibility) but mark Google CSE as
   **legacy** in the settings inventory/docs ("no longer available for new customers;
   shuts down 2027-01-01").
2. Add a first-class provider that is actually obtainable today. Best candidates for
   an open-source desktop AI app: **Brave Search API** (free tier ~2,000 queries/month,
   no CX setup, clean JSON) or **Serper.dev** (2,500 free queries on signup, $30/50k
   after, plain Google SERP). DuckDuckGo scraping is free but fragile.
3. Long-term, "Gemini grounding with Google Search" is worth supporting as a tool-level
   integration (it gives Google web results inside a model call), but it is not a
   replacement for a standalone search tool step.

## Sources (checked 2026-11-15)

- https://developers.google.com/custom-search/v1/overview (updated 2026-02-18)
- https://programmablesearchengine.googleblog.com/2026/01/updates-to-our-web-search-products.html (2026-01-20)
- https://support.google.com/programmable-search/answer/12397162 (transition options)
- https://support.google.com/programmable-search/thread/474893537 (support thread: no new access since 2026-01-20)
- https://developers.google.com/custom-search/v1/site_restricted_api (siterestrict shutdown 2025-01-08)
- https://ai.google.dev/gemini-api/docs/pricing (grounding pricing)
- Community analyses: https://dev.to/khmuhtadin/googles-custom-search-json-api-shuts-down-on-1-january-2027-heres-how-id-migrate-488p ; https://news.ycombinator.com/item?id=46902076
