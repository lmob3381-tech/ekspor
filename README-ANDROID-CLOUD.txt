LeleMotion Android + Cloud Export source snapshot

This archive includes the Android/shared source and the runtime assets restored for a complete
Android asset set: help content, fonts, emoji, and effect thumbnails are present. Desktop,
web, emulator, build output, caches, and third-party submodule contents are not included.

The Android project still depends on the native third-party submodules and Android SDK/NDK/Skia
build prerequisites. For a reproducible full build, clone the public source repository with
its submodules as described by .gitmodules.

Cloud token safety:
- No PAT is included in this archive.
- The app asks for a GitHub token on first launch and encrypts it with Android Keystore.
- The encrypted token is kept in app-private, non-backup storage; clearing app data or uninstalling
  removes the saved token. Never put a PAT in source files or build configuration.

Android target: compat32 / armeabi-v7a; minSdk 26 (Android 8.0+).
Cloud export workflow: .github/workflows/cloud-export.yml
