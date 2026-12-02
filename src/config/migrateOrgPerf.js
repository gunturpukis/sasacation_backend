// src/config/migrateOrgPerf.js
// Migrasi index performa untuk list/query organization-scoped.
//
// Aditif murni: hanya menambah index komposit untuk pola query yang sudah ada
// (filter organization_id + ORDER BY created_at/departure_at). Tidak mengubah
// tabel atau kontrak API.
//
// Jalankan: npm run db:migrate:org-perf
// Aman dijalankan berkali-kali (IF NOT EXISTS).

require('dotenv').config();
const pool = require('./db');

const INDEXES = [
  ['idx_customers_org_created', `customers (organization_id, created_at DESC)`],
  ['idx_leads_org_created', `leads (organization_id, created_at DESC)`],
  ['idx_travel_packages_org_created', `travel_packages (organization_id, created_at DESC)`],
  ['idx_departures_org_departure', `departures (organization_id, departure_at)`],
  ['idx_package_bookings_org_created', `package_bookings (organization_id, created_at DESC)`],
];

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization performance indexes...\n');
    await client.query('BEGIN');

    for (const [name, definition] of INDEXES) {
      await client.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`);
      console.log(`✅ Index ${name}`);
    }

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi performance indexes selesai.');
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
