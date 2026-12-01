#!/usr/bin/env node
// Smoke test jalur AI non-mock (Ollama lokal).
// Tidak masuk `npm test` karena butuh Ollama + model terpasang (lambat).
//
// Pakai:
//   npm run ai:smoke
//
// Env opsional: OLLAMA_BASE_URL, OLLAMA_MODEL, OLLAMA_EMBED_MODEL.
// Script memaksa AI_MOCK=false agar benar-benar memvalidasi Ollama.

process.env.AI_MOCK = 'false';
require('dotenv').config();

const OLLAMA_URL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
const MODEL = process.env.OLLAMA_MODEL || 'llama3.1:latest';
const EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';
const TIMEOUT_MS = Number(process.env.AI_SMOKE_TIMEOUT_MS || 180000);

const ai = require('../src/services/aiCopilotService');

const hardTimeout = setTimeout(() => {
  console.error(`❌ Timeout ${TIMEOUT_MS}ms — Ollama/model tidak merespons.`);
  process.exit(1);
}, TIMEOUT_MS);

async function main() {
  console.log(`🔎 AI smoke @ ${OLLAMA_URL}`);
  console.log(`   model=${MODEL} embed=${EMBED_MODEL}`);

  const tags = await fetch(`${OLLAMA_URL}/api/tags`);
  if (!tags.ok) throw new Error(`GET /api/tags → HTTP ${tags.status}`);
  const { models = [] } = await tags.json();
  const names = models.map((m) => m.name);
  for (const need of [MODEL, EMBED_MODEL]) {
    const found = names.some((n) => n === need || n.startsWith(`${need}:`));
    console.log(`   ${found ? '✅' : '⚠️ '} model tersedia: ${need}`);
  }

  const started = Date.now();
  const embedding = await ai.embedText('sasacation ai smoke test');
  if (!Array.isArray(embedding) || embedding.length !== 768) {
    throw new Error(`embedding tidak valid (len=${embedding?.length})`);
  }
  console.log(`✅ embedding ${embedding.length} dim (${Date.now() - started}ms)`);

  const draft = await ai.processJob({
    id: 'smoke',
    organization_id: null,
    job_type: 'package_draft',
    input: {
      destination: 'Lombok',
      duration_days: 2,
      audience: 'keluarga',
      tone: 'profesional',
      notes: 'uji koneksi singkat',
    },
  });

  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new Error('output draft bukan object');
  }
  console.log('✅ package_draft diterima:');
  console.log(JSON.stringify(draft, null, 2).slice(0, 1200));
  console.log(`\n🎉 AI smoke sukses dalam ${Date.now() - started}ms`);
}

main()
  .then(() => {
    clearTimeout(hardTimeout);
    process.exit(0);
  })
  .catch((e) => {
    clearTimeout(hardTimeout);
    console.error('❌ AI smoke gagal:', e.message);
    process.exit(1);
  });
