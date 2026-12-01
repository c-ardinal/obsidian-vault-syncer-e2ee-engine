# Vault Syncer E2EE Engine

[ [🇺🇸 English](README.md) | [🇯🇵 日本語](README_ja.md) ]

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

An external End-to-End Encryption engine for [Vault Syncer](https://github.com/c-ardinal/obsidian-vault-syncer).
When installed, the contents of your vault files are encrypted on your device before upload and decrypted locally after download.
Your cloud provider cannot read file contents. File and folder names, sizes and modification times are **not** encrypted: see [What is and isn't protected](#-what-is-and-isnt-protected).

---

## ✨ Features

- **AES-256-GCM Encryption**:
    - Industry-standard authenticated encryption for all vault files
- **Password-protected Master Key**:
    - Files are encrypted with a random 256-bit master key. Your password protects that key through PBKDF2-HMAC-SHA512 (210,000 iterations, random salt)
- **Random IV per File**:
    - Each encryption operation uses a unique initialization vector, preventing ciphertext pattern analysis
- **Password Strength Checker**:
    - Strength indicator for new passwords (a simple built-in rating). A new password needs at least 12 characters and must not be rated "Weak"
- **Auto-Unlock**:
    - Off by default. When turned on, a value derived from your password is stored in Obsidian's SecretStorage, so anyone with access to the device can open the vault
- **Transparent Integration**:
    - Vault Syncer's smart sync (3-way merge, conflict detection, revision history) works seamlessly with encrypted data
- **One-Click Migration**:
    - Setup wizard handles encryption of existing vault data with integrity verification

---

## ⌨️ Settings page and commands

Once the E2EE Engine is installed, Vault Syncer's **Settings → Add-ons** lists a **Security (E2EE)** page (Vault Syncer 0.19 and later). It shows the encryption status and only the operations that apply right now (start, unlock, change password, recovery code, recover, other ways to open the vault, stop), plus the auto-unlock option.

The same operations are also commands in Obsidian's command palette (command ids are unchanged, so existing hotkeys keep working):

| Command                                | Description                                 |
| -------------------------------------- | ------------------------------------------- |
| E2EE: Start Vault Encryption           | Initialize E2EE on a non-encrypted vault    |
| E2EE: Unlock Vault                     | Unlock a locked vault with your password    |
| E2EE: Change Encryption Password       | Re-wrap master key with a new password (asks for the current one) |
| E2EE: Show Recovery Code               | Display the recovery code and key fingerprint after the password is entered again |
| E2EE: Recover Vault with Recovery Code | Restore vault access using a recovery code (checked against the vault's files first) |
| E2EE: Other Ways to Open the Vault     | Every way back when the password is unknown or unlocking does not work |
| E2EE: Stop Vault Encryption            | Turn the cloud vault back into plain files (asks for the current password) |

---

## 📜 Terms

Installing the Engine means you agree to the [Additional Terms of Use](TERMS.md), an addendum to the [Vault Syncer Terms of Service](https://obsidian-vault-sync.pages.dev/tos/) covering your own responsibility, laws on encryption software, and the limits of the protection.

---

## 🚀 Installation

Note: Encryption can be stopped later with **Stop encryption** on the add-on's page (see [Stopping encryption](#stopping-encryption)).

### From Vault Syncer settings (recommended, works on mobile)

1. In Vault Syncer's settings, tap **Install add-on...** under "Add-ons" (or run `Vault Syncer: Show add-on install` from the command palette)
2. Tap **Open download page** and download `vault-syncer-e2ee-engine.zip` from the latest release
    - The zip contains the engine and its [Additional Terms of Use](TERMS.md). Only the latest version can be used; Vault Syncer rejects other versions.
3. Tap **Choose file** and pick the downloaded zip. Vault Syncer verifies it and shows the Additional Terms
4. Read and agree to the terms, then tap **Install**. The engine is activated without a restart
5. Open **Add-ons → Security (E2EE)** in Vault Syncer's settings and tap **Start** next to "Start encryption" (or run `E2EE: Start Vault Encryption` from the command palette), then follow the setup wizard

On a device whose vault is already encrypted from another device, the install dialog opens by itself and then asks for the password.

### Manual copy (advanced)

1. Download the latest `e2ee-engine.js` from the [Releases page](https://github.com/c-ardinal/obsidian-vault-syncer-e2ee-engine/releases)
2. Place it in your Vault Syncer plugin directory:
    ```
    <Your Vault>/.obsidian/plugins/cardinal-vault-syncer/e2ee-engine.js
    ```
3. Restart Obsidian, then start encryption from **Add-ons → Security (E2EE)** in Vault Syncer's settings (or the command palette)

Installing by hand also means you agree to the [Additional Terms of Use](TERMS.md).

### From Source

1. Install dependencies:

    ```bash
    npm install
    ```

2. Build the engine:

    ```bash
    npm run build
    ```

3. Copy `dist/e2ee-engine.js` to your plugin directory:
    ```
    <Your Vault>/.obsidian/plugins/cardinal-vault-syncer/e2ee-engine.js
    ```

`npm run build` also writes `dist/vault-syncer-e2ee-engine.zip`, the add-on package Vault Syncer imports (`addon.json` manifest, engine, terms), and prints the SHA-256 hash Vault Syncer pins for each file. Changing the engine, the version or either `TERMS` file needs a Vault Syncer release with the new hashes.

---

## 🔒 Security Architecture

### Vault Lock

The `vault-lock.vault` file is stored alongside your encrypted vault and contains:

- The master key, encrypted with a key derived from your password
- The PBKDF2 salt

The whole file is itself encrypted with a second key from the same derivation, so it reveals nothing without the password.

This file is required to unlock the vault. Without it and your password, data cannot be decrypted.
The file is not stored locally — it is located on cloud storage at:

```
  <Your Vault>/.obsidian/plugins/cardinal-vault-syncer/data/remote/vault-lock.vault
```

### 🛡 What is and isn't protected

- **Encrypted**: the contents of every synced file, and Vault Syncer's index (file list and hashes).
- **Not encrypted**: file and folder names and paths, file sizes (approximately), modification times, the number of files, and when they change. Do not put secrets in file names.
- **Tampering**: changes to encrypted contents are detected. For large files, chunks that were reordered, dropped or taken from another file are detected too. For other files, someone who can write to your cloud storage could swap the encrypted contents of two files, or put back an older version, without it being detected.
- **Changing the password does not change the master key.** Anyone who already has the old password together with an older copy of `vault-lock.vault` (cloud version history keeps it for about 30 days on Google Drive), or who has the recovery code, can still decrypt. The recovery code *is* the master key and never expires. If you think either leaked, [stop encryption](#stopping-encryption) and start it again, so that a new master key is used.
- **Weak passwords**: anyone holding `vault-lock.vault` can test password guesses offline. PBKDF2 slows each guess, but a short or common password still falls quickly. Use a long passphrase.

---

## 🔧 Technical Details

| Property       | Value                                                                |
| -------------- | -------------------------------------------------------------------- |
| Format         | CommonJS (CJS)                                                       |
| Encryption     | AES-256-GCM via Web Crypto API                                       |
| Master Key     | Random AES-256 key, wrapped with AES-GCM                             |
| Key Derivation | PBKDF2-HMAC-SHA512, 210,000 iterations, 16-byte random salt          |
| IV Size        | 12 bytes (random per operation)                                      |
| Large Files    | Chunked format (VSC3): each chunk bound to its file and position     |
| Loader         | Loaded by Vault Syncer as a module, after a SHA-256 check of the file  |

---

## ⚠️ Important Notes

- **Never forget your password**:
    - If you lose both your password and recovery code, encrypted data cannot be decrypted. Use the "Show Recovery Code" command to export a backup recovery code and store it in a safe place.
    - Even the developer cannot recover your data.
- **vault-lock.vault**:
    - This file on cloud storage is needed to unlock. Each device that has been unlocked keeps a copy of it and puts it back when it goes missing; the recovery code also restores it.
    - Without the password, the recovery code and any copy, even the developer cannot recover your data.
- **Multi-device**:
    - All devices sharing the vault must use the same password. When E2EE is enabled on one device, others will be prompted to enter the password on next sync.

---

## ⚠️ Export Control Disclaimer

This software contains cryptographic software.
Depending on your country of residence, there may be restrictions on the import, possession, use, and/or re-export of encryption software to other countries.
Before using this encryption software, please check the laws, regulations, and policies of your country regarding the import, possession, use, and re-export of encryption software to ensure compliance.

---

## ❗️ Troubleshooting

### Unlocking does not work (forgot the password, vault-lock.vault missing or damaged, vault folder deleted)

Nothing on your device is lost. When the cloud vault cannot be unlocked the usual way, the unlock dialog shows the recovery screen instead. It explains what happened and offers every way back, the gentle ones first:

1. **Restore vault-lock from this device**: put this device's copy back (with the password you used before).
2. **Use the recovery code**: set a new password with the recovery code. The code is checked against the vault's files first; a wrong code changes nothing.
3. **From another device**: a device that is still unlocked can show the recovery code, and puts its copy of vault-lock back when it syncs. If you deleted the folder on Google Drive, restoring it from Drive's trash brings everything back.
4. **Build the vault anew from this device** (last resort): with a new password, or without encryption. The old unreadable vault is moved to Google Drive's trash (deleted automatically after 30 days), history starts anew, and other devices ask before they follow.

The same screen is on the add-on's page ("Other ways to open the vault") and in the command palette.

### Stopping encryption

On an unlocked device, use **Stop encryption** on the add-on's page (asks for the current password). The cloud vault is turned back into plain files; the files on your devices do not change. History starts anew (older, encrypted history is not carried over). Other devices pause syncing and ask before they follow.

Do not delete the vault folder on cloud storage to stop encryption: use Stop encryption instead.

---

## License

MIT License
