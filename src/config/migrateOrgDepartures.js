// src/config/migrateOrgDepartures.js
// Migrasi Fase 3A — Departures + Package Booking (TANPA payment).
//
// Aditif murni: tabel baru di bawah organization. Tidak menyentuh hotel
// `bookings`/`payments` legacy. Reservasi kursi memakai counter `seats_taken`
// pada departures + conditional UPDATE (dijaga transaksi) agar tidak oversell.
//
// Jalankan: npm run db:migrate:org-departures
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Departures (3A)...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS departures (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        package_id       UUID NOT NULL REFERENCES travel_packages(id) ON DELETE CASCADE,
        departure_at     TIMESTAMPTZ NOT NULL,
        return_at        TIMESTAMPTZ,
        capacity         INT NOT NULL CHECK (capacity > 0),
        seats_taken      INT NOT NULL DEFAULT 0 CHECK (seats_taken >= 0),
        price_override   NUMERIC(14,2) CHECK (price_override IS NULL OR price_override >= 0),
        currency         TEXT NOT NULL DEFAULT 'IDR',
        booking_open_at  TIMESTAMPTZ,
        booking_close_at TIMESTAMPTZ,
        status           TEXT NOT NULL DEFAULT 'scheduled'
                         CHECK (status IN ('scheduled', 'open', 'closed', 'cancelled', 'completed')),
        created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel departures');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_departures_org_status
        ON departures(organization_id, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_departures_org_package
        ON departures(organization_id, package_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_departures_departure_at
        ON departures(departure_at)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_bookings (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        departure_id     UUID NOT NULL REFERENCES departures(id) ON DELETE RESTRICT,
        customer_id      UUID REFERENCES customers(id) ON DELETE SET NULL,
        traveler_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        booking_code     TEXT NOT NULL UNIQUE,
        status           TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired', 'completed')),
        participant_count INT NOT NULL CHECK (participant_count > 0),
        subtotal         NUMERIC(14,2) NOT NULL CHECK (subtotal >= 0),
        discount         NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
        tax              NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tax >= 0),
        total            NUMERIC(14,2) NOT NULL CHECK (total >= 0),
        currency         TEXT NOT NULL DEFAULT 'IDR',
        package_snapshot JSONB NOT NULL DEFAULT '{}',
        expires_at       TIMESTAMPTZ,
        created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel package_bookings');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_bookings_org_status
        ON package_bookings(organization_id, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_bookings_departure
        ON package_bookings(departure_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_bookings_customer
        ON package_bookings(customer_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_bookings_pending_expiry
        ON package_bookings(expires_at)
        WHERE status = 'pending'
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS booking_participants (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        booking_id       UUID NOT NULL REFERENCES package_bookings(id) ON DELETE CASCADE,
        full_name        TEXT NOT NULL,
        email            TEXT,
        phone            TEXT,
        identity_number  TEXT,
        special_requests TEXT,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_booking_participants_booking
        ON booking_participants(booking_id)
    `);
    console.log('✅ Tabel booking_participants');

    await client.query(`
      CREATE TABLE IF NOT EXISTS booking_status_history (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        booking_id    UUID NOT NULL REFERENCES package_bookings(id) ON DELETE CASCADE,
        from_status   TEXT,
        to_status     TEXT NOT NULL,
        reason        TEXT,
        actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_booking_status_history_booking
        ON booking_status_history(booking_id, created_at)
    `);
    console.log('✅ Tabel booking_status_history');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Departures selesai.');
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
