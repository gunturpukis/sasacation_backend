// src/config/migrateOrgAudit.js
// Migrasi Audit Log lintas domain (organization-scoped).
//
// Aditif murni: satu tabel baru. Tidak mengubah tabel bisnis apa pun.
// Log ditulis best-effort oleh service (kegagalan audit tidak menggagalkan
// operasi utama) dan hanya bisa dibaca owner/admin organisasi terkait.
//
// Jalankan: npm run db:migrate:org-audit
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Audit Log...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS organization_audit_logs (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        actor_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
        action          TEXT NOT NULL,
        resource_type   TEXT NOT NULL,
        resource_id     UUID,
        metadata        JSONB NOT NULL DEFAULT '{}',
        ip              TEXT,
        user_agent      TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel organization_audit_logs');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_org_audit_logs_org_created
        ON organization_audit_logs(organization_id, created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_org_audit_logs_resource
        ON organization_audit_logs(organization_id, resource_type, resource_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_org_audit_logs_action
        ON organization_audit_logs(organization_id, action, created_at DESC)
    `);
    console.log('✅ Index audit log');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Audit Log selesai.');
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
