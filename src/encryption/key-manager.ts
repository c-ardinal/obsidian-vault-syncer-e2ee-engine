import { VaultLockData, ICryptoEngine, SettingSection, E2EEPluginContext, AddonUiContributions, AddonUiHost } from "../interfaces";
import { buildUiContributions } from "../ui/contributions";
import { E2EEStopModal, E2EEVaultRecoveryModal, recoverySituation, type RecoverySituation } from "../ui/recovery";
import { getStrings } from "../i18n";
import {
    generateMasterKey,
    deriveKey,
    encryptData,
    decryptData,
    deriveOuterKey,
    deriveLockKeysV2,
    hashPassword,
    LOCK_V2_KDF,
} from "./crypto-primitives";

/** v2 lock blob: "VSL2:" + base64([salt 16][iv 12][AES-GCM ciphertext of VaultLockData]) */
const LOCK_V2_PREFIX = "VSL2:";
import {
    isChunkedFormat as _isChunkedFormat,
    encryptChunked as _encryptChunked,
    decryptChunked as _decryptChunked,
    calculateVSC3Size,
    buildVSC3Header as _buildVSC3Header,
    encryptChunks as _encryptChunks,
} from "./chunked-crypto";
import {
    E2EESetupModal,
    E2EEUnlockModal,
    E2EEPasswordChangeModal,
    E2EERecoveryExportModal,
    E2EERecoveryImportModal,
} from "../ui/modals";

/** The master key a recovery code holds (the raw key, base64) */
async function importRecoveryCode(recoveryCode: string): Promise<CryptoKey> {
    let rawBytes: Uint8Array<ArrayBuffer>;
    try {
        rawBytes = Uint8Array.from(atob(recoveryCode.trim()), (c) => c.charCodeAt(0));
    } catch {
        throw new Error("Invalid recovery code.");
    }
    if (rawBytes.byteLength !== 32) throw new Error("Invalid recovery code length.");
    return window.crypto.subtle.importKey(
        "raw", rawBytes, { name: "AES-GCM", length: 256 },
        true, ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
    );
}

export class MasterKeyManager implements ICryptoEngine {
    private masterKey: CryptoKey | null = null;
    private legacyLockUnlocked = false;

    readonly ivSize = 12;
    readonly tagSize = 16;

    isUnlocked(): boolean {
        return this.masterKey !== null;
    }

    /** Forget the key (the vault was built anew with another key elsewhere). */
    lockVault(): void {
        this.masterKey = null;
        this.legacyLockUnlocked = false;
    }

    /**
     * Whether the text is a vault-lock this engine can read at all (v2, or the
     * old v1). False: the file is damaged; no password can open it. True says
     * nothing about the password.
     */
    isLockFormatValid(blob: string): boolean {
        const decodedLength = (b64: string): number => {
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return -1;
            try {
                return atob(b64).length;
            } catch {
                return -1;
            }
        };
        const text = blob.trim();
        // salt + iv + tag at least, and some ciphertext
        if (text.startsWith(LOCK_V2_PREFIX)) return decodedLength(text.slice(LOCK_V2_PREFIX.length)) > 16 + 12 + 16;
        return decodedLength(text) > 12 + 16;
    }

    /**
     * A second engine holding the key this lock opens with the (hashed)
     * password: to check it against the vault's files before anything of this
     * engine or of the vault changes. Throws on a wrong password.
     */
    async probeLock(blob: string, password: string): Promise<MasterKeyManager> {
        const probe = new MasterKeyManager();
        await probe.unlockVault(blob, password);
        return probe;
    }

    /** A second engine holding the key of a recovery code (see probeLock). Throws on a malformed code. */
    async probeRecoveryCode(recoveryCode: string): Promise<MasterKeyManager> {
        const probe = new MasterKeyManager();
        probe.masterKey = await importRecoveryCode(recoveryCode);
        return probe;
    }

    async initializeNewVault(password: string): Promise<string> {
        this.masterKey = await generateMasterKey();
        return this.buildLockV2(password);
    }

    async updatePassword(password: string): Promise<string> {
        if (!this.masterKey) throw new Error("Vault is locked. Unlock first.");
        return this.buildLockV2(password);
    }

    needsLockMigration(): boolean {
        return this.legacyLockUnlocked;
    }

    async unlockVault(encryptedBlob: string, password: string): Promise<void> {
        if (encryptedBlob.startsWith(LOCK_V2_PREFIX)) {
            await this.unlockV2(encryptedBlob, password);
            this.legacyLockUnlocked = false;
        } else {
            await this.unlockV1(encryptedBlob, password);
            this.legacyLockUnlocked = true;
        }
    }

    /**
     * True when the password opens the lock file. Runs on a separate instance:
     * a wrong password must not lock the vault that is open here.
     */
    async verifyPassword(encryptedBlob: string, password: string): Promise<boolean> {
        try {
            await new MasterKeyManager().unlockVault(encryptedBlob, password);
            return true;
        } catch {
            return false;
        }
    }

    /** v2: one salted PBKDF2-SHA512 run yields both the outer and the inner key. */
    private async unlockV2(blob: string, password: string): Promise<void> {
        try {
            const bytes = this.base64ToBytes(blob.slice(LOCK_V2_PREFIX.length));
            const salt = bytes.slice(0, 16);
            const iv = bytes.slice(16, 28);
            const ciphertext = bytes.slice(28);
            // Iterations are fixed for v2; a future change bumps the prefix.
            const { outerKey, innerKey } = await deriveLockKeysV2(password, salt);
            const plaintext = await decryptData(outerKey, ciphertext.buffer, iv);
            const lockData = JSON.parse(new TextDecoder().decode(plaintext)) as VaultLockData;
            this.masterKey = await window.crypto.subtle.unwrapKey(
                "raw",
                this.base64ToArrayBuffer(lockData.encryptedMasterKey),
                innerKey,
                { name: "AES-GCM", iv: new Uint8Array(this.base64ToArrayBuffer(lockData.iv)) },
                "AES-GCM",
                true,
                ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
            );
        } catch (e) {
            this.masterKey = null;
            throw new Error("Invalid password");
        }
    }

    /** v1 (legacy): unsalted SHA-256 outer layer + PBKDF2-SHA256 inner layer. */
    private async unlockV1(encryptedBlob: string, password: string): Promise<void> {
        let lockData: VaultLockData;
        try {
            lockData = await this.unwrapLockFile(encryptedBlob, password);
        } catch (e) {
            this.masterKey = null;
            throw new Error("Invalid password");
        }

        const salt = this.base64ToArrayBuffer(lockData.salt);
        const iv = this.base64ToArrayBuffer(lockData.iv);
        const wrappedKeyBuffer = this.base64ToArrayBuffer(lockData.encryptedMasterKey);
        const wk = await deriveKey(password, new Uint8Array(salt), lockData.iterations ?? 100000);

        try {
            this.masterKey = await window.crypto.subtle.unwrapKey(
                "raw",
                wrappedKeyBuffer,
                wk,
                { name: "AES-GCM", iv: new Uint8Array(iv) },
                "AES-GCM",
                true,
                ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
            );
        } catch (e) {
            this.masterKey = null;
            throw new Error("Invalid password");
        }
    }

    private async buildLockV2(password: string): Promise<string> {
        const salt = window.crypto.getRandomValues(new Uint8Array(16));
        const { outerKey, innerKey } = await deriveLockKeysV2(password, salt);
        const wrapIv = window.crypto.getRandomValues(new Uint8Array(12));
        const wrapped = await window.crypto.subtle.wrapKey("raw", this.masterKey!, innerKey, {
            name: "AES-GCM",
            iv: wrapIv,
        });
        const lockData: VaultLockData = {
            salt: this.arrayBufferToBase64(salt),
            encryptedMasterKey: this.arrayBufferToBase64(wrapped),
            iv: this.arrayBufferToBase64(wrapIv),
            algo: `PBKDF2-${LOCK_V2_KDF.hash}-${LOCK_V2_KDF.iterations}-AES-GCM-256`,
            iterations: LOCK_V2_KDF.iterations,
        };
        const { iv, ciphertext } = await encryptData(
            outerKey,
            new TextEncoder().encode(JSON.stringify(lockData)).buffer,
        );
        const out = new Uint8Array(16 + 12 + ciphertext.byteLength);
        out.set(salt, 0);
        out.set(iv, 16);
        out.set(new Uint8Array(ciphertext), 28);
        this.legacyLockUnlocked = false;
        return LOCK_V2_PREFIX + this.arrayBufferToBase64(out);
    }

    async encrypt(
        data: ArrayBuffer,
        aad?: Uint8Array,
    ): Promise<{ ciphertext: ArrayBuffer; iv: Uint8Array }> {
        if (!this.masterKey) throw new Error("Locked");
        return await encryptData(this.masterKey, data, aad);
    }

    async decrypt(ciphertext: ArrayBuffer, iv: Uint8Array, aad?: Uint8Array): Promise<ArrayBuffer> {
        if (!this.masterKey) throw new Error("Locked");
        return await decryptData(this.masterKey, ciphertext, iv, aad);
    }

    async encryptToBlob(data: ArrayBuffer): Promise<ArrayBuffer> {
        const { iv, ciphertext } = await this.encrypt(data);
        const combined = new Uint8Array(iv.byteLength + ciphertext.byteLength);
        combined.set(iv, 0);
        combined.set(new Uint8Array(ciphertext), iv.byteLength);
        return combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength);
    }

    async decryptFromBlob(blob: ArrayBuffer): Promise<ArrayBuffer> {
        if (blob.byteLength < this.ivSize) {
            throw new Error("Encrypted data too short (missing IV).");
        }
        const iv = new Uint8Array(blob.slice(0, this.ivSize));
        const ciphertext = blob.slice(this.ivSize);
        return this.decrypt(ciphertext, iv);
    }

    getOptimalChunkSize(): number {
        // 1 MiB (256 KiB × 4) minus IV and GCM tag overhead per chunk
        return 1_048_576 - this.ivSize - this.tagSize;
    }

    isChunkedFormat(data: ArrayBuffer): boolean {
        return _isChunkedFormat(data);
    }

    async encryptChunked(data: ArrayBuffer): Promise<ArrayBuffer> {
        return _encryptChunked(data, this, this.getOptimalChunkSize());
    }

    async decryptChunked(data: ArrayBuffer): Promise<ArrayBuffer> {
        return _decryptChunked(data, this);
    }

    calculateChunkedSize(plaintextSize: number): number {
        return calculateVSC3Size(plaintextSize, this.getOptimalChunkSize(), this.ivSize, this.tagSize);
    }

    buildChunkedHeader(plaintextSize: number): Uint8Array {
        const chunkSize = this.getOptimalChunkSize();
        const totalChunks = Math.max(1, Math.ceil(plaintextSize / chunkSize));
        return _buildVSC3Header(chunkSize, totalChunks);
    }

    /**
     * Pass the header from `buildChunkedHeader` that is written in front of the
     * chunks: each chunk is bound to it. Without one, each item carries a
     * generated `header` that must be written instead.
     */
    async *encryptChunks(
        data: ArrayBuffer,
        header?: Uint8Array,
    ): AsyncGenerator<{
        iv: Uint8Array;
        ciphertext: ArrayBuffer;
        index: number;
        totalChunks: number;
        header: Uint8Array;
    }> {
        yield* _encryptChunks(data, this, this.getOptimalChunkSize(), header);
    }

    async exportRecoveryCode(): Promise<string> {
        if (!this.masterKey) throw new Error("Vault is locked.");
        const rawKey = await window.crypto.subtle.exportKey("raw", this.masterKey);
        return btoa(String.fromCharCode(...new Uint8Array(rawKey)));
    }

    async recoverFromCode(recoveryCode: string, newPassword: string): Promise<string> {
        this.masterKey = await importRecoveryCode(recoveryCode);

        const hashedPassword = await hashPassword(newPassword);
        return this.updatePassword(hashedPassword);
    }

    async getKeyFingerprint(): Promise<string> {
        if (!this.masterKey) throw new Error("Vault is locked.");
        const rawKey = await window.crypto.subtle.exportKey("raw", this.masterKey);
        const hash = await window.crypto.subtle.digest("SHA-256", rawKey);
        return Array.from(new Uint8Array(hash).slice(0, 4))
            .map(b => b.toString(16).padStart(2, "0")).join("");
    }

    showSetupModal(ctx: E2EEPluginContext): void {
        new E2EESetupModal(ctx.app, ctx).open();
    }

    showUnlockModal(ctx: E2EEPluginContext): void {
        new E2EEUnlockModal(ctx.app, ctx).open();
    }

    showPasswordChangeModal(ctx: E2EEPluginContext): void {
        new E2EEPasswordChangeModal(ctx.app, ctx).open();
    }

    /** Asks for the password again before the code is shown. */
    showRecoveryExportModal(ctx: E2EEPluginContext): void {
        new E2EERecoveryExportModal(ctx.app, ctx).open();
    }

    showRecoveryImportModal(ctx: E2EEPluginContext): void {
        new E2EERecoveryImportModal(ctx.app, ctx).open();
    }

    /** Every way back when the usual unlock does not apply, for the vault's present state */
    async showRecoveryOptionsModal(ctx: E2EEPluginContext, situation?: RecoverySituation): Promise<void> {
        const found = situation ?? (await recoverySituation(ctx).catch(() => null)) ?? "password-unknown";
        new E2EEVaultRecoveryModal(ctx.app, ctx, found).open();
    }

    /** Stop using the add-on: the cloud vault becomes plain (asks for the password first) */
    showStopModal(ctx: E2EEPluginContext): void {
        new E2EEStopModal(ctx.app, ctx).open();
    }

    /** Settings page and actions shown by Vault Syncer (see src/ui/contributions.ts). */
    getUiContributions(ctx: E2EEPluginContext, host: AddonUiHost): AddonUiContributions {
        return buildUiContributions(this, ctx, host);
    }

    /** This add-on's display text for a UI language (see src/i18n.ts). */
    getStrings(lang: string): Record<string, string> {
        return getStrings(lang);
    }

    getSettingsSections(ctx: E2EEPluginContext): SettingSection[] {
        const t = (key: string) => ctx.t(key);

        return [
            {
                id: "security",
                title: t("settingSecuritySection") || "Security (E2EE)",
                items: [
                    {
                        key: "_subheader_e2ee_status",
                        type: "subheader",
                        label: t("settingSubheaderE2EEStatus") || "Encryption",
                    },
                    {
                        key: "e2eeStatusDisp",
                        type: "info",
                        label: t("settingE2EEStatus") || "Encryption Status",
                        desc: t("settingE2EEStatusGuide") || "Manage via Command Palette.",
                        getDesc: () => {
                            if (!ctx.settings.e2eeEnabled) return t("settingE2EEStatusDisabled") || "Disabled";
                            if (ctx.cryptoEngine.isUnlocked())
                                return t("settingE2EEStatusUnlocked") || "Unlocked";
                            return t("settingE2EEStatusLocked") || "Locked";
                        },
                    },
                ],
            },
        ];
    }

    // --- Outer encryption: vault-lock file wrapping ---

    /** v1 writer, kept only so tests can build legacy lock files. */
    async buildLegacyLockForTest(password: string): Promise<string> {
        if (!this.masterKey) throw new Error("Vault is locked.");
        const salt = window.crypto.getRandomValues(new Uint8Array(16));
        const wk = await deriveKey(password, salt);
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const wrapped = await window.crypto.subtle.wrapKey("raw", this.masterKey, wk, { name: "AES-GCM", iv });
        return this.wrapLockFile(
            {
                salt: this.arrayBufferToBase64(salt),
                encryptedMasterKey: this.arrayBufferToBase64(wrapped),
                iv: this.arrayBufferToBase64(iv),
                algo: "PBKDF2-SHA256-100k-AES-GCM-256",
            },
            password,
        );
    }

    private async wrapLockFile(lockData: VaultLockData, hashedPassword: string): Promise<string> {
        const outerKey = await deriveOuterKey(hashedPassword);
        const plaintext = new TextEncoder().encode(JSON.stringify(lockData));
        const { iv, ciphertext } = await encryptData(outerKey, plaintext.buffer);
        // Combine: [iv (12 bytes)][ciphertext]
        const combined = new Uint8Array(iv.length + new Uint8Array(ciphertext).length);
        combined.set(iv, 0);
        combined.set(new Uint8Array(ciphertext), iv.length);
        return btoa(String.fromCharCode(...combined));
    }

    private async unwrapLockFile(blob: string, hashedPassword: string): Promise<VaultLockData> {
        const outerKey = await deriveOuterKey(hashedPassword);
        const binaryStr = atob(blob);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        const iv = bytes.slice(0, 12);
        const ciphertext = bytes.slice(12);
        const plaintext = await decryptData(outerKey, ciphertext.buffer, iv);
        return JSON.parse(new TextDecoder().decode(plaintext)) as VaultLockData;
    }

    // --- Helpers ---

    private arrayBufferToBase64(buffer: Uint8Array | ArrayBuffer): string {
        return btoa(String.fromCharCode(...new Uint8Array(buffer)));
    }

    private base64ToBytes(base64: string): Uint8Array {
        return new Uint8Array(this.base64ToArrayBuffer(base64));
    }

    private base64ToArrayBuffer(base64: string): ArrayBuffer {
        const binaryString = atob(base64);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) {
            bytes[i] = binaryString.charCodeAt(i);
        }
        return bytes.buffer;
    }
}
