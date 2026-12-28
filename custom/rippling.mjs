// custom/rippling.mjs | run: node custom/rippling.mjs
import { pathToFileURL } from "node:url";
import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { htmlToText } from "../score/descriptions.mjs";
import { loadJobIdsWithDescription } from "../store.mjs";

puppeteer.use(StealthPlugin());

// ---------- Settings ----------
const ENTRIES_PER_PAGE = 100;
// Safety cap only: pagination normally ends at the index's own page count
const MAX_PAGES_TO_FETCH = 50;
const REQUEST_TIMEOUT_MS = 15000;
// Descriptions need one page visit per job, so only jobs without one yet are opened, at most this many a run
const MAX_DESCRIPTIONS_PER_RUN = 40;
const MAX_DESCRIPTION_FAILURES_IN_A_ROW = 3;
const MAX_DESCRIPTION_CHARS = 20_000; // same cap as score/descriptions.mjs

// The Algolia search index behind www.rippling.com/careers/open-roles (the old ats.rippling.com board redirects there,
// and its API is behind Cloudflare). The key is the public search-only one the page sends from every visitor's browser
const SEARCH_URL = "https://6fnax3tbef-dsn.algolia.net/1/indexes/careers_en-US_production/query";
const SEARCH_HEADERS = {
  "X-Algolia-Application-Id": "6FNAX3TBEF",
  "X-Algolia-API-Key": "416caa4690f002ff6fe4a2097623640b",
};
const JOB_PAGE_URL = "https://ats.rippling.com/rippling/jobs";

const SD_KEYWORDS = [
  "software",
  "engineer",
  "engineering",
  "technical",
  "developer",
  "backend",
  "frontend",
  "back-end",
  "front-end",
  "full stack",
  "full-stack",
  "system",
  "architect",
  "ui",
  "ux",
  "sde",
  "sdet",
  "react",
  "node",
  "java",
  "c\\+\\+", // + must be escaped: an unescaped "c++" crashes the regex below
  "typescript",
  "mongo",
];

// Matches whole words, optionally ending with 's' or 'ing'
const SD_REGEX = new RegExp(`\\b(?:${SD_KEYWORDS.join("|")})(?:s|ing)?\\b`, "i");

// ---------- Helpers ----------
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(message) {
  const timeText = new Date().toLocaleTimeString();
  console.log(`[${timeText}] ${message}`);
}

function isSoftwareJob(title, department) {
  return SD_REGEX.test(title || "") || SD_REGEX.test(department || "");
}

// Each location carries an ISO country code, so no city list is needed
function getIndiaLocations(job) {
  return (job.locations || []).filter(location => location.countryCode === "IN");
}

// ---------- Descriptions ----------
// The job page carries the full posting as JSON. Cloudflare blocks plain fetch there, so it's read in the browser
async function readJobDescription(page, jobId) {
  await page.goto(`${JOB_PAGE_URL}/${jobId}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  const pageDataText = await page.evaluate(() => document.getElementById("__NEXT_DATA__")?.textContent);
  if (!pageDataText) throw new Error(`no job data on the page ("${await page.title()}")`);

  // description.company is skipped, it's the same for every job
  const description = htmlToText(JSON.parse(pageDataText).props?.pageProps?.apiData?.jobPost?.description?.role);
  if (!description) throw new Error("the job page has no description");
  return description.slice(0, MAX_DESCRIPTION_CHARS);
}

// Opens the pages of jobs that have no saved description yet and sets job.description on them.
// Nothing here is fatal: the jobs are still saved, and missing descriptions are tried again next run
async function addDescriptions(jobs) {
  let describedJobIds = new Set();
  try {
    describedJobIds = await loadJobIdsWithDescription("Rippling");
  } catch (error) {
    // Without the list every job looks new; the per-run cap keeps that bounded
    log(`   ⚠️ ${error.message}`);
  }

  const jobsWithoutDescription = jobs.filter(job => !describedJobIds.has(job.id));
  const jobsToDescribe = jobsWithoutDescription.slice(0, MAX_DESCRIPTIONS_PER_RUN);
  log(`   Reading descriptions for ${jobsToDescribe.length} of ${jobsWithoutDescription.length} jobs without one...`);
  if (jobsToDescribe.length === 0) return;

  let browser;
  let readCount = 0;
  let failuresInARow = 0;
  try {
    browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    const page = await browser.newPage();
    for (const job of jobsToDescribe) {
      try {
        job.description = await readJobDescription(page, job.id);
        readCount++;
        failuresInARow = 0;
      } catch (error) {
        log(`   ⚠️ No description for "${job.title}": ${error.message}`);
        if (++failuresInARow >= MAX_DESCRIPTION_FAILURES_IN_A_ROW) {
          log(`   ⚠️ ${failuresInARow} failures in a row, probably blocked. Leaving the rest for next run.`);
          break;
        }
      }
      await delay(500);
    }
  } catch (error) {
    log(`   ⚠️ Descriptions stopped: ${error.message}`);
  } finally {
    await browser?.close();
  }
  log(`   Descriptions: read ${readCount} of ${jobsToDescribe.length}`);
}

// ---------- Scraper Logic ----------
async function scrapeRippling() {
  const jobsById = new Map();
  let entriesRead = 0;
  let totalEntries = null;

  for (let pageNumber = 0; pageNumber < MAX_PAGES_TO_FETCH; pageNumber++) {
    log(`   Fetching page ${pageNumber + 1}...`);

    const response = await fetch(SEARCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...SEARCH_HEADERS },
      body: JSON.stringify({ query: "", hitsPerPage: ENTRIES_PER_PAGE, page: pageNumber }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) throw new Error(`HTTP ${response.status} while fetching Rippling search page ${pageNumber + 1}`);

    const data = await response.json();
    // A missing hits array means the API shape changed; fail loudly instead of reporting 0 jobs
    if (!Array.isArray(data.hits)) {
      throw new Error(`Unexpected API response on page ${pageNumber + 1}: no hits array`);
    }
    totalEntries ??= data.nbHits ?? null;
    entriesRead += data.hits.length;
    log(`   Page ${pageNumber + 1} returned ${data.hits.length} entries`);

    // A job open in several places has one entry per location, so entries are merged by job id
    for (const entry of data.hits) {
      const job = jobsById.get(entry.jobId) ?? { entry, indiaLocations: new Set() };
      getIndiaLocations(entry).forEach(location => job.indiaLocations.add(location.name));
      jobsById.set(entry.jobId, job);
    }

    if (data.hits.length === 0 || pageNumber + 1 >= data.nbPages) break;
    await delay(500);
  }

  // Rippling always has openings: an empty index means this source moved again
  if (jobsById.size === 0) throw new Error("Rippling search returned no jobs at all");
  // Fewer entries than the index counted means pages were missed; say so
  if (totalEntries !== null && entriesRead < totalEntries) {
    log(`   ⚠️ Only ${entriesRead} of ${totalEntries} entries were read`);
  }

  const matchingJobs = [];
  const skipCounts = { notSoftware: 0, notIndia: 0 };
  for (const [jobId, { entry, indiaLocations }] of jobsById) {
    if (indiaLocations.size === 0) {
      skipCounts.notIndia++;
      continue;
    }
    const department = entry.departmentName;
    if (!isSoftwareJob(entry.name, department)) {
      skipCounts.notSoftware++;
      continue;
    }
    matchingJobs.push({
      id: String(jobId),
      company: "Rippling",
      title: entry.name.trim(),
      department: department || "N/A",
      location: [...indiaLocations].join(" | "),
      daysSincePosted: null, // the search index has no posting date
      url: entry.url
    });
  }

  await addDescriptions(matchingJobs);

  log(`   Checked ${jobsById.size} jobs in total`);
  log(`   Skipped: ${skipCounts.notSoftware} not software, ${skipCounts.notIndia} not India`);
  log(`   Kept: ${matchingJobs.length}`);

  return matchingJobs;
}

// ---------- Main ----------
export async function main() {
  const startTime = Date.now();
  log(`Starting Rippling scraper...`);
  console.log("");

  let allJobs = [];
  let scrapeFailed = false;
  let errorMessage = null;

  try {
    allJobs = await scrapeRippling();
    log(`✅ Rippling done`);
  } catch (error) {
    scrapeFailed = true;
    errorMessage = error.message;
    log(`❌ Rippling failed: ${error.message}`);
  }

  console.log("\n" + "=".repeat(60));
  console.log(`RESULTS: ${allJobs.length} jobs found`);
  console.log("=".repeat(60));

  allJobs.forEach((job, jobIndex) => {
    console.log(`${jobIndex + 1}. [${job.company}] ${job.title} (${job.department})`);
    console.log(`   Location: ${job.location}`);
    console.log(`   Link: ${job.url}\n`);
  });

  log(`Finished in ${((Date.now() - startTime) / 1000).toFixed(1)} seconds`);
  if (scrapeFailed) log(`⚠️ Scraper failed to finish correctly.`);

  // Hand the results back to whoever called main() (the common custom runner)
  return { allJobs, scrapeFailed, errorMessage };
}

// Run main() only when started directly (node custom/<file>.mjs),
// not when the common custom runner imports this file
const isRunDirectly = import.meta.url === pathToFileURL(process.argv[1]).href;
if (isRunDirectly) {
  await main();
}
