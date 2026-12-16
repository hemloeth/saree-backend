# Backend memory audit

14 December 2026 · Handloomer and House of Qalakari

## Why the earlier peak differed

The earlier 111.2, 170.8 and 140 MiB results were process-lifetime maximum resident memory. The last two runs already reached 164 MiB and 140 MiB respectively early in the workload, before the sitemap test. Windows can trim current resident memory. A high-water mark never falls. The earlier runs lacked a separate startup sample and cannot identify an exact cause.

In a separate reconstruction using the saved pre-catalogue controller, schema and router, startup heap was 45.8 MiB versus 45.8 MiB on the version immediately before this audit. After 144 shop requests it was 47.4 versus 47.3 MiB. This does not reproduce a persistent browsing leak. The two MongoDB indexes use database resources outside the Node process. The public sitemap URL cache runs in Next.

## Fresh-process results

Medians across three fresh backend processes per version. All memory values are MiB. RSS includes resident native allocations, runtime code and heap. The heap readings are live JavaScript after two forced collections. Peak RSS is cumulative through the named stage.

| Measure | Before | After | Change |
|---|---:|---:|---:|
| Startup heap | 45.9 | 34.6 | -24.7% |
| Startup RSS | 149.4 | 123.7 | -17.2% |
| Peak RSS through browsing and both sitemap reads | 162.9 | 135.8 | -16.6% |
| Heap after three browsing rounds | 47.4 | 36.1 | -23.8% |
| Heap after both invoice PDFs | 47.8 | 42.9 | -10.2% |
| Extra heap across 5,000 distinct tracking lookups | 5.6 | 0.7 | -87.2% |
| Peak RSS through eight image conversions | 323.3 | 237.8 | -26.4% |
| Heap after cooling down | 53.4 | 48.6 | -8.9% |
| RSS after cooling down | 176.8 | 166.8 | -5.7% |

### Observed runs in execution order

| Run | Shop peak MiB | Upload peak MiB | Three shop rounds ms | First two PDFs ms | First gallery ms |
|---|---:|---:|---:|---:|---:|
| Optimized | 135.8 | 237.8 | 752 | 652 | 1699 |
| Backup | 164.2 | 321.8 | 857 | 87 | 1158 |
| Backup | 162.9 | 323.3 | 1201 | 146 | 1526 |
| Optimized | 136.2 | 238.3 | 825 | 443 | 2247 |
| Optimized | 134.1 | 222.1 | 1159 | 611 | 2409 |
| Backup | 162.9 | 325.8 | 1678 | 262 | 1680 |

## Decisions and remaining costs

- PDFKit, Sharp and the S3 client load on first use. Modules stay loaded once used. Median time for the first two invoices changed from 146 to 611 ms. Both store PDFs were checked. The installed BSON library also allocates a 17 MiB serialization buffer. It was left intact.
- Image decoding and WebP conversion share two slots per process. Upload order is preserved. Sharp operation caching is off. In a separate trial, one slot peaked at 173.1 MiB and took 6349 ms. Two slots peaked at 184.6 MiB and took 3676 ms. Median first gallery time in the final comparison changed from 1526 to 2247 ms. This is a deliberate memory versus latency trade-off.
- Tracking previously discarded expired keys only on a matching lookup. It now expires them during idle periods and caps entries at 500. Cache pressure can cause additional courier reads. Contact rate limits forget expired store/IP keys after ten minutes without evicting active limits. Public tracking output and account scoping are unchanged.
- Only the Razorpay webhook retains the exact raw JSON for signature validation. Other routes still accept the existing body sizes. The raw buffer was a retention risk for POSTs and did not explain the earlier GET workload.
- Multer still buffers uploaded files. The test uses one generated 2600 × 3200 PNG as input to eight WebP conversions. It exercises real pixel processing and a stubbed R2 sender. Large simultaneous multipart uploads, videos, provider networking and long-running production traffic remain unmeasured. There is no process-wide RAM cap.

## Verification and reproduction

The guarded suite passed 39 focused tests, 70 checkout HTTP checks (including signed webhook handling), 48 shipping checks, 20 mock email messages and 53 checks for reviews, contact forms and cancellations plus browser flows. Both stores were exercised. No real deliveries or messages were sent.

The benchmark used the original backend with a loopback-only lab guard, synthetic data, disabled background workers and fake external providers. The before variant loads the saved backend files using Node module hooks. Each child receives an empty timestamped test database. The fixture contains 2,003 products, 4,006 reviews, six gallery entries per product and distinct store ratings. Each process receives three rounds of 48 HTTP requests at concurrency six, sitemap queries for both stores, two invoices, tracking lookups and image conversion. Idle was sampled after a short cooldown. MongoDB, Chrome and Next are excluded. No live products or database were used.

Run the following commands sequentially from the private lab at `C:/Users/Rustam/Handloomer-6.1-20261213-1506/lab`. The memory harness requires its local MongoDB executable, the guarded mock runner, the original Desktop projects and the saved source files. Use a fresh run label to preserve earlier measurements.

```powershell
node ram-run.cjs seo repeat1 actual baseline baseline actual actual baseline
node phase618-providers.cjs payment
node phase618-providers.cjs shipping
node phase618-run.cjs mail
node phase618-run.cjs reviews
```

The raw samples are in `ram-initial.json`, `ram-trial.json` and `ram-final.json`. Original files are preserved under `ram-before`. The focused checks include `tests/backend-memory.test.js`. Deployment and database migration were outside this run.
