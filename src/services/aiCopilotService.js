// src/services/aiCopilotService.js
// Fase 5A — AI copilot untuk operator.
//
// Prinsip:
//   - Retrieval SELALU difilter organization_id (tenant-aware), tidak pernah
//     menyentuh document_embeddings traveler global.
//   - Output adalah draft (JSON) untuk direview manusia; service ini tidak
//     pernah mengubah harga/kapasitas/booking/payment.
//   - AI_MOCK=true membuat proses offline & deterministik untuk test.

const pool = require('../config/db');
const { extractJsonObject } = require('./jsonExtractor');

const OLLAMA_URL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.1:latest';
const OLLAMA_EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';
const IS_MOCK = process.env.AI_MOCK === 'true';
const RAG_TOP_K = Number(process.env.AI_RAG_TOP_K || 5);
const RAG_MIN_SIMILARITY = Number(process.env.AI_RAG_MIN_SIMILARITY || 0.3);
const COST_PER_1K_TOKENS = Number(process.env.AI_COST_PER_1K_TOKENS || 0);
const AI_REQUEST_TIMEOUT_MS = Math.max(Number(process.env.AI_REQUEST_TIMEOUT_MS || 120000), 1000);
const AI_EMBED_TIMEOUT_MS = Math.max(Number(process.env.AI_EMBED_TIMEOUT_MS || 30000), 1000);

const JOB_TYPES = ['package_draft', 'itinerary_draft', 'customer_reply', 'knowledge_answer'];

function isMock() {
  return IS_MOCK;
}

function estimateCost(totalTokens) {
  return Number(((Number(totalTokens || 0) / 1000) * COST_PER_1K_TOKENS).toFixed(6));
}

// ─── Embedding ─────────────────────────────────────────────────────────────

function hashToken(token) {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Bag-of-words deterministik 768-dim; cukup untuk test offline tanpa Ollama.
function mockEmbed(text) {
  const vec = new Array(768).fill(0);
  const tokens = String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (const t of tokens) vec[hashToken(t) % 768] += 1;
  if (!vec.some(Boolean)) vec[0] = 1;
  return vec;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (e) {
    if (e.name === 'AbortError') {
      throw new Error(`Ollama timeout setelah ${timeoutMs}ms`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function embedText(text) {
  if (IS_MOCK) return mockEmbed(text);
  const res = await fetchWithTimeout(`${OLLAMA_URL}/api/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: OLLAMA_EMBED_MODEL, prompt: text }),
  }, AI_EMBED_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Ollama embed error: ${await res.text()}`);
  const data = await res.json();
  if (!Array.isArray(data.embedding)) throw new Error('Embedding tidak valid dari Ollama');
  return data.embedding;
}

async function retrieveKnowledge(organizationId, query, { topK = RAG_TOP_K } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const vector = await embedText(q);
  const { rows } = await pool.query(
    `SELECT id, title, content, source_type, metadata,
            1 - (embedding <=> $2::vector) AS similarity
     FROM ai_knowledge_sources
     WHERE organization_id = $1 AND embedding IS NOT NULL
     ORDER BY embedding <=> $2::vector
     LIMIT $3`,
    [organizationId, JSON.stringify(vector), topK]
  );
  return rows.filter((r) => r.similarity >= RAG_MIN_SIMILARITY);
}

function sourcesFromDocs(docs) {
  return docs.map((d) => ({
    id: d.id,
    title: d.title,
    source_type: d.source_type,
    similarity: Number(Number(d.similarity).toFixed(4)),
  }));
}

// ─── Ollama chat ───────────────────────────────────────────────────────────

async function ollamaChat(systemPrompt, userPrompt) {
  const startedAt = Date.now();
  const res = await fetchWithTimeout(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      stream: false,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      options: { temperature: 0.4, num_ctx: 4096, num_predict: 1200 },
    }),
  }, AI_REQUEST_TIMEOUT_MS);
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const errBody = await res.json();
      if (errBody?.error) detail = errBody.error;
    } catch { /* ignore */ }
    throw new Error(`Ollama error (${res.status}): ${detail}`);
  }
  const data = await res.json();
  const promptTokens = Number(data.prompt_eval_count || 0);
  const completionTokens = Number(data.eval_count || 0);
  console.log(`[aiCopilot] ollama selesai ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  return {
    content: data.message?.content || '',
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
    model: OLLAMA_MODEL,
  };
}

function toStringArray(v, max = 20) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x) => typeof x === 'string')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, max);
}

// ─── Job processors ────────────────────────────────────────────────────────

async function processPackageDraft(input) {
  if (IS_MOCK) {
    const destination = String(input.destination || '').trim();
    const duration = Number(input.duration_days);
    return {
      provider: 'mock',
      model: 'mock-copilot',
      usage: { prompt_tokens: 90, completion_tokens: 60, total_tokens: 150 },
      result: {
        title: `${destination} ${duration}D Discovery`,
        description: `Paket perjalanan ${duration} hari ke ${destination}.${input.notes ? ` ${input.notes}` : ''}`,
        highlights: [`Explore ${destination}`, 'Local guide', 'Comfortable stay'],
        inclusions: ['Akomodasi', 'Transportasi lokal', 'Tour guide'],
        exclusions: ['Tiket pesawat', 'Pengeluaran pribadi'],
      },
    };
  }

  const system = `Kamu adalah asisten operator travel Indonesia. Buat DRAFT paket wisata dalam JSON valid dengan key: title, description, highlights (array string), inclusions (array string), exclusions (array string). Jangan mengarang harga atau janji yang tidak diminta. Output hanya JSON.`;
  const user = JSON.stringify({
    destination: input.destination,
    duration_days: input.duration_days,
    audience: input.audience || null,
    tone: input.tone || 'profesional',
    notes: input.notes || null,
  });
  const chat = await ollamaChat(system, user);
  const parsed = extractJsonObject(chat.content);
  return {
    provider: 'ollama',
    model: chat.model,
    usage: chat.usage,
    result: {
      title: typeof parsed.title === 'string' ? parsed.title.slice(0, 200) : 'Draft Paket',
      description: typeof parsed.description === 'string' ? parsed.description : '',
      highlights: toStringArray(parsed.highlights),
      inclusions: toStringArray(parsed.inclusions),
      exclusions: toStringArray(parsed.exclusions),
    },
  };
}

async function processItineraryDraft(input) {
  const duration = Number(input.duration_days);
  if (IS_MOCK) {
    return {
      provider: 'mock',
      model: 'mock-copilot',
      usage: { prompt_tokens: 80, completion_tokens: 120, total_tokens: 200 },
      result: {
        destination: input.destination,
        days: Array.from({ length: duration }, (_, i) => ({
          day: i + 1,
          title: `Hari ${i + 1} di ${input.destination}`,
          activities: [`Aktivitas pagi hari ${i + 1}`, `Eksplorasi sore hari ${i + 1}`],
        })),
      },
    };
  }

  const system = `Kamu adalah asisten operator travel Indonesia. Buat DRAFT itinerary harian dalam JSON valid dengan key: days (array). Setiap item: day (integer), title (string), activities (array string). Output hanya JSON.`;
  const user = JSON.stringify({
    destination: input.destination,
    duration_days: duration,
    interests: input.interests || [],
    pace: input.pace || 'seimbang',
  });
  const chat = await ollamaChat(system, user);
  const parsed = extractJsonObject(chat.content);
  const days = Array.isArray(parsed.days)
    ? parsed.days.slice(0, 60).map((d, i) => ({
        day: Number.isInteger(d?.day) ? d.day : i + 1,
        title: typeof d?.title === 'string' ? d.title : `Hari ${i + 1}`,
        activities: toStringArray(d?.activities),
      }))
    : [];
  return {
    provider: 'ollama',
    model: chat.model,
    usage: chat.usage,
    result: { destination: input.destination, days },
  };
}

async function processCustomerReply({ organizationId, input }) {
  const message = String(input.customer_message || '');
  const docs = await retrieveKnowledge(organizationId, message, { topK: 3 });
  const sources = sourcesFromDocs(docs);
  const context = docs.length
    ? docs.map((d) => `- ${d.title}: ${d.content}`).join('\n')
    : 'Tidak ada kebijakan/dokumen relevan.';

  if (IS_MOCK) {
    const reply = docs.length
      ? `Terima kasih atas pertanyaan Anda. Berdasarkan "${docs[0].title}", ${String(docs[0].content).slice(0, 180)}`
      : 'Terima kasih atas pertanyaan Anda. Tim kami akan segera membantu.';
    return {
      provider: 'mock',
      model: 'mock-copilot',
      usage: { prompt_tokens: 110, completion_tokens: 70, total_tokens: 180 },
      result: { reply, sources },
    };
  }

  const system = `Kamu adalah asisten customer service operator travel. Balas pesan pelanggan dalam bahasa yang sama, ramah, singkat, dan HANYA berdasarkan konteks kebijakan berikut:\n${context}\nJangan menjanjikan hal di luar konteks.`;
  const chat = await ollamaChat(system, message);
  return {
    provider: 'ollama',
    model: chat.model,
    usage: chat.usage,
    result: { reply: chat.content.trim(), sources },
  };
}

async function processKnowledgeAnswer({ organizationId, input }) {
  const question = String(input.question || '');
  const docs = await retrieveKnowledge(organizationId, question, { topK: 5 });
  const sources = sourcesFromDocs(docs);
  const context = docs.length
    ? docs.map((d) => `- ${d.title}: ${d.content}`).join('\n')
    : 'Tidak ada dokumen relevan.';

  if (IS_MOCK) {
    const answer = docs.length
      ? `Berdasarkan ${docs[0].title}: ${String(docs[0].content).slice(0, 220)}`
      : 'Tidak ada informasi relevan di knowledge base organisasi ini.';
    return {
      provider: 'mock',
      model: 'mock-copilot',
      usage: { prompt_tokens: 95, completion_tokens: 65, total_tokens: 160 },
      result: { answer, sources },
    };
  }

  const system = `Jawab pertanyaan operator HANYA berdasarkan konteks knowledge organisasi berikut. Jika tidak ada, katakan tidak ada informasi.\n${context}`;
  const chat = await ollamaChat(system, question);
  return {
    provider: 'ollama',
    model: chat.model,
    usage: chat.usage,
    result: { answer: chat.content.trim(), sources },
  };
}

async function processJob(job) {
  const input = job.input || {};
  switch (job.job_type) {
    case 'package_draft':
      return processPackageDraft(input);
    case 'itinerary_draft':
      return processItineraryDraft(input);
    case 'customer_reply':
      return processCustomerReply({ organizationId: job.organization_id, input });
    case 'knowledge_answer':
      return processKnowledgeAnswer({ organizationId: job.organization_id, input });
    default:
      throw new Error(`job_type tidak didukung: ${job.job_type}`);
  }
}

module.exports = {
  JOB_TYPES,
  isMock,
  estimateCost,
  embedText,
  retrieveKnowledge,
  processJob,
};
