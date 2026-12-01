// src/config/migrateOrgAi.js
// Migrasi Fase 5A — AI Copilot foundation.
//
// Aditif murni: tabel baru untuk async AI jobs, usage tracking, dan knowledge
// source yang TENANT-SCOPED (organization_id + pgvector). TIDAK menyentuh
// document_embeddings/RAG traveler global maupun tabel bisnis lain.
//
// AI tidak boleh mengubah harga/kapasitas/booking/payment secara otonom;
// output job adalah draft yang harus di-apply manusia secara eksplisit.
//
// Jalankan: npm run db:migrate:org-ai
// Aman dijalankan berkali-kali (idempotent).

require('dotenv').config();
const pool = require('./db');

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('🔧 Menjalankan migrasi Organization AI Copilot (5A)...\n');
    await client.query('BEGIN');

    await client.query(`CREATE EXTENSION IF NOT EXISTS vector`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_jobs (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
        job_type            TEXT NOT NULL
                            CHECK (job_type IN ('package_draft','itinerary_draft','customer_reply','knowledge_answer')),
        status              TEXT NOT NULL DEFAULT 'queued'
                            CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
        input               JSONB NOT NULL DEFAULT '{}',
        result              JSONB,
        error               TEXT,
        attempts            INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        progress            INT NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
        provider            TEXT NOT NULL DEFAULT 'ollama',
        model               TEXT,
        applied_at          TIMESTAMPTZ,
        applied_resource_id UUID,
        started_at          TIMESTAMPTZ,
        completed_at        TIMESTAMPTZ,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel ai_jobs');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_jobs_org_status
        ON ai_jobs(organization_id, status, created_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_jobs_queued
        ON ai_jobs(created_at)
        WHERE status = 'queued'
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_usage (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        user_id           UUID REFERENCES users(id) ON DELETE SET NULL,
        job_id            UUID REFERENCES ai_jobs(id) ON DELETE SET NULL,
        provider          TEXT NOT NULL DEFAULT 'ollama',
        model             TEXT,
        prompt_tokens     INT NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
        completion_tokens INT NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
        total_tokens      INT NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
        cost_estimate     NUMERIC(14,6) NOT NULL DEFAULT 0 CHECK (cost_estimate >= 0),
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel ai_usage');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_usage_org_created
        ON ai_usage(organization_id, created_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_usage_job
        ON ai_usage(job_id)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_knowledge_sources (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        title           TEXT NOT NULL,
        content         TEXT NOT NULL,
        source_type     TEXT NOT NULL DEFAULT 'note'
                        CHECK (source_type IN ('policy','faq','package','note')),
        metadata        JSONB NOT NULL DEFAULT '{}',
        embedding       vector(768),
        created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    console.log('✅ Tabel ai_knowledge_sources');

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_knowledge_org
        ON ai_knowledge_sources(organization_id, updated_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_knowledge_embedding
        ON ai_knowledge_sources USING hnsw (embedding vector_cosine_ops)
        WHERE embedding IS NOT NULL
    `);

    await client.query('COMMIT');
    console.log('\n🎉 Migrasi Organization AI Copilot selesai.');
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
