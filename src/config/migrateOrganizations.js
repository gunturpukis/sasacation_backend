// src/config/migrateOrganizations.js
// Migrasi Fase 1 — Organization Foundation.
//
// Menambahkan tenancy berbasis organisasi (workspace operator) TANPA menyentuh
// tabel lama: users, properties, hotels, bookings, payments tetap apa adanya.
// Global role user ('user'|'admin'|'partner') tidak diubah; role organisasi
// disimpan terpisah di organization_memberships.
//
// Jalankan: npm run db:migrate:organizations
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Foundation (Fase 1)...\n');
    await client.query('BEGIN');

    // Tenant/workspace milik operator. created_by ON DELETE SET NULL supaya
    // penghapusan akun user lama tidak terblokir oleh FK (dan tidak menghapus
    // organisasi beserta data tenant secara tak sengaja).
    await client.query(`
      CREATE TABLE IF NOT EXISTS organizations (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name        TEXT NOT NULL,
        slug        TEXT UNIQUE,
        description TEXT,
        status      TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'suspended')),
        created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel organizations');

    // Role organisasi terpisah dari users.role global. Satu user hanya boleh
    // punya satu baris per organisasi (UNIQUE), sehingga keanggotaan tidak
    // terduplikasi di level database.
    await client.query(`
      CREATE TABLE IF NOT EXISTS organization_memberships (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role            TEXT NOT NULL DEFAULT 'staff'
                        CHECK (role IN ('owner', 'admin', 'operations', 'finance', 'staff')),
        status          TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'suspended')),
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (organization_id, user_id)
      )
    `);
    console.log('✅ Tabel organization_memberships');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_org_memberships_user
        ON organization_memberships(user_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_org_memberships_org_status
        ON organization_memberships(organization_id, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_organizations_created_by
        ON organizations(created_by)
    `);
    console.log('✅ Index organization_memberships + organizations');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Foundation selesai.');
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
