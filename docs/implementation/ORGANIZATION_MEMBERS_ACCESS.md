# Organization Members & Access — Implementation Notes

> Status: **Implemented**
> Principle: additive only; global user roles untouched.

Manajemen anggota organisasi: undangan via email, ubah role/status, keluarkan
anggota, dan transfer ownership. Semua aksi sensitif masuk audit log.

## 1. Model & guard

- Membership aktif tetap di `organization_memberships`
  (`owner|admin|operations|finance|staff`, status `active|suspended`).
- Undangan disimpan di tabel baru `organization_invitations`; token mentah
  **tidak** disimpan (hanya SHA-256).
- Guard utama:
  - **Tidak bisa mengubah/mengeluarkan diri sendiri** (cegah lockout).
  - **Minimal satu owner aktif** harus tersisa saat demote/suspend/remove owner.
  - **Admin** hanya mengelola `operations|finance|staff`; tidak bisa
    mengubah owner/admin lain atau menetapkan role `admin`.
  - **Owner** tidak bisa menetapkan role `owner` lewat PATCH; gunakan transfer
    ownership.
  - Semua mutasi mengunci row organisasi (`FOR UPDATE`) untuk serialisasi
    perubahan membership.

## 2. Migration

File: `src/config/migrateOrgMemberships.js`
Command: `npm run db:migrate:org-memberships` (idempotent).

### `organization_invitations`
- id, organization_id FK CASCADE, email, role
  (`admin|operations|finance|staff`), status
  (`pending|accepted|revoked|expired`), token_hash UNIQUE,
  invited_by FK SET NULL, accepted_by FK SET NULL, expires_at,
  accepted_at, timestamps.
- Indexes: unique partial `(organization_id, lower(email)) WHERE status='pending'`,
  `(organization_id, status, created_at DESC)`, `(lower(email), status)`.

Rollback:
```sql
DROP TABLE IF EXISTS organization_invitations;
```

## 3. API

Base: `/api/organizations/:organizationId`

| Method | Path | Access |
|---|---|---|
| GET | `/members` | owner/admin |
| GET | `/members/invitations?status=&limit=&offset=` | owner/admin |
| POST | `/members/invitations` `{ email, role }` | owner/admin |
| DELETE | `/members/invitations/:invitationId` | owner/admin |
| POST | `/members/invitations/accept` `{ token }` | user login (email harus cocok) |
| PATCH | `/members/:membershipId` `{ role?, status? }` | owner/admin |
| DELETE | `/members/:membershipId` | owner/admin |
| POST | `/members/transfer-ownership` `{ membership_id }` | owner |

Catatan accept: route ini sengaja **tidak** memakai `organizationAccess`
karena penerima belum menjadi anggota. Validasi: org exists & aktif, token
pending, belum kedaluwarsa, dan email user = email undangan.

### Invitation response

```jsonc
{
  "success": true,
  "message": "Undangan dibuat...",
  "data": {
    "invitation": { "id": "...", "email": "...", "role": "operations",
                    "status": "pending", "expires_at": "..." },
    "token": "..." // hanya dikembalikan SEKALI di response create
  }
}
```

Belum ada email delivery otomatis; operator mengirim token/link ke penerima.

### Errors penting

- Invite duplikat / sudah anggota → `409`
- Admin undang admin / kelola owner-admin / transfer → `403`
- Ubah akses sendiri, keluarkan diri sendiri, owner terakhir → `409`
- Token salah → `404`; email tidak cocok → `403`; expired → `410`;
  status bukan pending (revoked/accepted) → `409`
- Role `owner` via PATCH → `400`

## 4. Config

| Env | Default | Arti |
|---|---|---|
| `ORG_INVITE_TTL_DAYS` | 7 | Masa berlaku undangan (hari) |

## 5. Audit

Actions baru: `members.invitation.created`, `members.invitation.revoked`,
`members.invitation.accepted`, `members.membership.updated`,
`members.membership.removed`, `members.ownership.transferred`.

Metadata berisi id/role/email ringkas (tanpa token).

## 6. Tests

`tests/org-members.test.js` — **7 tests, all pass** (port 5134):

- auth/role: 401, outsider 404, staff 403, admin/owner 200, cross-tenant 404
- invite: validasi email/role, duplikat, anggota aktif, list pending tanpa token
- accept: email mismatch 403, token salah 404, sukses, double-accept 409
- invite email belum terdaftar → register → accept berhasil
- batas admin: tidak bisa kelola owner/admin, promote admin, ubah diri sendiri;
  bisa ubah role/status staff; owner bisa override
- revoke & expired: token revoked → 409, expired → 410
- remove member + guard self-remove; transfer ownership (owner-only) dan
  konsekuensi role
- audit: semua action manajemen anggota tercatat

Combined organization suite: **87/87 pass**.
Full `npm test`: **132 pass / 11 fail** — hanya `tests/money.test.js`
(env Midtrans, bukan regresi).

## 7. Known limitations / next

- Belum ada email delivery, resend invitation, atau halaman accept di client.
- Token dikembalikan di response create (perlu dikirim aman oleh operator).
- Belum ada permission granular per-modul; masih berbasis role.
- Belum ada masa tenggang/pemulihan untuk membership suspended.
- Belum ada endpoint daftar organisasi yang diundang untuk user (inbox invite).
