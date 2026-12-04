# Android Build & Media3 Verification Guide (`com.sdxbyte.cinema`)

The Google AI Studio Linux container does not include the JDK 21 / Android SDK toolchain, so Android builds run either locally with Android Studio or automatically via GitHub Actions (`.github/workflows/ci.yml`).

1. Build web assets and sync Capacitor:
   ```bash
   npm run build
   npx cap sync android
   ```
2. Set release signing environment variables (never commit keystores to Git):
   - `CINEMA_KEYSTORE_PATH`
   - `CINEMA_KEYSTORE_PASSWORD`
   - `CINEMA_KEY_ALIAS`
   - `CINEMA_KEY_PASSWORD`
3. Compile the APK inside `apps/mobile/android` (optional dynamic version overrides match CI):
   ```bash
   ./gradlew assembleRelease -PcinemaVersionCode=28 -PcinemaVersionName=1.0.28
   ```
   GitHub Actions uploads `cinema-universal.apk` alongside `cinema-universal.apk.sha256` on every passing `main` build.
4. Internal Downloads & Updater Architecture:
   - **Fast Offline Downloads (`CinemaFastDownloader.kt` & `CinemaDownloadService.kt`)**: Progressive `.mp4`/`.mkv`/`.webm` downloads run across up to 6 concurrent HTTP Range workers into `filesDir/cinema_offline_fast` with segment resume recovery and SHA-256 validation; HLS/DASH streams cache inside `filesDir/cinema_offline_media`. All files remain private to the APK and persist across app updates.
   - **In-App GitHub Updater (`CinemaUpdater.kt`)**: Queries `https://api.github.com/repos/sdxbyte/Cinema/releases/latest` (zero embedded tokens), downloads the APK inside `filesDir/cinema_updates`, verifies SHA-256 digest and signing-certificate match for `com.sdxbyte.cinema`, and triggers Android `FileProvider` package installation.
5. Verify offline acceptance criteria on an Android device/emulator:
   - Download a title from `Details` or `Downloads` and observe live MB/s + ETA progress, pause/resume, and completion.
   - Enable Airplane Mode, force-close the app, relaunch, and play the downloaded title from `Downloads` via `CinemaPlayerActivity`.
