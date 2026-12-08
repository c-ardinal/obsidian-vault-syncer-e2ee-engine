import { hashPassword } from "../encryption/crypto-primitives";
import type { E2EEPluginContext } from "../interfaces";

/**
 * Why the vault cannot be unlocked the usual way.
 * - lock-missing: the cloud vault holds encrypted files, but no vault-lock
 * - vault-empty: the cloud vault holds nothing (the folder was deleted or emptied)
 * - lock-damaged: the vault-lock is there but unreadable
 * - lock-mismatch: the password opens this device's copy of the lock, not the
 *   cloud's (changed on another device, or the cloud's copy is damaged)
 * - made-plain: the cloud vault no longer uses the add-on
 * - password-unknown: the user asked for other ways (forgot the password)
 */
export type RecoverySituation =
    | "lock-missing"
    | "vault-empty"
    | "lock-damaged"
    | "lock-mismatch"
    | "made-plain"
    | "password-unknown";

/** The situation the cloud vault is in, or null when the usual unlock applies */
export async function recoverySituation(ctx: E2EEPluginContext): Promise<RecoverySituation | null> {
    const found = await ctx.vaultLockService.inspectVault();
    if (found.lock === "missing") {
        if (found.data === "plain") return "made-plain";
        return found.data === "none" ? "vault-empty" : "lock-missing";
    }
    const blob = await ctx.vaultLockService.downloadLockFile();
    return ctx.cryptoEngine.isLockFormatValid(blob) ? null : "lock-damaged";
}

/**
 * A recovery code and a new password: the vault-lock is written anew only when
 * the code opens the vault's files (or the vault holds none). A wrong code
 * written into the lock would leave every device unable to open the vault.
 * Returns the new lock, or why it was refused.
 */
export async function recoverWithCheckedCode(
    ctx: E2EEPluginContext,
    code: string,
    newPassword: string,
): Promise<string | "mismatch" | "invalid"> {
    let probe;
    try {
        probe = await ctx.cryptoEngine.probeRecoveryCode(code);
    } catch {
        return "invalid";
    }
    const check = await ctx.vaultLockService.checkKey(probe);
    if (check === "mismatch" || check === "plain") return "mismatch";
    const hashed = await hashPassword(newPassword);
    // The lock is built by the probe; this engine takes the key only once that lock
    // is written. Taken first, a failed write left this device encrypting with a key
    // the vault's lock does not hold (unchecked when the vault has no files yet).
    const blob = await probe.updatePassword(hashed);
    await ctx.vaultLockService.uploadLockFile(blob);
    await ctx.cryptoEngine.unlockVault(blob, hashed);
    if (ctx.secureStorage) {
        await ctx.secureStorage.removeExtraSecret("e2ee-password").catch(() => {});
        if (ctx.settings.e2eeAutoUnlock) {
            await ctx.secureStorage.setExtraSecret("e2ee-password", hashed).catch(() => {});
        }
    }
    await ctx.log("E2EE: the vault-lock was written anew with a recovery code.", "warn");
    ctx.setCurrentTrigger("e2ee-modal");
    await ctx.notify("noticeE2EERecoveryComplete");
    return blob;
}
