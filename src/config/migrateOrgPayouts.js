// src/config/migrateOrgPayouts.js
// Migrasi Fase 3C — Payout & komisi Sasacation untuk Package Booking.
//
// Aditif murni: hanya menambah kolom komisi/payout pada
// `package_payment_attempts` untuk attempt dengan status `settlement`.
// Tidak menyentuh tabel lain, tidak mengubah data yang ada.
// Jalankan: npm run db:migrate:org-payouts
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Payout (3C)...\n');
    await client.query('BEGIN');

    await client.query(`
      ALTER TABLE package_payment_attempts
      ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(14,2) DEFAULT 0
        CHECK (commission_amount >= 0)
    `);
    console.log('✅ Kolom commission_amount');

    await client.query(`
      ALTER TABLE package_payment_attempts
      ADD COLUMN IF NOT EXISTS net_amount NUMERIC(14,2) DEFAULT 0
        CHECK (net_amount >= 0)
    `);
    console.log('✅ Kolom net_amount');

    await client.query(`
      ALTER TABLE package_payment_attempts
      ADD COLUMN IF NOT EXISTS payout_status TEXT DEFAULT 'none'
        CHECK (payout_status IN ('none','pending','paid','failed'))
    `);
    console.log('✅ Kolom payout_status');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_pay_attempts_payout_status
        ON package_payment_attempts(payout_status)
    `);
    console.log('✅ Index payout_status');

    await client.query(`
      ALTER TABLE package_payment_attempts
      ADD COLUMN IF NOT EXISTS payout_paid_at TIMESTAMPTZ
    `);
    console.log('✅ Kolom payout_paid_at');

    await client.query(`
      ALTER TABLE package_payment_attempts
      ADD COLUMN IF NOT EXISTS payout_reference TEXT
    `);
    console.log('✅ Kolom payout_reference');

    await client.query(`
      ALTER TABLE package_payment_attempts
      ADD COLUMN IF NOT EXISTS payout_note TEXT
    `);
    console.log('✅ Kolom payout_note');

    // Ledger append-only setiap aksi payout operator (paid/failed) untuk
    // rekonsiliasi/traceability. State terkini tetap di package_payment_attempts.
    await client.query(`
      CREATE TABLE IF NOT EXISTS package_payouts (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        attempt_id        UUID NOT NULL REFERENCES package_payment_attempts(id) ON DELETE CASCADE,
        booking_id        UUID NOT NULL REFERENCES package_bookings(id) ON DELETE CASCADE,
        gross_amount      NUMERIC(14,2) NOT NULL DEFAULT 0,
        commission_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
        net_amount        NUMERIC(14,2) NOT NULL DEFAULT 0,
        status            TEXT NOT NULL CHECK (status IN ('paid','failed')),
        reference         TEXT,
        note              TEXT,
        marked_by         UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel package_payouts');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_payouts_org
        ON package_payouts(organization_id, created_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_payouts_attempt
        ON package_payouts(attempt_id)
    `);
    console.log('✅ Index package_payouts');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Payout selesai.');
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
