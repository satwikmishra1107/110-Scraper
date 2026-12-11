import fs from "node:fs";
import { pathToFileURL } from "node:url";
import "dotenv/config";
import { saveJobsAndGetNew, loadFacetCache, saveFacet, deleteFacet, saveRun } from "../store.mjs";
import { sendTelegramAlerts } from "../telegram.mjs";
import { callGemini, parseGeminiJson } from "../gemini.mjs";
import { isSoftwareDomain, routeThroughWorkdayRelay } from "../ats-common.mjs";

const JOB_SEARCH_CRITERIA =
  "India location (pick the India country option; if there is none, pick every Indian city option) and software engineering / IT / technology job families";
const GEMINI_MODEL_VERSION = "gemini-3.5-flash-lite";

const MAX_POSTING_AGE_DAYS = 1;
const RESULTS_PER_PAGE = 20; 
const MAX_PAGES = 50; 
const STALE_PAGES_BEFORE_STOP = 2; 
const REQUEST_TIMEOUT_MS = 30_000;
const SECOND_PASS_PAUSE_MS = 90_000;
const SECOND_PASS_MAX_FAILURES_IN_A_ROW = 2;

const COMPANIES = JSON.parse(fs.readFileSync("./workday/workday.json", "utf8"));

// The AI-picked facets have no location filter for some companies (e.g. Mastercard, Expedia),
// so every job is checked here too. Whole words, so "Indiana" doesn't count.
// Some sites list only a town or state ("Nashik", "Gangaikondan", "telengana" with a typo), so those are here too.
// "Oberoi Garden City" is BlackRock's Mumbai office, which Workday lists without the city.
const INDIA_LOCATION_PATTERN =
  /\b(india|bengaluru|bangalore|hyderabad|mumbai|pune|gurgaon|gurugram|noida|delhi|chennai|kolkata|ahmedabad|nashik|hosur|bidadi|gangaikondan|bhiwadi|karnataka|telangana|telengana|maharashtra|tamil nadu|haryana|rajasthan|oberoi garden city)\b/i;
// "3 Locations" hides the cities, so it can't be checked; keep it rather than miss an India job
const MULTIPLE_LOCATIONS_PATTERN = /^\d+ Locations$/i;

function isIndiaOrUnclear(locationsText) {
  if (!locationsText) return true;
  return INDIA_LOCATION_PATTERN.test(locationsText) || MULTIPLE_LOCATIONS_PATTERN.test(locationsText.trim());
}

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const facetCache = await loadFacetCache();


// Since 2026-11-16 Cloudflare (in front of Workday) answers many GitHub Actions requests with 429,
// while the same requests from a home connection pass. So requests look like the careers page's own
// (browser User-Agent, Origin/Referer, Cloudflare's cookies kept per host), and a 429 logs what Cloudflare said.
// Cloudflare Workers do get through, so with WORKDAY_RELAY_URL set every request goes via cron-worker/workday-relay.
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const cookiesByHost = new Map();

function rememberCookies(host, response) {
  const cookies = new Map((cookiesByHost.get(host) ?? "").split("; ").filter(Boolean).map((c) => c.split(/=(.*)/s, 2)));
  for (const setCookie of response.headers.getSetCookie()) {
    const [name, value] = setCookie.split(";")[0].split(/=(.*)/s, 2);
    cookies.set(name, value);
  }
  cookiesByHost.set(host, [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
}

async function fetchFromWorkdayApi(apiUrl, requestPayload) {
  const { host, origin, pathname } = new URL(apiUrl);
  const site = pathname.split("/")[4] ?? "";
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    let response;
    try {
      response = await fetch(...routeThroughWorkdayRelay(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "Accept-Language": "en-US",
          "User-Agent": BROWSER_USER_AGENT,
          Origin: origin,
          Referer: `${origin}/${site}`,
          ...(cookiesByHost.has(host) && { Cookie: cookiesByHost.get(host) }),
        },
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }));
    } catch (error) {
      lastError = error;
      console.log(`  └─ Workday request failed (${error.message}) — retrying (attempt ${attempt + 1}/5)`);
      await delay(3000 * (attempt + 1));
      continue;
    }

    rememberCookies(host, response);

    if (response.status === 429 || response.status >= 500) {
      const retryAfterSeconds = Number(response.headers.get("retry-after")) || 0;
      const details = [
        response.headers.get("cf-mitigated") && `cf-mitigated=${response.headers.get("cf-mitigated")}`,
        retryAfterSeconds && `retry-after=${retryAfterSeconds}s`,
      ].filter(Boolean).join(", ");
      lastError = new Error(`HTTP ${response.status}${details ? ` (${details})` : ""}`);
      console.log(`  └─ Workday ${lastError.message} — retrying (attempt ${attempt + 1}/5)`);
      await delay(Math.max(3000 * (attempt + 1), Math.min(retryAfterSeconds, 60) * 1000));
      continue;
    }

    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}: ${await response.text()}`);
      error.status = response.status;
      throw error; 
    }

    // During Workday's weekly maintenance (Saturdays, about 05:00–10:00 UTC, one data center after another)
    // the API answers 200 with a web page. Not retried: it lasts hours, and the next run catches up.
    const body = await response.text();
    try {
      return JSON.parse(body);
    } catch {
      const pageTitle = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
      throw new Error(`Workday sent a web page instead of data (likely weekly maintenance)${pageTitle ? `: "${pageTitle}"` : ""}`);
    }
  }
  throw new Error(`Workday failed after 5 attempts: ${lastError?.message}`);
}

function calculateDaysSincePosting(postedDateString = "") {
  const lowerCaseDate = postedDateString.toLowerCase();
  if (lowerCaseDate.includes("today")) return 0;
  if (lowerCaseDate.includes("yesterday")) return 1;
  const daysMatch = lowerCaseDate.match(/(\d+)\+?\s*days?/);
  return daysMatch ? Number(daysMatch[1]) : Infinity;
}

// Cities ("locations") are kept only when they look Indian: big companies list hundreds of cities,
// and some (e.g. Capital One) have no country facet, only a city like "Bangalore, In"
function flattenFacetTree(nodes, parentParameterName = null, flatList = []) {
  for (const node of nodes || []) {
    const parameterName = node.facetParameter || parentParameterName;
    const isNonIndiaCity = parameterName === "locations" && !INDIA_LOCATION_PATTERN.test(node.descriptor ?? "");
    if (node.id && node.descriptor && !isNonIndiaCity) {
      flatList.push({
        parameterName,
        descriptorName: node.descriptor,
        id: node.id,  
      });
    }
    flattenFacetTree(node.values, parameterName, flatList);
  }
  return flatList;
}

async function selectFacetsUsingAI(availableFacets) {
  const flattenedFacets = flattenFacetTree(availableFacets);

  const prompt =
    `Workday facets (parameterName, descriptorName, id):\n${JSON.stringify(flattenedFacets)}\n\n` +
    `Pick the facets that match: ${JOB_SEARCH_CRITERIA}.\n` +
    `Use only ids from the list above. Return ONLY a JSON object mapping parameterName to an array of ids, ` +
    `e.g. {"locationHierarchy1":["id1"],"jobFamilyGroup":["id2","id3"]}`;

  const responseData = await callGemini({ apiKey: process.env.GEMINI_API_KEY, model: GEMINI_MODEL_VERSION, prompt });
  const aiSelectedFacets = parseGeminiJson(responseData);

  const validFacetIds = new Set(flattenedFacets.map((facet) => facet.id));
  const validatedFacets = {};

  for (const [paramName, ids] of Object.entries(aiSelectedFacets)) {
    const validIdsForParam = (Array.isArray(ids) ? ids : []).filter((id) =>
      validFacetIds.has(id),
    );
    if (validIdsForParam.length > 0)
      validatedFacets[paramName] = validIdsForParam;
  }

  if (!Object.keys(validatedFacets).length) {
    throw new Error(
      "No criteria match (e.g., Company has no India IT jobs today). AI found 0 matching facets.",
    );
  }
  return validatedFacets;
}

async function getOrResolveFacets(company) {
  if (!facetCache[company.name]) {
    const probeResponse = await fetchFromWorkdayApi(company.url, {
      limit: RESULTS_PER_PAGE,
      offset: 0,
    });
    console.log(
      `  └─ Asking AI to resolve facet mapping for ${company.name}...`,
    );
    facetCache[company.name] = await selectFacetsUsingAI(probeResponse.facets);
    await saveFacet(company.name, facetCache[company.name]);
  }
  return facetCache[company.name];
}

function buildPublicJobUrl(apiUrl, externalPath) {
  const { origin, pathname } = new URL(apiUrl);
  const site = pathname.split("/")[4] ?? "";
  return `${origin}/${site}${externalPath}`;
}

function toNormalizedJob(company, posting, scrapedAt) {
  const daysAgo = calculateDaysSincePosting(posting.postedOn);
  return {
    source: "workday",
    company: company.name,
    job_id: posting.externalPath, 
    title: posting.title,
    location: posting.locationsText ?? null,
    url: buildPublicJobUrl(company.url, posting.externalPath),
    posted_label: posting.postedOn ?? null,
    posted_date: Number.isFinite(daysAgo)
      ? new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10)
      : null,
    scraped_at: scrapedAt,
  };
}

async function scrapeCompany(company, scrapedAt, isRetry = false) {
  const appliedFacets = await getOrResolveFacets(company);
  const collectedJobs = [];
  let totalAvailableJobs = Infinity;
  let stalePages = 0;

  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const offset = page * RESULTS_PER_PAGE;
      if (offset >= totalAvailableJobs) break;

      const jobData = await fetchFromWorkdayApi(company.url, {
        appliedFacets,
        limit: RESULTS_PER_PAGE,
        offset,
        searchText: "",
      });

      if (page === 0) totalAvailableJobs = jobData.total ?? 0;
      if (!jobData.jobPostings?.length) break;

      const recentJobsOnPage = jobData.jobPostings.filter(
        (job) =>
          job.externalPath &&
          calculateDaysSincePosting(job.postedOn) <= MAX_POSTING_AGE_DAYS,
      );
      collectedJobs.push(
        ...recentJobsOnPage
          .filter((job) => isIndiaOrUnclear(job.locationsText))
          // The AI-picked job families aren't enough: companies file some non-tech roles under tech families
          // (Morgan Stanley's "Technology Management" has risk and client-onboarding jobs), so the title is checked too
          .filter((job) => isSoftwareDomain(job.title))
          .map((job) => toNormalizedJob(company, job, scrapedAt)),
      );

      stalePages = recentJobsOnPage.length ? 0 : stalePages + 1;
      if (stalePages >= STALE_PAGES_BEFORE_STOP) break;

      await delay(300);
    }
  } catch (error) {
    if (error.status === 400 && !isRetry) {
      delete facetCache[company.name];
      await deleteFacet(company.name);
      return scrapeCompany(company, scrapedAt, true);
    }
    throw error;
  }

  return collectedJobs;
}

export async function runAll() {
  console.log(
    `\nLoaded ${COMPANIES.length} companies from workday.json.\nStarting Job Scraper...\n`,
  );
  const scrapedAt = new Date().toISOString();
  const statusReport = [];
  const allRecentJobs = [];

  for (const company of COMPANIES) {
    console.log(`Processing: ${company.name}`);

    try {
      const jobs = await scrapeCompany(company, scrapedAt);
      allRecentJobs.push(...jobs);
      statusReport.push({
        company: company.name,
        ok: true,
        count: jobs.length,
        error: null,
      });
      console.log(`  └─ Success: Found ${jobs.length} recent jobs.\n`);
    } catch (error) {
      statusReport.push({
        company: company.name,
        ok: false,
        count: 0,
        error: error.message,
      });
      console.log(`  └─ Failed: ${error.message}\n`);
    }

    await delay(1000);
  }

  // Cloudflare's 429s come and go within a run, so give the companies that got one a second try after a pause.
  // Stops once 2 in a row fail again: this runner's IP is still blocked, and each failure costs ~45s of retries.
  const rateLimited = statusReport.filter((entry) => !entry.ok && entry.error.includes("HTTP 429"));
  if (rateLimited.length) {
    console.log(`\nRetrying ${rateLimited.length} rate-limited companies after a ${SECOND_PASS_PAUSE_MS / 1000}s pause...\n`);
    await delay(SECOND_PASS_PAUSE_MS);
    let failuresInARow = 0;
    for (const entry of rateLimited) {
      if (failuresInARow >= SECOND_PASS_MAX_FAILURES_IN_A_ROW) break;
      const company = COMPANIES.find((c) => c.name === entry.company);
      console.log(`Retrying: ${company.name}`);
      try {
        const jobs = await scrapeCompany(company, scrapedAt);
        allRecentJobs.push(...jobs);
        Object.assign(entry, { ok: true, count: jobs.length, error: null, retried: true });
        failuresInARow = 0;
        console.log(`  └─ Success on retry: Found ${jobs.length} recent jobs.\n`);
      } catch (error) {
        entry.error = error.message;
        failuresInARow++;
        console.log(`  └─ Failed again: ${error.message}\n`);
      }
      await delay(1000);
    }
  }

  return { source: "workday", scraped_at: scrapedAt, jobs: allRecentJobs, report: statusReport };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runAll();

  console.log("=== FINAL EXECUTION REPORT ===");
  console.table(result.report);
  console.log(`\nTotal jobs collected across all working platforms: ${result.jobs.length}\n`);

  const newJobs = await saveJobsAndGetNew(result.jobs);
  console.log(`\n=== NEW JOBS (not seen before): ${newJobs.length} ===`);

  await sendTelegramAlerts(newJobs);
  await saveRun(result.source, result.report, newJobs);

  if (result.report.every((r) => !r.ok)) process.exitCode = 1; 
}