# RevinzaBotz Build APK (Telegram)

Bot Telegram untuk build APK Flutter: kirim zip project Flutter, bot push ke
repo GitHub `ZeusSync/build-apk`, GitHub Actions build `flutter build apk
--release`, APK dikirim balik ke chat.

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
- `/buildapk` — reply/kirim zip project Flutter (maks 20 MB)
- `/buildapk <url zip>` — build dari link download zip langsung (maks 200 MB)

## Catatan

- Zip harus berisi `pubspec.yaml`, folder `android/`, dan `lib/*.dart`
  (boleh di dalam satu folder pembungkus).
- Batas Bot API Telegram: download zip dari chat maks 20 MB, kirim APK maks
  50 MB. Zip lebih besar dari 20 MB upload dulu ke hosting/file sharing yang
  punya link download langsung, lalu pakai `/buildapk <url zip>` (maks
  200 MB). Link halaman web (bukan file zip langsung) akan ditolak.
- APK hasil build ditandatangani kunci debug (standar Flutter release tanpa
  keystore sendiri), cukup untuk tes/install langsung.
- Satu build per chat; build lain menunggu giliran chat masing-masing.
