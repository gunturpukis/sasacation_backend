// src/workers/aiWorker.js
// Worker async untuk ai_jobs. Diproses di background (in-process) dengan
// klaim atomik FOR UPDATE SKIP LOCKED supaya aman jika ada >1 instance.
//
// Aktif hanya bila AI_WORKER_ENABLED=true, sehingga test legacy yang tidak
// membutuhkan AI tidak menjalankan worker.

const pool = require('../config/db');
const { processJob, estimateCost } = require('../services/aiCopilotService');
const { persistNotification } = require('../services/notificationService');

const MAX_ATTEMPTS = Math.max(Number(process.env.AI_JOB_MAX_ATTEMPTS || 3), 1);

let timer = null;
let draining = false;

async function claimJob() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM ai_jobs
       WHERE status = 'queued'
       ORDER BY created_at ASC, id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1`
    );
    if (!rows.length) {
      await client.query('COMMIT');
      return null;
    }
    const job = rows[0];
    await client.query(
      `UPDATE ai_jobs
       SET status = 'running',
           attempts = attempts + 1,
           started_at = COALESCE(started_at, NOW()),
           progress = 10,
           updated_at = NOW()
       WHERE id = $1`,
      [job.id]
    );
    await client.query('COMMIT');
    return { ...job, attempts: job.attempts + 1 };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function notifyJob(job, status, extra = {}) {
  if (!job.created_by) return;
  try {
    const isSuccess = status === 'succeeded';
    const title = isSuccess ? 'AI job selesai' : 'AI job gagal';
    const body = isSuccess
      ? `Job ${job.job_type} selesai. Draft siap direview.`
      : `Job ${job.job_type} gagal: ${String(extra.error || 'unknown error').slice(0, 200)}`;
    await persistNotification(job.created_by, {
      title,
      body,
      type: 'ai_job',
      data: { job_id: job.id, job_type: job.job_type, status },
    });
  } catch (e) {
    console.error('[aiWorker] gagal menyimpan notifikasi job:', e.message);
  }
}

async function markSucceeded(job, output) {
  const usage = output.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const total = Number(usage.total_tokens || 0);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE ai_jobs
       SET status = 'succeeded', result = $1::jsonb, progress = 100,
           error = NULL, completed_at = NOW(), updated_at = NOW(),
           provider = $2, model = $3
       WHERE id = $4
       RETURNING organization_id, created_by`,
      [JSON.stringify(output.result || {}), output.provider || 'ollama', output.model || null, job.id]
    );
    const row = upd.rows[0];
    await client.query(
      `INSERT INTO ai_usage
         (organization_id, user_id, job_id, provider, model,
          prompt_tokens, completion_tokens, total_tokens, cost_estimate)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        row.organization_id,
        row.created_by,
        job.id,
        output.provider || 'ollama',
        output.model || null,
        Number(usage.prompt_tokens || 0),
        Number(usage.completion_tokens || 0),
        total,
        estimateCost(total),
      ]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  await notifyJob(job, 'succeeded');
}

async function markFailed(job, err) {
  const retry = job.attempts < MAX_ATTEMPTS;
  const message = String(err && err.message ? err.message : err).slice(0, 1000);
  await pool.query(
    `UPDATE ai_jobs
     SET status = $1,
         error = $2,
         progress = 0,
         completed_at = CASE WHEN $1 = 'failed' THEN NOW() ELSE completed_at END,
         updated_at = NOW()
     WHERE id = $3`,
    [retry ? 'queued' : 'failed', message, job.id]
  );
  console.error(`[aiWorker] job ${job.id} gagal (attempt ${job.attempts}/${MAX_ATTEMPTS}): ${message}`);
  if (!retry) await notifyJob(job, 'failed', { error: message });
}

async function processOne() {
  const job = await claimJob();
  if (!job) return false;
  const started = Date.now();
  try {
    const output = await processJob(job);
    await markSucceeded(job, output);
    console.log(`[aiWorker] job ${job.id} ${job.job_type} sukses ${Date.now() - started}ms`);
  } catch (e) {
    await markFailed(job, e);
    console.log(`[aiWorker] job ${job.id} ${job.job_type} gagal ${Date.now() - started}ms`);
  }
  return true;
}

async function tick() {
  if (draining) return;
  draining = true;
  try {
    let processed = 0;
    while (await processOne()) {
      processed += 1;
      if (processed >= 20) break;
    }
  } catch (e) {
    console.error('[aiWorker] loop error:', e.message);
  } finally {
    draining = false;
  }
}

function startAiWorker() {
  if (process.env.AI_WORKER_ENABLED !== 'true' || timer) return;
  const interval = Math.max(Number(process.env.AI_WORKER_INTERVAL_MS || 2000), 50);
  timer = setInterval(tick, interval);
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`🤖 AI worker aktif (interval ${interval}ms)`);
}

function stopAiWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

function isRunning() {
  return Boolean(timer);
}

module.exports = { startAiWorker, stopAiWorker, isRunning, processOne, claimJob };
