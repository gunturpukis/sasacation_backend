// src/config/migrateOrgRefunds.js
// Migrasi Fase 3D — Refund ledger untuk Package Booking.
//
// Aditif murni: tabel baru `package_refunds` mencatat permintaan refund
// operator -> hasil gateway (via webhook Midtrans) -> rekonsiliasi. Status
// booking TIDAK diubah otomatis (kebijakan refund confirmed tetap manual oleh
// operator sesuai kontrak), tetapi jejak refund tercatat lengkap.
// Jalankan: npm run db:migrate:org-refunds
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Refunds (3D)...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_refunds (
        id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id    UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        booking_id         UUID NOT NULL REFERENCES package_bookings(id) ON DELETE CASCADE,
        attempt_id         UUID REFERENCES package_payment_attempts(id) ON DELETE SET NULL,
        provider           TEXT NOT NULL DEFAULT 'midtrans',
        provider_order_id  TEXT NOT NULL,
        provider_refund_id TEXT,
        amount             NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
        currency           TEXT NOT NULL DEFAULT 'IDR',
        is_partial         BOOLEAN NOT NULL DEFAULT false,
        reason             TEXT,
        status             TEXT NOT NULL DEFAULT 'requested'
                           CHECK (status IN ('requested','processing','succeeded','failed','rejected')),
        gateway_status     TEXT,
        requested_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        resolved_at        TIMESTAMPTZ,
        raw_response       JSONB NOT NULL DEFAULT '{}',
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel package_refunds');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_refunds_org_booking
        ON package_refunds(organization_id, booking_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_refunds_status
        ON package_refunds(status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_refunds_order
        ON package_refunds(provider_order_id)
    `);
    console.log('✅ Index package_refunds');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Refunds selesai.');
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
