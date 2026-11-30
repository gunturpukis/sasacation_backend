// src/config/migrateOrgCatalog.js
// Migrasi Fase 2B — Catalog paket travel milik organization.
//
// Aditif murni: tabel baru terpisah dari `itineraries` (itinerary traveler yang
// dipakai Flutter) dan dari `hotels`/`properties`. Harga exact NUMERIC(14,2),
// currency default IDR (tidak memakai float).
//
// Jalankan: npm run db:migrate:org-catalog
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Catalog (2B)...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS travel_packages (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        title               TEXT NOT NULL,
        slug                TEXT,
        description         TEXT,
        destination         TEXT,
        status              TEXT NOT NULL DEFAULT 'draft'
                            CHECK (status IN ('draft', 'published', 'archived')),
        duration_days       INT CHECK (duration_days IS NULL OR duration_days > 0),
        base_price          NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (base_price >= 0),
        currency            TEXT NOT NULL DEFAULT 'IDR',
        booking_cutoff_days INT CHECK (booking_cutoff_days IS NULL OR booking_cutoff_days >= 0),
        cancellation_policy TEXT,
        created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
        published_at        TIMESTAMPTZ,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (organization_id, slug)
      )
    `);
    console.log('✅ Tabel travel_packages');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_travel_packages_org_status
        ON travel_packages(organization_id, status)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_media (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        package_id  UUID NOT NULL REFERENCES travel_packages(id) ON DELETE CASCADE,
        storage_key TEXT NOT NULL,
        alt_text    TEXT,
        sort_order  INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel package_media');

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_inclusions (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        package_id UUID NOT NULL REFERENCES travel_packages(id) ON DELETE CASCADE,
        content    TEXT NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS package_exclusions (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        package_id UUID NOT NULL REFERENCES travel_packages(id) ON DELETE CASCADE,
        content    TEXT NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel package_inclusions / package_exclusions');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_media_package
        ON package_media(package_id, sort_order)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_inclusions_package
        ON package_inclusions(package_id, sort_order)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_exclusions_package
        ON package_exclusions(package_id, sort_order)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_itinerary_days (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        package_id  UUID NOT NULL REFERENCES travel_packages(id) ON DELETE CASCADE,
        day_number  INT NOT NULL CHECK (day_number > 0),
        title       TEXT,
        description TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (package_id, day_number)
      )
    `);
    console.log('✅ Tabel package_itinerary_days');

    await client.query(`
      CREATE TABLE IF NOT EXISTS package_itinerary_activities (
        id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        package_day_id UUID NOT NULL REFERENCES package_itinerary_days(id) ON DELETE CASCADE,
        time           TEXT,
        title          TEXT NOT NULL,
        description    TEXT,
        location       TEXT,
        sort_order     INT NOT NULL DEFAULT 0,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel package_itinerary_activities');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_itinerary_days_package
        ON package_itinerary_days(package_id, day_number)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_package_itinerary_activities_day
        ON package_itinerary_activities(package_day_id, sort_order)
    `);
    console.log('✅ Index catalog');

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Catalog selesai.');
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
