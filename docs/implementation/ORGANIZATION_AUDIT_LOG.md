# Organization Audit Log — Implementation Notes

> Status: **Implemented**
> Principle: additive only; no changes to existing business contracts.

Audit trail organization-scoped untuk perubahan sensitif lintas domain
(organization, CRM, catalog, departures/booking, payments, operations, AI).

## 1. Principles & assumptions

- **Best-effort:** kegagalan menulis audit **tidak** menggagalkan operasi utama
  (service selalu try/catch + log).
- **Tenant-scoped:** setiap log wajib punya `organization_id`; pembacaan hanya
  owner/admin org tersebut.
- **Append-only by convention:** tidak ada endpoint update/delete audit.
- **Minimal metadata:** hanya field ringkas (status, id terkait, daftar field
  yang berubah). Tidak menyimpan secret; payload >4KB di-truncate.
- Actor bisa `NULL` untuk aksi sistem/webhook (hook webhook belum ditambahkan).

## 2. Migration

File: `src/config/migrateOrgAudit.js`
Command: `npm run db:migrate:org-audit` (idempotent, transactional).

### `organization_audit_logs`
- id, organization_id FK CASCADE, actor_user_id FK SET NULL,
  action TEXT, resource_type TEXT, resource_id UUID (nullable),
  metadata JSONB, ip TEXT, user_agent TEXT, created_at TIMESTAMPTZ.
- Indexes: `(organization_id, created_at DESC)`,
  `(organization_id, resource_type, resource_id)`,
  `(organization_id, action, created_at DESC)`.

### Impact & rollback
- Impact: satu tabel baru + index; tidak ada backfill; tidak mengubah tabel
  bisnis.
- Rollback:
  ```sql
  DROP TABLE IF EXISTS organization_audit_logs;
  ```

## 3. Service

`src/services/auditLogService.js` → `recordAudit({ organizationId,
actorUserId, action, resourceType, resourceId, metadata, req })`.

- `action` maks 100 char, `resource_type` maks 50 char.
- Metadata >4000 byte → `{ "truncated": true }`.
- `ip` dari `req.ip`, `user_agent` dipotong 500 char.

## 4. Hooks (actions)

| Domain | Action | Sumber |
|---|---|---|
| Organization | `organization.created` | createOrganization |
| CRM | `crm.customer.created`, `crm.customer.updated` | orgCrmController |
| CRM | `crm.lead.created`, `crm.lead.updated` | orgCrmController |
| Catalog | `catalog.package.created`, `.updated`, `.published`, `.archived` | orgCatalogController |
| Departures | `departures.departure.created`, `.updated` | orgDeparturesController |
| Booking | `departures.booking.created`, `.confirmed`, `.cancelled` | orgDeparturesController |
| Payments | `payments.intent.created` | orgPaymentsController |
| Operations | `operations.trip.created`, `.updated`, `.status_changed` | orgOperationsController |
| Operations | `operations.assignment.created`, `.deleted` | orgOperationsController |
| Operations | `operations.task.created`, `.updated` | orgOperationsController |
| AI | `ai.job.applied`, `ai.knowledge.created`, `.updated`, `.deleted` | orgAiController |

Catatan:
- `cancelBooking` yang idempoten (sudah cancelled) tidak menulis audit baru.
- `confirmBooking` yang sudah confirmed tidak menulis audit baru.
- Reuse payment intent aktif tidak menulis audit (tidak ada state baru).

## 5. API

### `GET /api/organizations/:organizationId/audit-logs`

Access: **owner/admin** (operations/staff/finance → 403; non-member → 404).

Query:
- `action` (exact), `resource_type` (exact)
- `resource_id` (UUID), `actor_user_id` (UUID)
- `from`, `to` (ISO date, inklusif)
- `limit` (1–100, default 50), `offset` (default 0)

Response:

```jsonc
{
  "success": true,
  "data": [
    {
      "id": "...",
      "action": "catalog.package.published",
      "resource_type": "package",
      "resource_id": "...",
      "metadata": { "status": "published" },
      "ip": "::1",
      "user_agent": "...",
      "actor": { "user_id": "...", "name": "...", "email": "..." },
      "created_at": "..."
    }
  ],
  "meta": { "limit": 50, "offset": 0, "total": 12 }
}
```

Urutan: terbaru dulu (`created_at DESC, id DESC`).

## 6. Tests

`tests/org-audit.test.js` — **4 tests, all pass** (port 5133):

- auth/role: 401 tanpa token, non-member 404, operations/staff 403,
  owner/admin 200.
- lintas domain: organization, catalog create+publish, CRM create+update,
  departure, trip, AI knowledge tercatat dengan actor/resource yang benar.
- filter & validasi: date/UUID/action tidak valid → 400; filter actor/action
  bekerja; pagination meta.
- tenant isolation: log org lain tidak terlihat; akses langsung → 404.

Combined organization suite (Fase 1–5 + audit + members + notifikasi):
**87/87 pass**.
Full `npm test`: **132 pass / 11 fail**, all failures remain in
`tests/money.test.js` due to missing Midtrans credentials (environmental).

## 7. Known limitations / next

- Belum immutable secara DB (tidak ada trigger WORM/append-only).
- Belum ada retensi/arsip otomatis atau export (CSV/JSON) khusus.
- Metadata menyimpan ringkasan, bukan diff before/after lengkap.
- Hook webhook payment (aktor sistem) belum ditambahkan; hanya intent creation
  yang tercatat dari aktor user.
- Belum ada notifikasi/alert real-time untuk aksi sensitif.
