# RevinzaBotz Build APK (Telegram)

Bot Telegram untuk build APK Flutter: kirim zip project Flutter, bot push ke
repo GitHub `ZeusSync/build-apk`, GitHub Actions build `flutter build apk
--release`, APK dikirim balik ke chat. Project di-push sebagai satu zip
(`builds/<build-id>/project.zip.part000`, dipecah per 32 MB bila besar) lalu
diekstrak workflow, supaya jumlah API call GitHub tetap kecil dan tidak kena
secondary rate limit walau project berisi ratusan file.

## Cara pakai

1. **Buat bot di BotFather**
   - Chat [@BotFather](https://t.me/BotFather) → `/newbot`
   - Isi nama bot dan username (harus diakhiri `bot`)
   - Salin token yang diberikan BotFather
2. **Siapkan repo GitHub** `ZeusSync/build-apk` (branch `main` harus sudah ada
   isi, misalnya README). Workflow `.github/workflows/build-apk.yml` akan
   dibuat otomatis oleh bot saat build pertama, atau push manual dari folder
   ini.
3. **Buat token GitHub**: Settings → Developer settings → Personal access
   tokens → Fine-grained, repository access hanya `ZeusSync/build-apk`,
   permissions Contents + Actions + Workflows = Read and write.
4. **Isi konfigurasi** di `config.js` atau environment variable:
   - `TELEGRAM_TOKEN` — token dari BotFather
   - `GITHUB_TOKEN` — token GitHub di atas
   - `OWNER_ID` — ID Telegram kamu (cek lewat @userinfobot), kosong = semua boleh
   - `TELEGRAM_API_URL` — alamat Bot API, default `https://api.telegram.org`
     (cloud: zip maks 20 MB, APK maks 50 MB). Isi alamat Local Bot API
     Server sendiri untuk zip/APK maks 200 MB, lihat bagian di bawah
5. **Jalankan**

   ```bash
   npm install
   npm start
   ```

6. **Build**: kirim zip project Flutter ke bot dengan caption `/buildapk`,
   reply zip-nya dengan `/buildapk`, atau pakai link zip langsung:
   `/buildapk https://contoh.com/project.zip`.

## Perintah

- `/start` — menu
- `/ping` — cek bot hidup
- `/buildapk` — reply/kirim zip project Flutter (maks 20 MB cloud, 200 MB Local Bot API Server)
- `/buildapk <url zip>` — build dari link download zip langsung (maks 200 MB)

## Catatan

- Zip harus berisi `pubspec.yaml`, folder `android/`, dan `lib/*.dart`
  (boleh di dalam satu folder pembungkus).
- Batas Bot API cloud Telegram: download zip dari chat maks 20 MB, kirim APK
  maks 50 MB. Zip lebih besar upload dulu ke hosting/file sharing yang punya
  link download langsung, lalu pakai `/buildapk <url zip>` (maks 200 MB),
  atau jalankan Local Bot API Server sendiri (di bawah) supaya kirim zip
  langsung dari chat bisa sampai 200 MB dan APK balik juga sampai 200 MB.
  Link halaman web (bukan file zip langsung) akan ditolak.
- APK hasil build ditandatangani kunci debug (standar Flutter release tanpa
  keystore sendiri), cukup untuk tes/install langsung.
- Satu build per chat; build lain menunggu giliran chat masing-masing.

## Local Bot API Server (zip/APK sampai 200 MB)

Bot API cloud membatasi download file 20 MB dan kirim dokumen 50 MB. Kalau
menjalankan [Local Bot API Server](https://github.com/tdlib/telegram-bot-api)
sendiri, bot ini otomatis menaikkan batasnya: zip dari chat maks 200 MB,
kirim APK maks 200 MB.

Syarat: server yang bisa menjalankan proses kedua (VPS/Docker). Panel bot
satu proses biasanya tidak cukup, karena `telegram-bot-api` harus jalan
terus di samping bot ini.

1. **Ambil `api_id` dan `api_hash`** di https://my.telegram.org/apps
   (login nomor Telegram kamu, buat aplikasi, salin `api_id` + `api_hash`).
2. **Jalankan servernya**, pilih salah satu:

   Docker:

   ```bash
   docker run -d --name telegram-bot-api --restart unless-stopped \
     -p 127.0.0.1:8081:8081 \
     -v telegram-bot-api-data:/var/lib/telegram-bot-api \
     -e TELEGRAM_API_ID=<api_id> \
     -e TELEGRAM_API_HASH=<api_hash> \
     -e TELEGRAM_LOCAL=1 \
     aiogram/telegram-bot-api:latest
   ```

   Binary (build dari https://github.com/tdlib/telegram-bot-api):

   ```bash
   telegram-bot-api --api-id=<api_id> --api-hash=<api_hash> --local --http-port=8081
   ```

   `--local` wajib supaya batas file besar kebuka. Jangan expose port 8081
   ke internet publik, cukup `127.0.0.1`/jaringan lokal saja.
3. **Log out bot dari cloud dulu** (sekali saja, sebelum pindah). Ganti
   `<TOKEN>` dengan token BotFather kamu:

   ```bash
   curl https://api.telegram.org/bot<TOKEN>/logOut
   ```

   Tanpa ini update bisa nyangkut di server cloud.
4. **Arahkan bot ke server lokal**, lalu restart bot:

   ```bash
   TELEGRAM_API_URL=http://127.0.0.1:8081 npm start
   ```

   Kalau bot dan `telegram-bot-api` beda container/mesin, sesuaikan host-nya
   (mis. nama service Docker). Mode `--local` mengembalikan path file absolut,
   jadi paling aman bot dan server lokal jalan di mesin/volume yang sama;
   bot ini sudah menangani path absolut itu.
5. **Balik ke cloud**: panggil `logOut` ke server lokal
   (`curl http://127.0.0.1:8081/bot<TOKEN>/logOut`), hapus
   `TELEGRAM_API_URL`, restart bot.
