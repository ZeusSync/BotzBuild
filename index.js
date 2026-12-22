const config = require('./config')
const { validateFlutterZip, extractApk } = require('./lib/validate')
const { GitHub } = require('./lib/github')

let botUsername = ''

const API = `https://api.telegram.org/bot${config.telegramToken}`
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

async function downloadFile(fileId) {
  const file = await tg('getFile', { file_id: fileId })
  if (!file.file_path) throw new Error('File terlalu besar untuk Bot API Telegram (maks 20 MB).')
  const url = `https://api.telegram.org/file/bot${config.telegramToken}/${file.file_path}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Gagal download file dari Telegram (${res.status}).`)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length > config.limits.maxZipBytes) throw new Error('Zip terlalu besar, maks 20 MB.')
  return buffer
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

  const doc = getDocument(msg)
  if (!doc) {
    return reply(
      'Reply file zip project Flutter dengan /buildapk\n' +
      'atau kirim zip-nya dengan caption /buildapk.'
    )
  }
  if (!/\.zip$/i.test(doc.file_name || '')) return reply('File harus .zip project Flutter.')
  if (doc.file_size && doc.file_size > config.limits.maxZipBytes) {
    return reply(`Zip terlalu besar, maks ${Math.round(config.limits.maxZipBytes / 1024 / 1024)} MB (batas Bot API Telegram).`)
  }

  building.add(chatId)
  try {
    await reply('Mengunduh dan memeriksa zip...')
    const buffer = await downloadFile(doc.file_id)
    const { appName, files } = validateFlutterZip(buffer, config.limits)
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
    if (apk.content.length > 50 * 1024 * 1024) {
      return reply(`APK jadi tapi ukurannya ${Math.round(apk.content.length / 1024 / 1024)} MB, lewat batas kirim Telegram 50 MB.\n${run.html_url}`)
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
      '/buildapk - reply zip project Flutter, APK dikirim balik\n' +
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
  console.log(`${config.botName} (Telegram @${me.username}) terhubung.`)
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

module.exports = { commandOf, getDocument, handleMessage, handleBuildApk, _setBotUsername: u => { botUsername = u } }
