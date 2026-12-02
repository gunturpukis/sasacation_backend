# Organization AI Copilot — Implementation Notes (Fase 5A)

> Status: **Implemented** (backend foundation)
> Depends on: Organization Foundation, CRM, Catalog, Departures, Payment, Operations
> Principle: additive only; traveler RAG (`document_embeddings`) untouched.

Scope: async AI jobs, tenant-scoped knowledge/RAG, usage tracking, and
human-in-the-loop apply of a package draft.

## 1. Principles & assumptions

- **Tenant isolation:** copilot retrieval reads only `ai_knowledge_sources`
  filtered by `organization_id`. It never touches global `document_embeddings`.
- **Human in the loop:** AI only produces drafts. `apply` is an explicit human
  action that creates a **`draft`** package; publishing still goes through the
  existing catalog endpoint. AI never changes price/capacity/booking/payment/
  refund.
- **Async:** `POST /ai/jobs` returns `202` + `job_id`; a background worker drains
  the queue. Clients poll the job endpoint.
- **Roles:** copilot is a management tool (`owner/admin/operations`); finance
  may read usage; staff/guide gets 403.
- **Offline tests:** `AI_MOCK=true` replaces Ollama calls and embeddings with
  deterministic output.
- The worker is **opt-in** via `AI_WORKER_ENABLED=true` so legacy/test servers do
  not run background jobs.

## 2. Migration

File: `src/config/migrateOrgAi.js`
Command: `npm run db:migrate:org-ai` (idempotent, transactional, uses pgvector).

### `ai_jobs`
- id, organization_id FK CASCADE, created_by, job_type
  (`package_draft|itinerary_draft|customer_reply|knowledge_answer`),
  status (`queued|running|succeeded|failed|cancelled`), input JSONB,
  result JSONB, error, attempts, progress 0–100, provider, model,
  applied_at, applied_resource_id, started_at, completed_at, timestamps.
- Indexes: `(organization_id,status,created_at)`, partial `(created_at) WHERE
  status='queued'`.

### `ai_usage`
- id, organization_id FK CASCADE, user_id, job_id FK SET NULL, provider, model,
  prompt_tokens, completion_tokens, total_tokens, cost_estimate NUMERIC,
  created_at.
- Indexes: `(organization_id, created_at)`, `(job_id)`.

### `ai_knowledge_sources`
- id, organization_id FK CASCADE, title, content, source_type
  (`policy|faq|package|note`), metadata JSONB, `embedding vector(768)`,
  created_by, timestamps.
- Indexes: `(organization_id, updated_at)` and HNSW on `embedding`
  (partial `WHERE embedding IS NOT NULL`).

### Impact & rollback
- Impact: new tables only; no backfill; global RAG untouched.
- Rollback (children first):
  ```sql
  DROP TABLE IF EXISTS ai_usage;
  DROP TABLE IF EXISTS ai_jobs;
  DROP TABLE IF EXISTS ai_knowledge_sources;
  ```

## 3. Architecture

```
POST /ai/jobs ──> ai_jobs(status=queued)
                        │
        worker (AI_WORKER_ENABLED)
        claim FOR UPDATE SKIP LOCKED
                        │
              aiCopilotService.processJob
              ├─ package/itinerary draft (LLM)
              └─ customer_reply/knowledge_answer
                   └─ retrieve ai_knowledge_sources WHERE organization_id=?
                        │
        UPDATE job succeeded + INSERT ai_usage
                        │
GET /ai/jobs/:id (poll) ──> result draft
POST /ai/jobs/:id/apply ──> draft travel_package (human action)
```

- Worker: `src/workers/aiWorker.js`, interval `AI_WORKER_INTERVAL_MS`
  (default 2000), drains up to 20 jobs per tick, retries up to
  `AI_JOB_MAX_ATTEMPTS` (default 3), then `failed` with error.
- Service: `src/services/aiCopilotService.js`.

## 4. API (under `/api/organizations/:organizationId`)

Requires JWT + `organizationAccess` (non-member → 404).

| Method | Path | Access |
|---|---|---|
| GET | `/ai/usage?from=&to=&limit=` | owner/admin/operations/finance |
| GET | `/ai/status` | owner/admin/operations/finance |
| GET | `/ai/knowledge?source_type=&limit=&offset=` | owner/admin/operations |
| POST | `/ai/knowledge` `{ title, content, source_type?, metadata? }` | owner/admin/operations |
| POST | `/ai/knowledge/search` `{ query, top_k? }` | owner/admin/operations |
| PATCH | `/ai/knowledge/:knowledgeId` | owner/admin/operations |
| DELETE | `/ai/knowledge/:knowledgeId` | owner/admin/operations |
| GET | `/ai/jobs?status=&job_type=&limit=&offset=` | owner/admin/operations |
| POST | `/ai/jobs` `{ job_type, input }` → `202` | owner/admin/operations |
| GET | `/ai/jobs/:jobId` | owner/admin/operations |
| POST | `/ai/jobs/:jobId/cancel` (queued only) | owner/admin/operations |
| POST | `/ai/jobs/:jobId/apply` (succeeded package_draft) | owner/admin/operations |

### Job inputs

```jsonc
// package_draft
{ "destination": "Lombok", "duration_days": 3, "audience": "keluarga",
  "tone": "profesional", "notes": "fokus budaya", "price_hint": 2500000 }

// itinerary_draft
{ "destination": "Yogyakarta", "duration_days": 3,
  "interests": ["budaya", "kuliner"], "pace": "seimbang" }

// customer_reply
{ "customer_message": "Bagaimana kebijakan refund?" }

// knowledge_answer
{ "question": "Apa kebijakan refund?" }
```

### Apply

Only `succeeded` jobs that are not yet applied. Apply is always an explicit
human action; nothing is published automatically.

**`package_draft`** (no body):
- Creates `travel_packages` with `status='draft'`, plus inclusions/exclusions.
- Second apply → `409`.

**`itinerary_draft`** (`{ "package_id": "<uuid>", "replace": false }`):
- Target package must belong to the org and be `status='draft'` (published →
  `409`).
- Writes `package_itinerary_days` + `package_itinerary_activities` from
  `result.days`.
- If the package already has itinerary days, request without `replace:true`
  → `409`; `replace:true` deletes existing days first, then inserts.
- Missing/invalid `package_id` → `400`; unknown package → `404`.

Both flows record `applied_at` / `applied_resource_id`; a second apply `409`.
Publishing still uses the existing `POST /packages/:packageId/publish`.

### Status / observability (5B)

`GET /ai/status` returns a tenant-scoped health snapshot:

```jsonc
{
  "mode": "mock|ollama",
  "worker_enabled": true,
  "worker_running": true,
  "worker_interval_ms": 2000,
  "ai": { "base_url": "...", "model": "...", "embed_model": "...",
          "reachable": null },   // null saat mock; true/false saat ollama
  "queue": { "queued": 0, "running": 0, "succeeded": 12, "failed": 0, "cancelled": 0 },
  "knowledge_sources": 4,
  "usage_24h": { "jobs": 12, "total_tokens": 3450, "cost_estimate": "0.000000" },
  "performance_7d": {
    "completed": 12, "succeeded": 12, "failed": 0,
    "success_rate": 100, "avg_duration_ms": 75, "p95_duration_ms": 120
  }
}
```

- `performance_7d` dihitung dari `started_at`/`completed_at` job 7 hari
  terakhir (durasi antrean tidak dihitung).

- `reachable` hanya di-ping (timeout 1.5s ke `/api/tags`) saat non-mock.
- Queue/usage/knowledge dihitung hanya untuk organisasi tersebut.

### Job notifications (5B)

Saat job `succeeded` atau `failed` (setelah retry habis), worker menyimpan
**notifikasi in-app** ke `notifications` milik `created_by`:

- `type = 'ai_job'`
- `data = { job_id, job_type, status }`
- Gagal menyimpan notifikasi **tidak** menggagalkan job (di-log saja).
- Push FCM tidak dipakai di sini (hanya riwayat in-app) agar tidak bergantung
  pada Firebase.

### Real Ollama smoke test (5B)

```bash
npm run ai:smoke
```

- Memaksa `AI_MOCK=false`, cek `/api/tags`, model tersedia, embedding 768-dim,
  lalu generate satu `package_draft` nyata.
- Timeout `AI_SMOKE_TIMEOUT_MS` (default 180000). Tidak masuk `npm test`.
- Terakhir dijalankan lokal: embed ±0.8s, draft selesai ±27s (llama3.1).

## 5. Configuration

| Env | Purpose |
|---|---|
| `AI_MOCK` | `true` → deterministic offline jobs/embeddings (tests) |
| `AI_WORKER_ENABLED` | `true` → start background worker (opt-in) |
| `AI_WORKER_INTERVAL_MS` | Worker poll interval (default 2000) |
| `AI_JOB_MAX_ATTEMPTS` | Retry limit before `failed` (default 3) |
| `AI_RAG_TOP_K` | Retrieval top-K (default 5) |
| `AI_RAG_MIN_SIMILARITY` | Minimum cosine similarity (default 0.3) |
| `AI_COST_PER_1K_TOKENS` | Cost estimate rate for usage (default 0) |
| `OLLAMA_BASE_URL` / `OLLAMA_MODEL` / `OLLAMA_EMBED_MODEL` | Real AI/embedding |
| `AI_SMOKE_TIMEOUT_MS` | Timeout smoke test (default 180000) |
| `AI_REQUEST_TIMEOUT_MS` | Timeout generate Ollama (default 120000) |
| `AI_EMBED_TIMEOUT_MS` | Timeout embedding Ollama (default 30000) |
| `AI_MAX_QUEUED_PER_ORG` | Batas job queued+running per org (default 100) |
| `ORG_AI_RATE_LIMIT_MAX` | Rate limit endpoint AI mahal per IP/menit (default 120) |

## 6. Tests

`tests/org-ai.test.js` — **13 tests, all pass** (offline `AI_MOCK=true`,
worker interval 100ms):

- auth 401 / non-member 404; staff & finance denied manage; staff denied usage
- input validation per job type
- `package_draft` completes async, usage recorded, list/get works
- `apply` creates a draft package with inclusions/exclusions, is single-use,
  rejects non-draftable jobs
- `apply itinerary` writes days/activities to a draft package, enforces
  `replace`, and rejects published packages
- `itinerary_draft` day count matches duration
- `customer_reply` uses the organization's own knowledge
- **tenant isolation:** knowledge search and job sources never cross orgs;
  cross-tenant job access is 404
- knowledge CRUD + role guards
- usage/list access for finance + filter validation
- **status:** mode mock, worker enabled/running, queue/usage/knowledge summary,
  finance allowed and staff/non-member denied
- **notification:** a succeeded job writes an in-app `ai_job` notification with
  the matching `job_id`, `job_type`, and `status`
- **queue cap:** create job while pending ≥ `AI_MAX_QUEUED_PER_ORG` → `429`

Combined organization suite (Fase 1–5B + audit + hardening + members):
**84/84 pass** (the old global organization-count assertion was scoped to
avoid cross-file parallel interference).
Full `npm test`: **129 pass / 11 fail**, all failures remain in
`tests/money.test.js` due to missing Midtrans credentials (environmental).

## 7. Known limitations / next

- Real Ollama path is validated manually via `npm run ai:smoke`, not in the
  automated suite (slow/model dependency).
- No SSE/WebSocket push on job completion; clients poll `/ai/jobs/:id` and can
  read in-app `ai_job` notifications.
- Performance metrics are per-organization job latencies over 7 days, not a
  full APM/metrics backend.
- Rate limit masih per-IP (`ORG_AI_RATE_LIMIT_MAX`), belum quota billing per
  organisasi.
- Queue cap bersifat best-effort (cek-lalu-insert, tidak atomik).
- No dedicated audit log for AI actions beyond job/usage records.
- Cost estimate is a configurable approximation; token counts come from Ollama
  response metadata.
