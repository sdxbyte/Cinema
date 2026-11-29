# Android Build & Media3 Verification Guide (`com.sdxbyte.cinema`)

The Google AI Studio Linux container does not include JDK 17, Gradle, or the Android SDK. Build and test the Android APK locally or via GitHub Actions:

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
3. Compile the release APK inside `apps/mobile/android`:
   ```bash
   ./gradlew assembleRelease
   ```
4. Verify offline acceptance criteria on an Android device/emulator:
   - Sign in with an invited account.
   - Download a public-domain/personal title via `CinemaDownloadService`.
   - Enable Airplane Mode, force-close the app, relaunch, and play the downloaded title via `CinemaPlayerActivity`.
