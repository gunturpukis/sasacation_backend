// src/config/migrateOrgCrm.js
// Migrasi Fase 2A — CRM organisasi (customers, customer_notes, leads).
//
// Aditif murni: hanya menambah tabel baru yang dimiliki organization. Tidak
// mengubah users/properties/hotels/bookings/payments. Customer bisa tidak punya
// akun Sasacation (traveler_user_id nullable).
//
// Jalankan: npm run db:migrate:org-crm
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization CRM (2A)...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS customers (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name             TEXT NOT NULL,
        email            TEXT,
        phone            TEXT,
        source           TEXT DEFAULT 'manual',
        traveler_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel customers');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_customers_org
        ON customers(organization_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_customers_org_email
        ON customers(organization_id, email)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_notes (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        customer_id     UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        author_user_id  UUID REFERENCES users(id) ON DELETE SET NULL,
        note            TEXT NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel customer_notes');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_customer_notes_customer
        ON customer_notes(customer_id, created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_customer_notes_org
        ON customer_notes(organization_id)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS leads (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        customer_id       UUID REFERENCES customers(id) ON DELETE SET NULL,
        source            TEXT,
        status            TEXT NOT NULL DEFAULT 'new'
                          CHECK (status IN ('new', 'contacted', 'qualified', 'won', 'lost')),
        assigned_user_id  UUID REFERENCES users(id) ON DELETE SET NULL,
        next_follow_up_at TIMESTAMPTZ,
        notes             TEXT,
        created_by        UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel leads');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_leads_org_status
        ON leads(organization_id, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_leads_org_follow_up
        ON leads(organization_id, next_follow_up_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_leads_customer
        ON leads(customer_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_leads_assigned
        ON leads(assigned_user_id)
    `);
    console.log('✅ Index CRM');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization CRM selesai.');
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
