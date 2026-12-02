# Organization Scale Hardening — Implementation Notes

> Status: **Implemented**
> Principle: additive only; no API contract changes.

Penguatan skalabilitas untuk domain organisasi: index komposit, rate limit
endpoint AI mahal, batas antrean job per organisasi, dan timeout panggilan
Ollama.

## 1. Performance indexes

File: `src/config/migrateOrgPerf.js`
Command: `npm run db:migrate:org-perf` (idempotent).

| Index | Tabel | Kolom |
|---|---|---|
| `idx_customers_org_created` | customers | `(organization_id, created_at DESC)` |
| `idx_leads_org_created` | leads | `(organization_id, created_at DESC)` |
| `idx_travel_packages_org_created` | travel_packages | `(organization_id, created_at DESC)` |
| `idx_departures_org_departure` | departures | `(organization_id, departure_at)` |
| `idx_package_bookings_org_created` | package_bookings | `(organization_id, created_at DESC)` |

Alasan: list endpoint memfilter `organization_id` lalu `ORDER BY created_at
DESC` / `departure_at ASC`. Index komposit menghindari sort besar saat data
per organisasi tumbuh.

Rollback:
```sql
DROP INDEX IF EXISTS idx_customers_org_created;
DROP INDEX IF EXISTS idx_leads_org_created;
DROP INDEX IF EXISTS idx_travel_packages_org_created;
DROP INDEX IF EXISTS idx_departures_org_departure;
DROP INDEX IF EXISTS idx_package_bookings_org_created;
```

## 2. Rate limit endpoint AI organisasi

`orgAiLimiter` di `src/middleware/rateLimiter.js`:

- Default **120 request/menit per IP** (`ORG_AI_RATE_LIMIT_MAX`).
- Dipasang setelah role check pada endpoint mahal:
  `POST /ai/jobs`, `POST /ai/knowledge`, `PATCH /ai/knowledge/:id`,
  `POST /ai/knowledge/search`.
- Endpoint baca (`GET /ai/jobs`, `GET /ai/status`, dll) tetap hanya kena
  `generalLimiter` (100/menit per IP).

Tujuan: endpoint yang memicu embedding/generate Ollama tidak bisa dipanggil
tanpa batas lewat route organisasi.

## 3. Batas antrean job AI

`AI_MAX_QUEUED_PER_ORG` (default **100**).

- Sebelum insert, `POST /ai/jobs` menghitung job `queued`+`running` organisasi.
- Jika sudah ≥ batas → `429`:
  `"Terlalu banyak job AI pending (maks N)..."`.
- Batas bersifat best-effort (cek-lalu-insert), cukup untuk mencegah antrean
  tak terbatas; bukan kuota billing.

## 4. Timeout Ollama

`src/services/aiCopilotService.js` memakai `AbortController`:

| Env | Default | Untuk |
|---|---|---|
| `AI_REQUEST_TIMEOUT_MS` | 120000 | `/api/chat` (generate) |
| `AI_EMBED_TIMEOUT_MS` | 30000 | `/api/embeddings` |

Timeout menghasilkan error jelas (`Ollama timeout setelah Xms`); job akan
retry sesuai `AI_JOB_MAX_ATTEMPTS`, lalu `failed` + notifikasi.

## 5. Tests

- `tests/org-ai.test.js` — **13 tests, all pass**; tambahan test queue cap
  (insert 100 job `running`, lalu create job → 429).
- Combined organization suite: **87/87 pass**.
- Full `npm test`: **132 pass / 11 fail**, all failures remain in
  `tests/money.test.js` due to missing Midtrans credentials (environmental).

## 6. Known limitations / next

- Rate limit masih per-IP, bukan per-user/organisasi; bisa dipertimbangkan
  limiter berbasis `organization_id` setelah ada shared store (Redis).
- Queue cap best-effort (tidak atomik); lonjakan konkuren bisa sedikit
  melewati batas.
- Index perlu dipantau dengan `pg_stat_user_indexes`; hapus yang tidak terpakai
  bila pola query berubah.
- Belum ada APM/distributed tracing; metrik AI masih per-organisasi via
  `GET /ai/status`.
