// RevinzaBotz Build APK (Telegram) - konfigurasi
// Isi lewat environment variable, atau edit nilai default di bawah.
// JANGAN commit token asli ke repo publik.

// Alamat Bot API. Default cloud Telegram (download zip maks 20 MB, kirim APK
// maks 50 MB). Untuk zip/APK sampai 200 MB, jalankan Local Bot API Server
// sendiri (lihat README) lalu set TELEGRAM_API_URL, mis. http://127.0.0.1:8081
const botApiUrl = String(process.env.TELEGRAM_API_URL || 'https://api.telegram.org')
  .trim()
  .replace(/\/+$/, '')
const isLocalBotApi = botApiUrl !== 'https://api.telegram.org'

module.exports = {
  botName: process.env.BOT_NAME || 'RevinzaBotz',
  // Token bot dari @BotFather
  telegramToken: process.env.TELEGRAM_TOKEN || '',
  // ID Telegram owner, hanya owner yang boleh /buildapk (kosong = semua boleh)
  // Cek ID kamu lewat bot @userinfobot
  ownerId: process.env.OWNER_ID || '',
  botApiUrl,
  isLocalBotApi,

  github: {
    token: process.env.GITHUB_TOKEN || '',
    owner: process.env.GITHUB_OWNER || 'ZeusSync',
    repo: process.env.GITHUB_REPO || 'build-apk',
    branch: process.env.GITHUB_BRANCH || 'main',
    workflowFile: 'build-apk.yml'
  },

  limits: {
    // Cloud: download 20 MB / kirim 50 MB. Local Bot API Server: 200 MB / 200 MB
    // (server lokalnya sendiri sanggup lebih, cap bot dibuat 200 MB).
    maxZipBytes: (isLocalBotApi ? 200 : 20) * 1024 * 1024,
    maxApkBytes: (isLocalBotApi ? 200 : 50) * 1024 * 1024,
    maxFiles: 3000,
    buildTimeoutMs: 30 * 60 * 1000,
    pollIntervalMs: Number(process.env.POLL_INTERVAL_MS) || 10000
  }
}
