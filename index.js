const fs = require('fs')
const path = require('path')
const AdmZip = require('adm-zip')
const config = require('./config')
const { validateFlutterZip, extractApk } = require('./lib/validate')

// Kelas GitHub ditempel langsung di index.js (bukan require ./lib/github):
// start.js di pak jordi hanya menarik index.js terbaru tiap start, jadi
// lib/github.js di server bisa basi/beda export dan bikin error
// "GitHub is not a constructor". Dengan ditempel, index.js selalu utuh.
// Workflow ditempel di sini supaya bot tetap jalan walau folder .github
// tidak ada di server (pak jordi hanya menarik index.js tiap start).
const WORKFLOW_YAML = "name: Build APK RevinzaBotz\n\non:\n  workflow_dispatch:\n    inputs:\n      build_id:\n        description: ID build dari bot\n        required: true\n      project_path:\n        description: Folder build di repo (berisi project.zip.part*)\n        required: true\n\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          sparse-checkout: ${{ inputs.project_path }}\n\n      - name: Ekstrak project zip\n        run: |\n          set -e\n          BUILD_DIR=\"${{ inputs.project_path }}\"\n          mkdir -p \"$BUILD_DIR/project\"\n          if ls \"$BUILD_DIR\"/project.zip.part* >/dev/null 2>&1; then\n            cat \"$BUILD_DIR\"/project.zip.part* > /tmp/project.zip\n            unzip -q -o /tmp/project.zip -d \"$BUILD_DIR/project\"\n          elif [ -f \"$BUILD_DIR/project.zip\" ]; then\n            unzip -q -o \"$BUILD_DIR/project.zip\" -d \"$BUILD_DIR/project\"\n          elif [ -f \"$BUILD_DIR/pubspec.yaml\" ]; then\n            rsync -a --exclude project \"$BUILD_DIR/\" \"$BUILD_DIR/project/\"\n          else\n            echo \"project.zip.part* tidak ditemukan di $BUILD_DIR\" >&2\n            exit 1\n          fi\n          if [ ! -f \"$BUILD_DIR/project/pubspec.yaml\" ]; then\n            INNER=$(find \"$BUILD_DIR/project\" -maxdepth 2 -name pubspec.yaml | head -n 1)\n            test -n \"$INNER\"\n            INNER_DIR=$(dirname \"$INNER\")\n            rsync -a --exclude \"$(basename \"$INNER_DIR\")\" \"$INNER_DIR/\" \"$BUILD_DIR/project/\"\n          fi\n          test -f \"$BUILD_DIR/project/pubspec.yaml\"\n\n      - uses: actions/setup-java@v4\n        with:\n          distribution: temurin\n          java-version: '17'\n\n      - uses: subosito/flutter-action@v2\n        with:\n          channel: stable\n          cache: true\n\n      - name: Flutter pub get\n        working-directory: ${{ inputs.project_path }}/project\n        run: |\n          chmod +x android/gradlew || true\n          flutter pub get\n\n      - name: Build APK release\n        working-directory: ${{ inputs.project_path }}/project\n        run: flutter build apk --release\n\n      - name: Upload APK\n        uses: actions/upload-artifact@v4\n        with:\n          name: apk-${{ inputs.build_id }}\n          path: ${{ inputs.project_path }}/project/build/app/outputs/flutter-apk/app-release.apk\n          if-no-files-found: error\n"

// Workflow yang sudah dipastikan ada di repo, supaya build berikutnya
// tidak perlu cek lagi (hemat API call).
const ensuredWorkflows = new Set()

class GitHub {
  constructor({ token, owner, repo, branch, workflowFile, fetchImpl, sleepImpl, minMutatingGapMs, maxRetries, zipChunkBytes }) {
    if (!token) throw new Error('GITHUB_TOKEN belum diisi di config/env.')
    this.token = token
    this.owner = owner
    this.repo = repo
    this.branch = branch || 'main'
    this.workflowFile = workflowFile || 'build-apk.yml'
    this.base = `https://api.github.com/repos/${owner}/${repo}`
    this.fetchImpl = fetchImpl || fetch
    this.sleep = sleepImpl || (ms => new Promise(r => setTimeout(r, ms)))
    // Jeda antar request yang membuat konten. Secondary rate limit GitHub
    // kena bila >80 request pembuat konten per menit atau banyak request
    // bersamaan, jadi semua mutasi dibuat sekuensial berjeda >=1 detik.
    this.minMutatingGapMs = minMutatingGapMs == null ? 1000 : minMutatingGapMs
    this.maxRetries = maxRetries == null ? 3 : maxRetries
    // Zip project dipecah per 32 MB supaya satu blob tidak kegedean
    // (batas file GitHub 100 MB, base64 membengkak 33%).
    this.zipChunkBytes = zipChunkBytes || 32 * 1024 * 1024
    this._lastMutatingAt = 0
  }

  async _pace(method) {
    if (!method || method === 'GET') return
    const wait = this._lastMutatingAt + this.minMutatingGapMs - Date.now()
    if (wait > 0) await this.sleep(wait)
    this._lastMutatingAt = Date.now()
  }

  // Berapa lama harus menunggu sebelum retry, dari header GitHub.
  _retryWaitMs(res, message, attempt, isRateLimit) {
    const retryAfter = Number(res.headers.get('retry-after'))
    if (retryAfter > 0) return Math.min(retryAfter, 120) * 1000
    const reset = Number(res.headers.get('x-ratelimit-reset'))
    if (isRateLimit && reset > 0) {
      const ms = reset * 1000 - Date.now()
      if (ms > 0) return Math.min(ms, 120000)
    }
    const backoff = isRateLimit ? [15000, 30000, 60000] : [2000, 5000, 10000]
    return backoff[Math.min(attempt, backoff.length - 1)]
  }

  async api(urlPath, options = {}) {
    const method = options.method || 'GET'
    const { raw, noNetworkRetry, ...fetchOptions } = options
    for (let attempt = 0; ; attempt++) {
      await this._pace(method)
      let res
      try {
        res = await this.fetchImpl(urlPath.startsWith('http') ? urlPath : this.base + urlPath, {
          ...fetchOptions,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {})
          }
        })
      } catch (e) {
        // Error jaringan: retry terbatas, kecuali caller melarang
        // (dispatch workflow, supaya tidak dobel jalan).
        if (noNetworkRetry || attempt >= this.maxRetries) throw e
        await this.sleep([2000, 5000, 10000][Math.min(attempt, 2)])
        continue
      }
      if (raw) {
        if (res.ok) return Buffer.from(await res.arrayBuffer())
      } else if (res.ok) {
        const text = await res.text()
        try { return text ? JSON.parse(text) : null } catch { return null }
      }
      const text = await res.text().catch(() => '')
      let data = null
      try { data = text ? JSON.parse(text) : null } catch { data = null }
      const message = (data && data.message) || text.slice(0, 200)
      const isRateLimit = res.status === 429 ||
        (res.status === 403 && (res.headers.get('retry-after') ||
          res.headers.get('x-ratelimit-remaining') === '0' ||
          /rate limit/i.test(message)))
      const retryable = isRateLimit || res.status >= 500
      if (!retryable || attempt >= this.maxRetries) {
        const err = new Error(isRateLimit
          ? `GitHub ${res.status} kena rate limit, sudah dicoba ulang ${attempt} kali. Tunggu beberapa menit lalu /buildapk lagi. (${message})`
          : `GitHub ${res.status}: ${message}`)
        err.status = res.status
        throw err
      }
      await this.sleep(this._retryWaitMs(res, message, attempt, isRateLimit))
    }
  }

  // Pastikan workflow build ada di repo, buat/update bila perlu.
  async ensureWorkflow() {
    const cacheKey = `${this.owner}/${this.repo}@${this.branch}/${this.workflowFile}`
    if (ensuredWorkflows.has(cacheKey)) return
    const localPath = path.join(__dirname, '.github', 'workflows', this.workflowFile)
    const content = fs.existsSync(localPath) ? fs.readFileSync(localPath) : Buffer.from(WORKFLOW_YAML)
    const repoPath = `.github/workflows/${this.workflowFile}`
    let sha
    try {
      const existing = await this.api(`/contents/${repoPath}?ref=${this.branch}`)
      if (Buffer.from(existing.content, 'base64').equals(content)) {
        ensuredWorkflows.add(cacheKey)
        return
      }
      sha = existing.sha
    } catch (e) {
      if (e.status !== 404) throw e
    }
    await this.api(`/contents/${repoPath}`, {
      method: 'PUT',
      body: JSON.stringify({
        message: 'chore: workflow build APK RevinzaBotz',
        content: content.toString('base64'),
        branch: this.branch,
        ...(sha ? { sha } : {})
      })
    })
    ensuredWorkflows.add(cacheKey)
  }

  // Push project sebagai SATU zip (dipecah per 32 MB bila besar) ke
  // builds/<buildId>/project.zip.part000 dst dalam satu commit, lalu
  // workflow yang mengekstraknya. Cara lama membuat satu blob per file
  // (205 file = 205 POST bersamaan) dan kena secondary rate limit.
  // Cara ini totalnya ~6 API call berapa pun jumlah file-nya.
  async pushProject(buildId, files) {
    const zip = new AdmZip()
    for (const file of files) zip.addFile(file.path, file.content)
    const zipBuffer = zip.toBuffer()

    const ref = await this.api(`/git/ref/heads/${this.branch}`)
    const headSha = ref.object.sha
    const headCommit = await this.api(`/git/commits/${headSha}`)

    const tree = []
    const parts = Math.max(1, Math.ceil(zipBuffer.length / this.zipChunkBytes))
    for (let i = 0; i < parts; i++) {
      const chunk = zipBuffer.subarray(i * this.zipChunkBytes, (i + 1) * this.zipChunkBytes)
      const blob = await this.api('/git/blobs', {
        method: 'POST',
        body: JSON.stringify({ content: chunk.toString('base64'), encoding: 'base64' })
      })
      tree.push({
        path: `builds/${buildId}/project.zip.part${String(i).padStart(3, '0')}`,
        mode: '100644',
        type: 'blob',
        sha: blob.sha
      })
    }

    const newTree = await this.api('/git/trees', {
      method: 'POST',
      body: JSON.stringify({ base_tree: headCommit.tree.sha, tree })
    })
    const commit = await this.api('/git/commits', {
      method: 'POST',
      body: JSON.stringify({
        message: `build: project ${buildId} dari RevinzaBotz`,
        tree: newTree.sha,
        parents: [headSha]
      })
    })
    await this.api(`/git/refs/heads/${this.branch}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha })
    })
    return commit.sha
  }

  async dispatchWorkflow(buildId) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.api(`/actions/workflows/${this.workflowFile}/dispatches`, {
          method: 'POST',
          noNetworkRetry: true,
          body: JSON.stringify({
            ref: this.branch,
            inputs: { build_id: buildId, project_path: `builds/${buildId}` }
          })
        })
        return
      } catch (e) {
        // Workflow yang baru dibuat kadang belum terdaftar beberapa detik.
        if (![404, 422].includes(e.status) || attempt >= 5) throw e
        await this.sleep(3000)
      }
    }
  }

  // Polling run workflow sampai selesai, kembalikan run-nya.
  async waitForRun(headSha, { timeoutMs, pollMs, onStatus } = {}) {
    const deadline = Date.now() + (timeoutMs || 30 * 60 * 1000)
    while (Date.now() < deadline) {
      const data = await this.api(
        `/actions/workflows/${this.workflowFile}/runs?branch=${this.branch}&per_page=10`
      )
      const run = (data.workflow_runs || []).find(r => r.head_sha === headSha && r.event === 'workflow_dispatch')
      if (run) {
        if (onStatus) onStatus(run)
        if (run.status === 'completed') {
          if (run.conclusion !== 'success') {
            throw new Error(
              `Build gagal (${run.conclusion}). Cek log: ${run.html_url}`
            )
          }
          return run
        }
      }
      await this.sleep(pollMs || 10000)
    }
    throw new Error('Build timeout, cek tab Actions di repo GitHub.')
  }

  async downloadArtifact(runId, buildId) {
    const data = await this.api(`/actions/runs/${runId}/artifacts`)
    const artifact = (data.artifacts || []).find(a => a.name === `apk-${buildId}`)
    if (!artifact) throw new Error('Artifact APK tidak ditemukan.')
    // Ikuti redirect manual tanpa meneruskan Authorization ke host signed URL.
    const res = await this.fetchImpl(artifact.archive_download_url, {
      redirect: 'manual',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json' }
    })
    const location = res.headers.get('location')
    if (location) {
      const file = await this.fetchImpl(location)
      if (!file.ok) throw new Error(`Download artifact gagal (${file.status}).`)
      return Buffer.from(await file.arrayBuffer())
    }
    if (!res.ok) throw new Error(`Download artifact gagal (${res.status}).`)
    return Buffer.from(await res.arrayBuffer())
  }
}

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

module.exports = { GitHub, WORKFLOW_YAML, commandOf, argOf, parseZipUrl, downloadUrlZip, downloadFile, URL_ZIP_MAX_BYTES, BOT_API_URL, getDocument, handleMessage, handleBuildApk, _setBotUsername: u => { botUsername = u } }
