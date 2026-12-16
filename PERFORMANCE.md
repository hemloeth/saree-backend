# Storefront performance review

14 December 2026 · Handloomer, House of Qalakari and shared API

## Scope

The stores were offline. Chrome signup, shopping, checkout, review and crawler traces informed the workloads. Measurements used local Next production builds, isolated MongoDB, 2,003 generated products, six gallery photos per item, tied timestamps and one approved rating per store per product. All benchmark media were synthetic. No hosted database, payment, mail or shipping service was used.

## Findings

The largest gains were in repeat crawler requests, gallery loading and bounded cache retention. The 100× speed and 99.9% resource targets were not met across the project. Slow tail requests and API memory remain areas for further profiling with hosted traffic.

Both local production builds passed. The focused suite passed 72 checks. The isolated runs passed 120 SEO assertions, 58 integrated checkout checks and 53 additional HTTP checks plus Chrome journeys. Tests included same-email accounts, order visibility with both cookies, COD and prepaid checkout, tracking, local email, refunds, reviews, contact routing and cancellation. Freshly modified synthetic prices and stock appeared in both stores. The same item kept different approved ratings per store.

## Latency

Times are milliseconds including response consumption and checks. The columns show median / p95. Each ordinary workload had one warm-up. The first optimization pass ran without a sitemap cache. Two independent final processes measured the cold sitemap once each before 21 cache hits per store. The baseline and first pass used seven uncached measurements per store. Single cold values appear separately below.

| Workload | Before | First pass | Final | Repeat |
|---|---:|---:|---:|---:|
| Newest 20 (31) | 33.21 / 47.03 | 10.16 / 15.26 | 20.78 / 29.58 | 20.89 / 28.88 |
| Featured 12 (19) | 30.18 / 114.16 | 8.35 / 12.28 | 15.08 / 19.97 | 21.83 / 293.95 |
| Hyphenated SKU API (31) | 40.67 / 53.14 | 6.9 / 10.62 | 9.38 / 12.66 | 15.75 / 41.1 |
| Newest 100 (15) | 34.9 / 45.01 | 15.12 / 17.39 | 20.96 / 27.66 | 34.29 / 202.58 |
| Handloomer detail (11) | 73.95 / 100.31 | 29.98 / 32.44 | 38.32 / 50.51 | 65.59 / 81.49 |
| Linen detail (11) | 29.69 / 34.96 | 27.39 / 36.13 | 33.27 / 59.61 | 57.01 / 67.6 |
| Handloomer sitemap | 814.69 / 1228.63 | 62.19 / 74.91 | 10.31 / 16.73 | 17.05 / 25.35 |
| Linen sitemap | 765.63 / 1178.07 | 43.2 / 59.98 | 15.96 / 22.85 | 28.47 / 74.08 |

Linen detail was slower in both sequential final runs. The repeated run also had p95 spikes for the featured and 100-card lists. To check the detail result, 61 pairs of requests alternated the previous lab build and the current Linen build on the same API with six warm-up pairs. The earlier build recorded 26.98 / 42.02 ms and the current build 27.19 / 41.74 ms. The median of within-pair differences was 0.43 ms (current minus previous). This comparison isolates the frontend only. It does not establish whole-system performance under concurrent traffic.

## Backend cost per request

CPU is Node API process time. It excludes MongoDB, Next, Chrome and any production network. Bytes are API socket writes including HTTP headers and compression. Zero for a sitemap hit means Next did not call the API. The crawler still receives XML. Small CPU differences are noisy on Windows.

| Workload | API calls before → final | Mongoose operations before → final | CPU ms before → final / repeat | Bytes before → final / repeat |
|---|---:|---:|---:|---:|
| Newest 20 (31) | 1 → 1 | 3 → 3 | 24.68 → 18.13 / 18.68 | 5910 → 5332 / 5332 |
| Featured 12 (19) | 1 → 1 | 3 → 3 | 9.89 → 9.89 / 17.26 | 4227 → 3838 / 3838 |
| Hyphenated SKU API (31) | 1 → 1 | 5 → 2 | 16.13 → 5.03 / 12.1 | 1881 → 1881 / 1880 |
| Newest 100 (15) | 1 → 1 | 3 → 3 | 21.93 → 12.53 / 17.67 | 22620 → 20341 / 20341 |
| Handloomer detail (11) | 3 → 1 | 4 → 2 | 8.64 → 7.09 / 5.64 | 4357 → 1880 / 1880 |
| Linen detail (11) | 1 → 1 | 2 → 2 | 5.64 → 4.36 / 11.36 | 1875 → 1875 / 1874 |
| Handloomer sitemap | 24 → 0 | 66 → 0 | 424.14 → 0 / 0 | 459127 → 0 / 0 |
| Linen sitemap | 24 → 0 | 66 → 0 | 388.43 → 0 / 1.48 | 459064 → 0 / 0 |

## Cold requests and trade-offs

- Handloomer first sitemap took 193.75 / 303.6 ms. API bytes fell from 459127 to 18778 (95.9% less). Each build used 6 calls and 6 Mongoose operations. The one-time marketing defaults write on an empty database runs before these timed requests.
- Linen first sitemap took 243.38 / 254.85 ms. API bytes fell from 459064 to 13005 (97.2% less). Each build used 6 calls and 6 Mongoose operations. The one-time marketing defaults write on an empty database runs before these timed requests.
- A single public URL list per Next process is reusable for 60 seconds. Failed loads are retried. Lists over 10,000 URLs bypass retention. No new response cache was added for prices, stock, ratings, customers, checkout or orders.
- The newest query examined 2003 → 20 product documents for 20 results. The exact total is a separate count over index keys. Two new sort indexes changed product index storage from 1527808 to 1667072 / 1667072 bytes. Logical product data remained 6621701 bytes. Existing indexes were preserved.
- Peak API process RSS measured 111.2 MiB before and 170.8 / 140 MiB after. This includes startup and is sensitive to machine load. No whole-system memory savings are established.

## Browser and storage

- With 32 Linen cards at 1280 × 860, mounted images fell from 224 to 32, synthetic media requests from 140 to 20, and product route prefetch entries from 11 to 0. Hover still cycled images. These are request counts. Actual image bytes depend on the catalogue and device.
- The Handloomer guest cart round trip took 1605 → 431 JSON characters for one item. Login merge retains the product identifier and quantity. The original synthetic external image host returned optimizer errors in the first UI tests. The final run intercepted those synthetic URLs locally. CDN performance is untested.
- In a separate 500-key stress test, the Linen in-memory catalogue held 500 → 12 pages. Node heap after forced GC measured 26,226,768 → 644,032 incremental bytes. The cap applies to settled entries, with request sharing during fetch. This is a cache microbenchmark.

## Reproduction and release

- In each project run the focused checks with Node. Use `node --test tests/catalog-performance.test.js` in the backend, `node --test tests/sitemap-performance.test.mjs` in Handloomer and `node --test tests/catalog-cache.test.mjs` in Linen. The backend tests mock product and review reads.
- The private lab is at `C:/Users/Rustam/Handloomer-6.1-20261213-1506/lab`. Run the following there, sequentially, with local build settings only. Use fresh lowercase measurement labels to keep prior results. The database fixtures and localhost guards are specific to this machine.

```powershell
node phase618-run.cjs build
node perf-run.cjs seo sample
node perf-ui-run.cjs seo sample
node perf-pair-run.cjs seo paired
node phase618-run.cjs seo
node phase618-run.cjs entry
node phase618-run.cjs journey
node phase618-run.cjs reviews
```

- From the Desktop directory run `node --expose-gc ../Handloomer-6.1-20261213-1506/lab/perf-cache.cjs` for the cache workload. Raw before, first pass and final metrics are in the lab. Pre-change copies of the ten modified source files are under `perf-original`.
- The lab builds point at loopback. Rebuild with the intended production origins before release. Deploy the backward-compatible backend before the frontends and confirm the two compound indexes exist. Mongoose may build them automatically when enabled. Roll back the frontends first if needed. Neither live migrations nor deployment were performed.
