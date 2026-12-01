// src/config/migrateOrgOperations.js
// Migrasi Fase 4 — Trip Operations (manifest, assignment, task, lifecycle).
//
// Aditif murni: tabel baru di bawah organization. TIDAK menyentuh `tasks`
// traveler legacy, hotel bookings, ataupun tabel pembayaran.
//
// Jalankan: npm run db:migrate:org-operations
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization Trip Operations (4)...\n');
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS trips (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        departure_id    UUID NOT NULL REFERENCES departures(id) ON DELETE CASCADE,
        status          TEXT NOT NULL DEFAULT 'planning'
                        CHECK (status IN ('planning','ready','in_progress','completed','cancelled')),
        notes           TEXT,
        started_at      TIMESTAMPTZ,
        completed_at    TIMESTAMPTZ,
        cancelled_at    TIMESTAMPTZ,
        created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel trips');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trips_org_status
        ON trips(organization_id, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trips_departure
        ON trips(departure_id)
    `);
    // Satu departure hanya boleh punya satu trip aktif (non-cancelled);
    // setelah dibatalkan, trip baru boleh dibuat.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_trips_active_departure
        ON trips(departure_id)
        WHERE status <> 'cancelled'
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS trip_assignments (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        trip_id         UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        membership_id   UUID NOT NULL REFERENCES organization_memberships(id) ON DELETE CASCADE,
        assignment_type TEXT NOT NULL DEFAULT 'guide'
                        CHECK (assignment_type IN ('guide','coordinator','operations','driver','other')),
        created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (trip_id, membership_id, assignment_type)
      )
    `);
    console.log('✅ Tabel trip_assignments');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trip_assignments_trip
        ON trip_assignments(trip_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trip_assignments_membership
        ON trip_assignments(membership_id)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS operational_tasks (
        id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        trip_id                  UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        title                    TEXT NOT NULL,
        description              TEXT,
        status                   TEXT NOT NULL DEFAULT 'todo'
                                 CHECK (status IN ('todo','in_progress','done','cancelled')),
        priority                 TEXT NOT NULL DEFAULT 'normal'
                                 CHECK (priority IN ('low','normal','high','urgent')),
        required                 BOOLEAN NOT NULL DEFAULT FALSE,
        due_at                   TIMESTAMPTZ,
        assigned_to_membership_id UUID REFERENCES organization_memberships(id) ON DELETE SET NULL,
        completed_at             TIMESTAMPTZ,
        created_by               UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel operational_tasks');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_operational_tasks_trip_status
        ON operational_tasks(trip_id, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_operational_tasks_org_status_due
        ON operational_tasks(organization_id, status, due_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_operational_tasks_assignee
        ON operational_tasks(assigned_to_membership_id)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS trip_status_history (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        trip_id       UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        from_status   TEXT,
        to_status     TEXT NOT NULL,
        reason        TEXT,
        actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel trip_status_history');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trip_status_history_trip
        ON trip_status_history(trip_id, created_at)
    `);

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization Trip Operations selesai.');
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
