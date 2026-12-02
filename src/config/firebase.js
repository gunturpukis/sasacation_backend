// src/config/firebase.js
// Inisialisasi Firebase Admin SDK.
// Dipakai untuk:
//   1. Verifikasi ID token dari Firebase Auth (login Google/Apple/Email di app)
//   2. Mengirim push notification lewat Firebase Cloud Messaging (FCM)
//
// Credential diambil dari salah satu (prioritas atas ke bawah):
//   - FIREBASE_SERVICE_ACCOUNT_JSON (isi JSON service account sebagai string, dipakai saat deploy)
//   - FIREBASE_SERVICE_ACCOUNT_PATH (path ke file JSON, dipakai untuk lokal)
//   - FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
//     (dipisah per variabel, umum di platform deploy)
//
// Kalau semuanya tidak ada, admin SDK sengaja TIDAK di-init supaya server tetap
// bisa jalan untuk fitur lain (hotels, explore, dst) — hanya endpoint yang
// butuh Firebase yang akan menolak request dengan pesan jelas.

const { initializeApp, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getMessaging } = require('firebase-admin/messaging');

let app = null;
let initError = null;

function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  }
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    // eslint-disable-next-line import/no-dynamic-require, global-require
    return require(require('path').resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH));
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const rawPrivateKey = process.env.FIREBASE_PRIVATE_KEY;
  if (projectId && clientEmail && rawPrivateKey) {
    return {
      type: 'service_account',
      project_id: projectId,
      client_email: clientEmail,
      // Platform deploy sering menyimpan newline sebagai literal "\n".
      private_key: rawPrivateKey.replace(/\\n/g, '\n'),
    };
  }
  return null;
}

try {
  const serviceAccount = loadServiceAccount();
  if (serviceAccount) {
    // firebase-admin v14: API modular (cert top-level, bukan admin.credential).
    app = initializeApp({ credential: cert(serviceAccount) });
    console.log('✅ Firebase Admin SDK aktif (Auth + FCM siap dipakai)');
  } else {
    console.warn('⚠️  Firebase Admin SDK TIDAK di-init — isi FIREBASE_SERVICE_ACCOUNT_PATH/JSON atau FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY');
    console.warn('   Endpoint /api/auth/firebase dan /api/notifications/* akan menolak request.');
  }
} catch (err) {
  initError = err;
  console.error('❌ Gagal inisialisasi Firebase Admin SDK:', err.message);
}

function isFirebaseReady() {
  return app !== null;
}

function requireFirebase() {
  if (!isFirebaseReady()) {
    const reason = initError ? initError.message : 'Kredensial Firebase belum dikonfigurasi';
    const err = new Error(`Firebase Admin belum siap: ${reason}`);
    err.code = 'FIREBASE_NOT_READY';
    throw err;
  }
}

// Lazy getter — requireFirebase() dipanggil dulu oleh pemakai supaya errornya
// jelas (FIREBASE_NOT_READY), bukan TypeError dari SDK.
function auth() {
  requireFirebase();
  return getAuth(app);
}

function messaging() {
  requireFirebase();
  return getMessaging(app);
}

module.exports = {
  auth,
  messaging,
  isFirebaseReady,
  requireFirebase,
};
