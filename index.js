const fs = require('fs')
const config = require('./config')
const { validateFlutterZip, extractApk } = require('./lib/validate')
const { GitHub } = require('./lib/github')

let botUsername = ''

const BOT_API_URL = String(config.botApiUrl || 'https://api.telegram.org').replace(/\/+$/, '')
const API = `${BOT_API_URL}/bot${config.telegramToken}`
const mb = bytes => Math.round(bytes / 1024 / 1024)
const building = new Set() // chat yang sedang build, satu-satu

async function tg(method, body) {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  })
  const data = await res.json().catch(() => null)
  if (!data || !data.ok) {
    throw new Error(`Telegram ${method}: ${(data && data.description) || res.status}`)
  }
  return data.result
}

function sendText(chatId, text, replyTo) {
  return tg('sendMessage', {
    chat_id: chatId,
    text,
    ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {})
  })
}

async function sendDocument(chatId, fileName, buffer, caption, replyTo) {
  const form = new FormData()
  form.append('chat_id', String(chatId))
  form.append('document', new Blob([buffer]), fileName)
  if (caption) form.append('caption', caption)
  if (replyTo) form.append('reply_parameters', JSON.stringify({ message_id: replyTo }))
  const res = await fetch(`${API}/sendDocument`, { method: 'POST', body: form })
  const data = await res.json().catch(() => null)
  if (!data || !data.ok) {
    throw new Error(`Telegram sendDocument: ${(data && data.description) || res.status}`)
  }
  return data.result
}

async function downloadFile(fileId, options = {}) {
  const apiUrl = String(options.botApiUrl || BOT_API_URL).replace(/\/+$/, '')
  const token = options.token || config.telegramToken
  const maxBytes = options.maxBytes || config.limits.maxZipBytes
  const fetchImpl = options.fetchImpl || fetch
  const file = options.file || await tg('getFile', { file_id: fileId })
  if (!file.file_path) {
    throw new Error(`File terlalu besar untuk Bot API Telegram (maks ${mb(maxBytes)} MB).`)
  }
  let buffer
  // Local Bot API Server mode --local mengembalikan path absolut di disk
  // server yang sama, jadi file dibaca langsung tanpa download HTTP.
  if (file.file_path.startsWith('/') && fs.existsSync(file.file_path)) {
    buffer = fs.readFileSync(file.file_path)
  } else {
    const url = `${apiUrl}/file/bot${token}/${file.file_path}`
    const res = await fetchImpl(url)
    if (!res.ok) throw new Error(`Gagal download file dari Telegram (${res.status}).`)
    buffer = Buffer.from(await res.arrayBuffer())
  }
  if (buffer.length > maxBytes) throw new Error(`Zip terlalu besar, maks ${mb(maxBytes)} MB.`)
  return buffer
}

const URL_ZIP_MAX_BYTES = 200 * 1024 * 1024 // /buildapk <url zip>

// Host lokal/privat ditolak supaya URL tidak dipakai menembak jaringan server.
function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

function parseZipUrl(raw) {
  let url
  try { url = new URL(String(raw || '').trim()) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url
}

// Download zip dari URL langsung (bypass batas 20 MB Bot API Telegram),
// maks 200 MB, streaming supaya file kegedean berhenti di tengah jalan.
async function downloadUrlZip(rawUrl, options = {}) {
  const maxBytes = options.maxBytes || URL_ZIP_MAX_BYTES
  const fetchImpl = options.fetchImpl || fetch
  let url = parseZipUrl(rawUrl)
  if (!url) throw new Error('URL tidak valid. Pakai link langsung file .zip (http/https).')

  for (let hop = 0; hop <= 5; hop++) {
    if (!options.allowPrivate && isPrivateHost(url.hostname)) {
      throw new Error('URL host lokal/privat tidak boleh.')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs || 5 * 60 * 1000)
    let res
    try {
      res = await fetchImpl(url.toString(), {
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': 'RevinzaBotz-BuildAPK/1.0' }
      })
    } catch (e) {
      clearTimeout(timer)
      throw new Error(e.name === 'AbortError' ? 'Download zip dari URL timeout.' : `Gagal download zip dari URL: ${e.message}`)
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      clearTimeout(timer)
      if (hop === 5) throw new Error('URL kebanyakan redirect.')
      const next = parseZipUrl(new URL(res.headers.get('location'), url).toString())
      if (!next) throw new Error('Redirect URL tidak valid.')
      url = next
      continue
    }
    try {
      if (!res.ok) throw new Error(`Gagal download zip dari URL (HTTP ${res.status}).`)
      const declared = Number(res.headers.get('content-length') || 0)
      if (declared > maxBytes) {
        throw new Error(`Zip terlalu besar, maks ${Math.round(maxBytes / 1024 / 1024)} MB.`)
      }
      const chunks = []
      let total = 0
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.length
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new Error(`Zip terlalu besar, maks ${Math.round(maxBytes / 1024 / 1024)} MB.`)
          }
          chunks.push(Buffer.from(value))
        }
      } else {
        const buffer = Buffer.from(await res.arrayBuffer())
        if (buffer.length > maxBytes) {
          throw new Error(`Zip terlalu besar, maks ${Math.round(maxBytes / 1024 / 1024)} MB.`)
        }
        chunks.push(buffer)
      }
      const buffer = Buffer.concat(chunks)
      if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
        throw new Error('URL itu bukan file zip. Pakai link download langsung .zip, bukan halaman web.')
      }
      return buffer
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('URL kebanyakan redirect.')
}

// Argumen setelah perintah, mis. /buildapk https://.../project.zip
function argOf(msg) {
  const text = (msg.text || msg.caption || '').trim()
  const parts = text.split(/\s+/)
  return parts.slice(1).join(' ').trim()
}

// Dokumen zip dari pesan itu sendiri atau pesan yang di-reply.
function getDocument(msg) {
  if (msg.document) return msg.document
  if (msg.reply_to_message?.document) return msg.reply_to_message.document
  return null
}

function commandOf(msg) {
  const text = (msg.text || msg.caption || '').trim()
  const first = text.split(/\s+/)[0].toLowerCase()
  const [cmd, target] = first.split('@')
  if (target && botUsername && target !== botUsername.toLowerCase()) return ''
  return cmd // /buildapk@NamaBot -> /buildapk
}

async function handleBuildApk(msg) {
  const chatId = msg.chat.id
  const reply = text => sendText(chatId, text, msg.message_id)

  const owner = String(config.ownerId || '').trim()
  if (owner && String(msg.from?.id) !== owner) {
    return reply('Fitur build APK khusus owner.')
  }
  if (building.has(chatId)) return reply('Masih ada build berjalan di chat ini, tunggu selesai dulu.')

  const arg = argOf(msg)
  const zipUrl = arg ? parseZipUrl(arg.split(/\s+/)[0]) : null
  if (arg && !zipUrl) {
    return reply('URL tidak valid. Contoh: /buildapk https://contoh.com/project.zip')
  }
  const doc = zipUrl ? null : getDocument(msg)
  if (!zipUrl && !doc) {
    return reply(
      'Reply file zip project Flutter dengan /buildapk,\n' +
      `kirim zip-nya dengan caption /buildapk (maks ${mb(config.limits.maxZipBytes)} MB),\n` +
      'atau pakai link: /buildapk https://contoh.com/project.zip (maks 200 MB).'
    )
  }
  if (doc && !/\.zip$/i.test(doc.file_name || '')) return reply('File harus .zip project Flutter.')
  if (doc && doc.file_size && doc.file_size > config.limits.maxZipBytes) {
    return reply(
      `Zip terlalu besar, maks ${mb(config.limits.maxZipBytes)} MB (batas Bot API Telegram).\n` +
      (config.isLocalBotApi
        ? 'Kecilkan zip-nya dulu ya.'
        : 'Upload zip-nya ke hosting lalu pakai: /buildapk <url zip> (maks 200 MB), ' +
          'atau pakai Local Bot API Server (lihat README).')
    )
  }

  building.add(chatId)
  try {
    await reply(zipUrl ? 'Mengunduh zip dari URL (maks 200 MB) dan memeriksa...' : 'Mengunduh dan memeriksa zip...')
    const buffer = zipUrl ? await downloadUrlZip(zipUrl.toString()) : await downloadFile(doc.file_id)
    const limits = zipUrl ? { ...config.limits, maxZipBytes: URL_ZIP_MAX_BYTES } : config.limits
    const { appName, files } = validateFlutterZip(buffer, limits)
    const buildId = `${appName}-${Date.now().toString(36)}`

    const gh = new GitHub(config.github)
    await reply(`Project ${appName} valid (${files.length} file). Push ke GitHub...`)
    await gh.ensureWorkflow()
    const headSha = await gh.pushProject(buildId, files)

    await reply('Menjalankan GitHub Actions, build APK dimulai...')
    await gh.dispatchWorkflow(buildId)

    let lastStatus = ''
    const run = await gh.waitForRun(headSha, {
      timeoutMs: config.limits.buildTimeoutMs,
      pollMs: config.limits.pollIntervalMs,
      onStatus: r => {
        if (r.status !== lastStatus) {
          lastStatus = r.status
          if (r.status === 'in_progress') {
            reply(`Build berjalan...\n${r.html_url}`).catch(() => {})
          }
        }
      }
    })

    await reply('Build selesai, mengambil APK...')
    const artifactZip = await gh.downloadArtifact(run.id, buildId)
    const apk = extractApk(artifactZip)
    if (apk.content.length > config.limits.maxApkBytes) {
      return reply(`APK jadi tapi ukurannya ${mb(apk.content.length)} MB, lewat batas kirim Telegram ${mb(config.limits.maxApkBytes)} MB.\n${run.html_url}`)
    }
    await sendDocument(
      chatId,
      `${appName}-release.apk`,
      apk.content,
      `APK ${appName} selesai di-build.\n${run.html_url}`,
      msg.message_id
    )
  } catch (e) {
    console.error('[buildapk]', e)
    await reply(`Build gagal: ${e.message}`).catch(() => {})
  } finally {
    building.delete(chatId)
  }
}

async function handleMessage(msg) {
  if (!msg || !msg.chat) return
  const cmd = commandOf(msg)
  if (cmd === '/start' || cmd === '/help' || cmd === '/menu') {
    await sendText(
      msg.chat.id,
      `${config.botName} Build APK\n\n` +
      `/buildapk - reply zip project Flutter (maks ${mb(config.limits.maxZipBytes)} MB), APK dikirim balik (maks ${mb(config.limits.maxApkBytes)} MB)\n` +
      '/buildapk <url zip> - build dari link zip langsung (maks 200 MB)\n' +
      '/ping - cek bot hidup',
      msg.message_id
    )
  } else if (cmd === '/ping') {
    await sendText(msg.chat.id, 'Pong, bot hidup.', msg.message_id)
  } else if (cmd === '/buildapk') {
    await handleBuildApk(msg)
  }
}

async function main() {
  if (!config.telegramToken) throw new Error('TELEGRAM_TOKEN belum diisi. Buat bot di @BotFather lalu isi token di config.js / env.')
  if (!config.github.token) throw new Error('GITHUB_TOKEN belum diisi. Buat token GitHub lalu isi di config.js / env.')
  const me = await tg('getMe')
  botUsername = me.username || ''
  await tg('deleteWebhook', { drop_pending_updates: true }).catch(() => {})
  console.log(`${config.botName} (Telegram @${me.username}) terhubung via ${config.isLocalBotApi ? 'Local Bot API Server' : 'cloud'} ${BOT_API_URL}.`)
  let offset = 0
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] })
      for (const update of updates) {
        offset = update.update_id + 1
        handleMessage(update.message).catch(e => console.error('[handler]', e))
      }
    } catch (e) {
      console.error('[polling]', e.message)
      await new Promise(r => setTimeout(r, 3000))
    }
  }
}

if (require.main === module) {
  main().catch(e => {
    console.error('Error:', e.message)
    process.exit(1)
  })
}

module.exports = { commandOf, argOf, parseZipUrl, downloadUrlZip, downloadFile, URL_ZIP_MAX_BYTES, BOT_API_URL, getDocument, handleMessage, handleBuildApk, _setBotUsername: u => { botUsername = u } }
