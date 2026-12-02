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
