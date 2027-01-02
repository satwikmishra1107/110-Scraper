# Career Watcher

An automated job monitor. Every hour it checks the career sites of **96 companies** for software roles in India, removes duplicates, scores each job against a resume with Gemini, and sends the best matches to Telegram.

Jobs are reviewed and tracked in a separate React app, [110-Dashboard](https://github.com/satwikmishra1107/110-Dashboard).

![The dashboard: new jobs with their company, location, source and application status](https://github.com/user-attachments/assets/ad857189-c26e-461e-ac03-75fec42cbba2)

**Contents:** [How it works](#how-it-works) · [Coverage](#coverage) · [Statistics](#statistics) · [Code walkthrough](#code-walkthrough) · [Data model](#data-model) · [Project structure](#project-structure) · [Running it](#running-it) · [Limitations](#limitations)

## How it works

![Architecture: a Cloudflare Worker starts an hourly GitHub Actions run that scrapes career sites, deduplicates jobs into Supabase, scores them with Gemini and sends Telegram alerts](docs/images/architecture.svg)

1. **Trigger.** A Cloudflare Worker starts the GitHub Actions workflow every hour. GitHub's own schedule fired irregularly.
2. **Scrape.** Five platform scrapers and 21 custom scrapers collect openings. One company failing doesn't stop the others.
3. **Filter and deduplicate.** Jobs are filtered by location, title and, where the site shows a date, posting age. A job is unique by company and job ID, and a later posting date marks it as a repost.
4. **Describe and score.** The full description is fetched, then Gemini returns a 0–100 score, the skills matched and missing, and a one-line reason.
5. **Alert.** Jobs scoring 80 or more go to Telegram. Jobs that can't be scored are alerted on their title instead.
6. **Report.** Each run records success or failure per company for the dashboard's scraper health page.

| Part | Technology |
|---|---|
| Scrapers | Node.js (ES modules), Puppeteer |
| Scheduling | Cloudflare Workers, GitHub Actions |
| Database | Supabase (PostgreSQL) |
| Scoring and filter selection | Google Gemini API |
| Alerts | Telegram Bot API |
| Dashboard | React 19, Vite, Tailwind CSS |

## Coverage

| Source | Companies | Examples |
|---|---:|---|
| Workday | 32 | Walmart, Salesforce, Adobe, NVIDIA, Visa |
| Greenhouse | 27 | Airbnb, Stripe, Cloudflare, Databricks, MongoDB |
| Lever | 6 | Paytm, CRED, Meesho |
| SmartRecruiters | 6 | ServiceNow, Swiggy, LinkedIn |
| Ashby | 3 | Snowflake, Sarvam AI, Harvey |
| Custom scrapers | 22 | Google, Amazon, Microsoft, Meta, Apple, Uber |
| **Total** | **96** | |

Custom scrapers use whichever method suits the site:

| Method | Used for |
|---|---|
| Call the site's JSON API | JPMorgan, EXL, Rippling |
| Open the page and capture its API responses | Flipkart |
| Send API requests from inside the browser page | Airtel, Delhivery |
| Read the rendered page | Meta |

## Statistics

Measured on 29 December 2026.

| Metric | Value |
|---|---:|
| Job postings in the database | 2,716 |
| Companies with at least one posting | 84 |
| Company checks in one week | 16,393 |
| Successful checks | 94.7% |
| Jobs scored against a resume | 824 |
| Jobs scoring 80 or more | 69 (8.4%) |
| Eligible jobs scored, last 7 days | 129 of 130 |

### Postings by source

![Bar chart of postings saved: custom scrapers 1,448, Workday 862, SmartRecruiters 249, Greenhouse 136, Ashby 15, Lever 6](docs/images/jobs-by-source.svg)

### Reliability

![Bar chart of successful checks: Greenhouse, SmartRecruiters, Lever and Ashby 100%, Workday 98.3%, custom scrapers 80.2%](docs/images/success-by-source.svg)

| Source | Checks | Successful | Rate |
|---|---:|---:|---:|
| Workday | 5,408 | 5,316 | 98.3% |
| Greenhouse | 4,563 | 4,563 | 100% |
| Custom scrapers | 3,887 | 3,118 | 80.2% |
| Lever | 1,014 | 1,014 | 100% |
| SmartRecruiters | 1,014 | 1,014 | 100% |
| Ashby | 507 | 507 | 100% |

Custom scrapers break most often because each depends on one site's private API or layout. This week includes AMD, which has since been removed, and failures at Flipkart and Rippling that have since been fixed.

### Match scores

![Column chart of 824 resume-match scores: most fall between 30 and 49, and 69 reach the alert threshold of 80](docs/images/score-distribution.svg)

Most jobs score below 50, often because they ask for clearly more experience than the resume shows. The scores' accuracy hasn't been formally evaluated.

## Code walkthrough

The samples are shortened; each links to the full file.

### Letting an LLM choose search filters, then checking its answer

Every Workday company names its location and job-family filters differently. Gemini picks the relevant ones, and any ID that isn't in the company's real list is dropped. The result is cached, and resolved again if Workday later rejects it. ([workday/workday.mjs](workday/workday.mjs))

```js
const aiSelectedFacets = parseGeminiJson(responseData);
const validFacetIds = new Set(flattenedFacets.map((facet) => facet.id));
const validatedFacets = {};

for (const [paramName, ids] of Object.entries(aiSelectedFacets)) {
  const validIdsForParam = (Array.isArray(ids) ? ids : []).filter((id) => validFacetIds.has(id));
  if (validIdsForParam.length > 0) validatedFacets[paramName] = validIdsForParam;
}
```

### Telling new jobs from reposts

An unseen job is inserted. A known job counts as reposted only if its posting date moved forward by a minimum gap, because some sites only give approximate dates. ([store.mjs](store.mjs))

```js
if (!storedPostedDates.has(jobKey)) {
  rowsToInsert.push(row);
  continue;
}
const storedPostedDate = storedPostedDates.get(jobKey);
const minimumGapDays = MIN_REPOST_GAP_DAYS[row.source] ?? DEFAULT_MIN_REPOST_GAP_DAYS;
if (row.posted_date && storedPostedDate && daysBetween(storedPostedDate, row.posted_date) >= minimumGapDays) {
  rowsToMarkUpdated.push({ ...row, is_update: true, reposted_at: new Date().toISOString() });
}
```

### Getting structured scores from Gemini

A response schema fixes the output's shape. Skills and the reason come before the score, so the score is based on them. ([score/score-jobs.mjs](score/score-jobs.mjs))

```js
const SCORE_SCHEMA = {
  type: "OBJECT",
  properties: {
    skills_matched: { type: "ARRAY", items: { type: "STRING" } },
    skills_missing: { type: "ARRAY", items: { type: "STRING" } },
    reason: { type: "STRING" },
    score: { type: "INTEGER" },
  },
  required: ["skills_matched", "skills_missing", "reason", "score"],
  propertyOrdering: ["skills_matched", "skills_missing", "reason", "score"],
};
```

An illustrative result:

```json
{
  "skills_matched": ["React", "Node.js", "REST APIs"],
  "skills_missing": ["Kubernetes"],
  "reason": "Meets the experience bar and most required skills; no Kubernetes shown.",
  "score": 84
}
```

### Relaying rate-limited requests

In November 2026, Workday sites began answering GitHub's servers with HTTP 429. Workday requests now go through a small Cloudflare Worker that needs a key and only forwards to Workday's job API. In the first run through it, 31 of 31 companies succeeded, up from 13 in an earlier direct run, and the step took under 2 minutes instead of about 20. ([ats-common.mjs](ats-common.mjs))

```js
export function routeThroughWorkdayRelay(url, options = {}) {
  const relayUrl = process.env.WORKDAY_RELAY_URL;
  if (!relayUrl || !new URL(url).hostname.endsWith(".myworkdayjobs.com")) return [url, options];
  return [
    relayUrl,
    {
      ...options,
      headers: { ...options.headers, "X-Relay-Key": process.env.WORKDAY_RELAY_KEY, "X-Target-Url": url },
    },
  ];
}
```

### Failing loudly

If a site changes its response format, the scraper reports an error instead of quietly returning 0 jobs. ([custom/rippling.mjs](custom/rippling.mjs))

```js
if (!Array.isArray(data.hits)) {
  throw new Error(`Unexpected API response on page ${pageNumber + 1}: no hits array`);
}
```

## Data model

| Table | Holds |
|---|---|
| `jobs` | Every posting: company, title, location, link, dates and description |
| `job_scores` | Score, reason and skills, per job and person |
| `job_tracking` | Application status and archived jobs |
| `resumes` | Resume text, by version |
| `resume_settings` | Each person's Gemini key and its status |
| `runs` | One report per scraper per run |
| `workday_facets` | Cached Workday search filters |
| `hidden_titles` | Titles to leave out of the board and alerts |

## Project structure

```text
├── .github/workflows/hourly-run.yaml   Hourly pipeline
├── workday/ greenhouse/ lever/         Platform scrapers, each with
├── ashby/ smartrecruiters/             its company list in a JSON file
├── custom/
│   ├── run-all.mjs                     Runs every custom scraper
│   └── *.mjs                           One scraper per site
├── score/
│   ├── descriptions.mjs                Fetches job descriptions
│   └── score-jobs.mjs                  Scoring, alerts and tally
├── ats-common.mjs                      Shared fetching, retries and filters
├── gemini.mjs                          Gemini calls, retries and quota handling
├── store.mjs                           Database access
└── telegram.mjs                        Alert rules and messages
```

`backup/` holds older copies of the custom scrapers. The Cloudflare Workers aren't in this repository.

## Running it

You need Node.js 22, and a Supabase project with the tables above. There's no schema file in the repository yet.

```bash
npm install
```

Create a `.env` file:

| Variable | Needed for |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | Everything |
| `GEMINI_API_KEY` | Choosing Workday filters |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Alerts (skipped if missing) |
| `WORKDAY_RELAY_URL`, `WORKDAY_RELAY_KEY` | Optional Workday relay |

Scoring uses each person's own Gemini key, saved from the dashboard.

| Command | What it does |
|---|---|
| `node custom/flipkart.mjs` | Tests one custom scraper; doesn't save jobs or send alerts |
| `node greenhouse/greenhouse.mjs` | Runs one platform, saves jobs and sends alerts |
| `node custom/run-all.mjs` | Runs every custom scraper, saves jobs and sends alerts |
| `node score/score-jobs.mjs` | Fetches descriptions, scores jobs and sends alerts |
| `node score/score-jobs.mjs --tally` | Only shows how many jobs were scored or missed |

To add a company on a supported platform, add it to that platform's JSON file:

```json
{ "company": "Stripe", "slug": "stripe" }
```

Workday entries use `name` and `url` instead.

## Limitations

- Custom scrapers need fixing when a site changes.
- Some sites limit automated requests, so a company can be missed for a run or longer.
- Location and title filters use word lists, so an unusual title or place name can be missed.
- Match scores are a guide for sorting jobs, not a measure of fit.
