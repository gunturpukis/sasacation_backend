// src/config/migrateOrgMemberships.js
// Migrasi Fase 1 extension — undangan anggota organisasi.
//
// Aditif murni: satu tabel baru. Membership aktif tetap di
// organization_memberships (tidak diubah).
//
// Jalankan: npm run db:migrate:org-memberships
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Memberships (invitations)...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS organization_invitations (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        email           TEXT NOT NULL,
        role            TEXT NOT NULL
                        CHECK (role IN ('admin', 'operations', 'finance', 'staff')),
        status          TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
        token_hash      TEXT NOT NULL UNIQUE,
        invited_by      UUID REFERENCES users(id) ON DELETE SET NULL,
        accepted_by     UUID REFERENCES users(id) ON DELETE SET NULL,
        expires_at      TIMESTAMPTZ NOT NULL,
        accepted_at     TIMESTAMPTZ,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel organization_invitations');

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_org_invitations_pending_email
        ON organization_invitations(organization_id, lower(email))
        WHERE status = 'pending'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_org_invitations_org_status
        ON organization_invitations(organization_id, status, created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_org_invitations_email
        ON organization_invitations(lower(email), status)
    `);
    console.log('✅ Index organization_invitations');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Memberships selesai.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Migrasi gagal:', err.message);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate();
