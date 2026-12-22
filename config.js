// RevinzaBotz Build APK (Telegram) - konfigurasi
// Isi lewat environment variable, atau edit nilai default di bawah.
// JANGAN commit token asli ke repo publik.

module.exports = {
  botName: process.env.BOT_NAME || 'RevinzaBotz',
  // Token bot dari @BotFather
  telegramToken: process.env.TELEGRAM_TOKEN || '',
  // ID Telegram owner, hanya owner yang boleh /buildapk (kosong = semua boleh)
  // Cek ID kamu lewat bot @userinfobot
  ownerId: process.env.OWNER_ID || '',

  github: {
    token: process.env.GITHUB_TOKEN || '',
    owner: process.env.GITHUB_OWNER || 'ZeusSync',
    repo: process.env.GITHUB_REPO || 'build-apk',
    branch: process.env.GITHUB_BRANCH || 'main',
    workflowFile: 'build-apk.yml'
  },

  limits: {
    // Bot API Telegram: download file maks 20 MB, kirim dokumen maks 50 MB
    maxZipBytes: 20 * 1024 * 1024,
    maxFiles: 3000,
    buildTimeoutMs: 30 * 60 * 1000,
    pollIntervalMs: Number(process.env.POLL_INTERVAL_MS) || 10000
  }
}
