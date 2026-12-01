// src/config/migrateOrgPayments.js
// Migrasi Fase 3B — Payment untuk Package Booking (Midtrans Snap).
//
// Aditif murni: tabel baru di bawah organization. TIDAK menyentuh tabel hotel
// `payments`/`bookings` legacy maupun kontrak `/api/checkout` yang sudah ada.
// Settlement/payout/refund otomatis BELUM diimplementasikan (open questions).
//
// Jalankan: npm run db:migrate:org-payments
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Package Payments (3B)...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_payment_attempts (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        booking_id        UUID NOT NULL REFERENCES package_bookings(id) ON DELETE CASCADE,
        provider          TEXT NOT NULL DEFAULT 'midtrans',
        provider_order_id TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','settlement','capture','deny',
                                            'cancel','expire','failure','refund','partial_refund')),
        amount            NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
        currency          TEXT NOT NULL DEFAULT 'IDR',
        snap_token        TEXT,
        redirect_url      TEXT,
        expires_at        TIMESTAMPTZ,
        paid_at           TIMESTAMPTZ,
        raw_response      JSONB NOT NULL DEFAULT '{}',
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (provider, provider_order_id)
      )
    `);
    console.log('✅ Tabel package_payment_attempts');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_pay_attempts_org_booking
        ON package_payment_attempts(organization_id, booking_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_pay_attempts_status
        ON package_payment_attempts(status)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_payment_events (
        id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id    UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        booking_id         UUID NOT NULL REFERENCES package_bookings(id) ON DELETE CASCADE,
        attempt_id         UUID REFERENCES package_payment_attempts(id) ON DELETE SET NULL,
        provider_order_id  TEXT NOT NULL,
        transaction_status TEXT NOT NULL,
        status_code        TEXT,
        fraud_status       TEXT,
        gross_amount       TEXT,
        event_key          TEXT NOT NULL UNIQUE,
        payload            JSONB NOT NULL DEFAULT '{}',
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel package_payment_events');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_pay_events_booking
        ON package_payment_events(booking_id, created_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pkg_pay_events_order
        ON package_payment_events(provider_order_id)
    `);

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Package Payments selesai.');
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
