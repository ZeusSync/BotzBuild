const AdmZip = require('adm-zip')

const SKIP_DIRS = ['.git/', 'build/', '.dart_tool/', '.idea/', 'node_modules/', '__MACOSX/']
const SKIP_FILES = ['local.properties']

function isSafePath(name) {
  return name && !name.startsWith('/') && !name.split('/').includes('..')
}

// Validasi zip project Flutter, kembalikan daftar file siap push.
// pubspec.yaml boleh di root zip atau di dalam satu folder pembungkus.
function validateFlutterZip(buffer, limits = {}) {
  const maxZipBytes = limits.maxZipBytes || 60 * 1024 * 1024
  const maxFiles = limits.maxFiles || 3000
  if (!buffer || !buffer.length) throw new Error('File zip kosong.')
  if (buffer.length > maxZipBytes) {
    throw new Error(`Zip terlalu besar, maks ${Math.round(maxZipBytes / 1024 / 1024)} MB.`)
  }

  let zip
  try {
    zip = new AdmZip(buffer)
  } catch {
    throw new Error('File bukan zip yang valid.')
  }

  const entries = zip.getEntries().filter(e => !e.isDirectory && !e.entryName.startsWith('__MACOSX/'))
  for (const e of entries) e.entryName = e.entryName.replace(/\\/g, '/')
  const totalUncompressed = entries.reduce((n, e) => n + (e.header.size || 0), 0)
  if (totalUncompressed > 300 * 1024 * 1024) throw new Error('Isi zip terlalu besar setelah dibuka, maks 300 MB.')
  if (!entries.length) throw new Error('Zip tidak berisi file.')
  if (entries.length > maxFiles) throw new Error(`File terlalu banyak, maks ${maxFiles}.`)
  for (const e of entries) {
    if (!isSafePath(e.entryName)) throw new Error(`Path tidak aman di zip: ${e.entryName}`)
  }

  const names = entries.map(e => e.entryName)
  let prefix = ''
  if (!names.includes('pubspec.yaml')) {
    const nested = names.find(n => /^[^/]+\/pubspec\.yaml$/.test(n))
    if (!nested) {
      throw new Error('pubspec.yaml tidak ditemukan. Zip harus berisi project Flutter.')
    }
    prefix = nested.slice(0, nested.indexOf('/') + 1)
  }
  if (!names.some(n => n.startsWith(prefix + 'android/'))) {
    throw new Error('Folder android/ tidak ditemukan, ini bukan project Flutter Android.')
  }
  if (!names.some(n => n.startsWith(prefix + 'lib/') && n.endsWith('.dart'))) {
    throw new Error('Folder lib/ berisi file .dart tidak ditemukan.')
  }

  const pubspecEntry = entries.find(e => e.entryName === prefix + 'pubspec.yaml')
  const pubspec = pubspecEntry.getData().toString('utf8')
  const nameMatch = pubspec.match(/^name:\s*['\"]?([A-Za-z0-9_-]+)/m)
  const appName = (nameMatch ? nameMatch[1] : 'app').replace(/[^A-Za-z0-9_-]/g, '-')

  const files = []
  for (const e of entries) {
    if (prefix && !e.entryName.startsWith(prefix)) continue
    const rel = e.entryName.slice(prefix.length)
    if (SKIP_DIRS.some(d => rel.startsWith(d) || rel.includes('/' + d))) continue
    if (SKIP_FILES.includes(rel.split('/').pop())) continue
    const existing = files.findIndex(f => f.path === rel)
    const item = { path: rel, content: e.getData() }
    if (existing >= 0) files[existing] = item; else files.push(item)
  }
  if (!files.length) throw new Error('Tidak ada file project yang bisa di-build.')

  return { appName, files }
}

// Ambil file .apk dari zip artifact GitHub Actions.
function extractApk(buffer) {
  const zip = new AdmZip(buffer)
  const entry = zip.getEntries().find(e => !e.isDirectory && e.entryName.endsWith('.apk'))
  if (!entry) throw new Error('APK tidak ditemukan di artifact.')
  return { fileName: entry.entryName.split('/').pop(), content: entry.getData() }
}

module.exports = { validateFlutterZip, extractApk, isSafePath }
