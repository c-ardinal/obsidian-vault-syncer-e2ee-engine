// @vitest-environment jsdom
/**
 * @file The engine's dialogs (setup, unlock, password change, recovery)
 *
 * The dialogs run on a jsdom document with a stand-in for Obsidian's UI API
 * (tests/helpers/obsidian-dom.ts); the plugin side (crypto engine, lock file,
 * migration, keychain) is recorded. Text comes from the English strings.
 *
 * @pass_criteria
 * - setup: start stays off until the password meets the policy; non-ASCII
 *   characters are dropped with a warning; a run hands the HASHED password to the
 *   migration, turns encryption on, removes a stale saved password and closes;
 *   a failed run leaves encryption off and lets the user try again
 * - setup after an interrupted migration offers the clean-up, which runs it
 * - unlock: a wrong password keeps the dialog open; a right one unlocks with the
 *   hashed password, saves it only with auto-unlock on, upgrades a v1 lock file
 * - password change: needs the policy and a matching confirmation; uploads the
 *   new lock file and replaces a saved password
 * - recovery: the code must look like a recovery code; restoring uploads the new
 *   lock file; export shows the code and fingerprint and copies the code
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { webcrypto } from "node:crypto";

vi.mock("obsidian", async () => {
    const m = await import("./helpers/obsidian-dom");
    return { ...m, default: m };
});

import { App, Notice, press, toggle, type } from "./helpers/obsidian-dom";
import {
    E2EEPasswordChangeModal,
    E2EERecoveryExportModal,
    E2EERecoveryImportModal,
    E2EESetupModal,
    E2EEUnlockModal,
} from "../src/ui/modals";
import { E2EEStopModal, E2EEVaultRecoveryModal } from "../src/ui/recovery";
import { hashPassword } from "../src/encryption/crypto-primitives";
import { STRINGS } from "../src/i18n";
import type { E2EEPluginContext } from "../src/interfaces";

if (!window.crypto?.subtle) Object.defineProperty(window, "crypto", { value: webcrypto, configurable: true });

const GOOD = "correct horse battery staple";
const t = (k: string) => STRINGS.en[k] ?? `MISSING:${k}`;
const flush = () => new Promise((r) => setTimeout(r, 0));
/** Text shown with line breaks: its first line is what the user reads first */
const firstLine = (k: string) => t(k).split("\n")[0];

function makeCtx(over: { autoUnlock?: boolean; interrupted?: boolean } = {}) {
    const calls: string[] = [];
    const notices: string[] = [];
    const secrets = new Map<string, string>([["e2ee-password", "stale"]]);
    let unlockWith = "";
    const ctx = {
        app: new App(),
        t,
        settings: { e2eeEnabled: false, e2eeAutoUnlock: !!over.autoUnlock },
        saveSettings: vi.fn(async () => {}),
        refreshSettingsUI: vi.fn(),
        cryptoEngine: {
            unlockVault: vi.fn(async (blob: string, pw: string) => {
                // A lock a recovery code built opens with its own new password
                if (blob.startsWith("recovered:") ? !blob.endsWith(`:${pw}`) : pw !== unlockWith) {
                    throw new Error("wrong password");
                }
            }),
            needsLockMigration: vi.fn(() => false),
            updatePassword: vi.fn(async (pw: string) => `lock-for:${pw}`),
            recoverFromCode: vi.fn(async (code: string, pw: string) => `recovered:${code}:${pw}`),
            verifyPassword: vi.fn(async (_blob: string, pw: string) => pw === unlockWith),
            exportRecoveryCode: vi.fn(async () => "A".repeat(43) + "="),
            getKeyFingerprint: vi.fn(async () => "ab:cd:ef"),
            isLockFormatValid: vi.fn((blob: string) => !blob.startsWith("bad")),
            // A probe opens a lock (or reads a code) without touching the engine
            probeLock: vi.fn(async (blob: string, pw: string) => {
                if (pw !== unlockWith) throw new Error("wrong password");
                return { key: `key-of:${blob}` };
            }),
            probeRecoveryCode: vi.fn(async (code: string) => {
                if (!/^[A-Za-z0-9+/]{43}=$/.test(code)) throw new Error("not a code");
                return { key: `key-of:${code}`, updatePassword: async (pw: string) => `recovered:${code}:${pw}` };
            }),
            lockVault: vi.fn(),
            showRecoveryOptionsModal: vi.fn(async (c: E2EEPluginContext, situation?: string) => {
                new E2EEVaultRecoveryModal(c.app, c, (situation ?? "password-unknown") as never).open();
            }),
        },
        vaultLockService: {
            downloadLockFile: vi.fn(async () => "lock-blob"),
            uploadLockFile: vi.fn(async (_b: string) => {}),
            inspectVault: vi.fn(async () => ({ lock: "present", data: "encrypted", copy: false })),
            checkKey: vi.fn(async (_k: unknown) => "match"),
            loadCopy: vi.fn(async (): Promise<string | null> => null),
            keepOpenedCopy: vi.fn(async (_b: string) => {}),
        },
        followPlainVault: vi.fn(async () => {}),
        secureStorage: {
            setExtraSecret: vi.fn(async (k: string, v: string) => void secrets.set(k, v)),
            removeExtraSecret: vi.fn(async (k: string) => void secrets.delete(k)),
        },
        migrationService: {
            isMigrating: false,
            currentProgress: null,
            startMigration: vi.fn(async (_pw: string) => "temp-adapter"),
            startDecryption: vi.fn(async () => "plain-adapter"),
            startRebuild: vi.fn(async (_t: string, _pw: string | null) => "rebuild-adapter"),
            runMigration: vi.fn(async (_a: unknown, onProgress: (p: unknown) => void) => {
                onProgress({ current: 1, total: 2, fileName: "a.md" });
                onProgress({ current: 2, total: 2, fileName: "b.md" });
            }),
            finalizeMigration: vi.fn(async () => {}),
            checkForInterruptedMigration: vi.fn(async () => !!over.interrupted),
            cancelMigration: vi.fn(async () => {}),
        },
        notify: vi.fn(async (k: string) => void notices.push(k)),
        log: vi.fn(async () => {}),
        setCurrentTrigger: vi.fn((tr: string) => void calls.push(`trigger:${tr}`)),
    };
    return {
        ctx: ctx as unknown as E2EEPluginContext,
        raw: ctx,
        notices,
        secrets,
        acceptPassword: async (pw: string) => (unlockWith = await hashPassword(pw)),
    };
}

/** The dialog's parts, found the way a user finds them */
function parts(modal: { contentEl: HTMLElement }) {
    const el = modal.contentEl;
    const button = (key: string) =>
        [...el.querySelectorAll("button")].find((b) => b.textContent === t(key)) as HTMLButtonElement;
    const passwords = () => [...el.querySelectorAll("input")].filter((i) => i.type === "password");
    return { el, button, passwords };
}

beforeEach(() => {
    document.body.replaceChildren();
    Notice.shown = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("setup dialog", () => {
    it("starts only with a password that meets the policy", async () => {
        const { ctx } = makeCtx();
        const m = new E2EESetupModal(ctx.app, ctx);
        m.open();
        await flush();
        const { button, passwords } = parts(m);
        const start = button("e2eeSetupStartButton");

        expect(start.disabled).toBe(true);
        await type(passwords()[0], "short");
        expect(start.disabled).toBe(true);
        await type(passwords()[0], GOOD);
        expect(start.disabled).toBe(false);
    });

    it("drops characters outside printable ASCII and says so", async () => {
        const { ctx } = makeCtx();
        const m = new E2EESetupModal(ctx.app, ctx);
        m.open();
        await flush();
        const input = parts(m).passwords()[0];
        const warning = m.contentEl.querySelector(".vault-syncer-ascii-warning") as HTMLElement;

        await type(input, "pässwörd-long-enough");
        expect(input.value).toBe("psswrd-long-enough");
        expect(warning.style.display).toBe("");
        await type(input, GOOD);
        expect(warning.style.display).toBe("none");
    });

    it("migrates with the hashed password, turns encryption on and closes", async () => {
        const { ctx, raw, notices, secrets } = makeCtx();
        const m = new E2EESetupModal(ctx.app, ctx);
        m.open();
        await flush();
        const { button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await press(button("e2eeSetupStartButton"));

        const hashed = await hashPassword(GOOD);
        expect(raw.migrationService.startMigration).toHaveBeenCalledWith(hashed);
        expect(raw.migrationService.startMigration).not.toHaveBeenCalledWith(GOOD);
        expect(raw.migrationService.finalizeMigration).toHaveBeenCalledWith("temp-adapter");
        expect(raw.settings.e2eeEnabled).toBe(true);
        expect(raw.saveSettings).toHaveBeenCalled();
        // Auto-unlock is off: a password saved for an earlier vault must not stay
        expect(secrets.has("e2ee-password")).toBe(false);
        expect(notices).toEqual(["noticeMigrationStarted", "noticeMigrationComplete"]);
        expect(m.isOpen).toBe(false);
        expect(raw.refreshSettingsUI).toHaveBeenCalled();
    });

    it("leaves encryption off after a failed run and lets the user try again", async () => {
        const { ctx, raw, notices } = makeCtx();
        raw.migrationService.runMigration.mockRejectedValueOnce(new Error("network down"));
        const m = new E2EESetupModal(ctx.app, ctx);
        m.open();
        await flush();
        const { button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await press(button("e2eeSetupStartButton"));

        expect(raw.settings.e2eeEnabled).toBe(false);
        expect(raw.migrationService.finalizeMigration).not.toHaveBeenCalled();
        expect(notices).toContain("noticeMigrationFailed");
        expect(m.isOpen).toBe(true);
        expect(button("e2eeSetupStartButton").disabled).toBe(false);
        expect(passwords()[0].disabled).toBe(false);
        expect(m.contentEl.textContent).toContain(t("e2eeSetupError"));
    });

    it("offers to clean up an interrupted migration", async () => {
        const { ctx, raw, notices } = makeCtx({ interrupted: true });
        const m = new E2EESetupModal(ctx.app, ctx);
        m.open();
        await flush();
        const { button } = parts(m);

        expect(m.contentEl.textContent).toContain(t("e2eeInterruptedTitle"));
        expect(button("e2eeSetupStartButton")).toBeUndefined();
        await press(button("e2eeInterruptedResetButton"));
        expect(raw.migrationService.cancelMigration).toHaveBeenCalled();
        expect(notices).toEqual(["e2eeInterruptedDone"]);
        expect(m.isOpen).toBe(false);
    });
});

describe("unlock dialog", () => {
    it("stays open on a wrong password", async () => {
        const { ctx, notices, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        const { button, passwords } = parts(m);
        await type(passwords()[0], "not the password");
        await press(button("e2eeUnlockButton"));

        expect(notices).toEqual(["e2eeUnlockFailed"]);
        // Said inside the dialog too: the plugin's notice settings may hide notices
        expect(m.contentEl.textContent).toContain(t("e2eeUnlockFailed"));
        expect(m.isOpen).toBe(true);
    });

    it("says so when the lock file cannot be read, without blaming the password", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        // Offline: neither the vault nor its lock can be read
        raw.vaultLockService.inspectVault
            .mockRejectedValueOnce(new Error("offline"))
            .mockRejectedValueOnce(new Error("offline"));
        raw.vaultLockService.downloadLockFile.mockRejectedValueOnce(new Error("offline"));
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        await flush();
        const { button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await press(button("e2eeUnlockButton"));

        expect(m.contentEl.textContent).toContain(t("e2eeRecoveryVerifyError"));
        expect(m.contentEl.textContent).not.toContain(t("e2eeUnlockFailed"));
        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();
        expect(m.isOpen).toBe(true);

        // The next try works, and the message is gone
        await press(button("e2eeUnlockButton"));
        expect(m.isOpen).toBe(false);
    });

    it("unlocks with the hashed password and saves it only with auto-unlock on", async () => {
        const { ctx, raw, notices, secrets, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        const { el, button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await toggle(el.querySelector("input[type=checkbox]")!, true);
        await press(button("e2eeUnlockButton"));

        const hashed = await hashPassword(GOOD);
        expect(raw.cryptoEngine.unlockVault).toHaveBeenCalledWith("lock-blob", hashed);
        // Opened with the password: kept as this device's copy
        expect(raw.vaultLockService.keepOpenedCopy).toHaveBeenCalledWith("lock-blob");
        expect(notices).toEqual(["e2eeUnlockSuccess"]);
        expect(raw.settings.e2eeAutoUnlock).toBe(true);
        expect(secrets.get("e2ee-password")).toBe(hashed);
        expect(m.isOpen).toBe(false);

        // Off again: the saved password goes
        const again = new E2EEUnlockModal(ctx.app, ctx);
        again.open();
        const p = parts(again);
        await type(p.passwords()[0], GOOD);
        await toggle(p.el.querySelector("input[type=checkbox]")!, false);
        await press(p.button("e2eeUnlockButton"));
        expect(secrets.has("e2ee-password")).toBe(false);
    });

    it("a copy that cannot be saved does not fail the unlock", async () => {
        const { ctx, raw, notices, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        raw.vaultLockService.keepOpenedCopy.mockRejectedValueOnce(new Error("disk full"));
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        const { button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await press(button("e2eeUnlockButton"));
        expect(notices).toEqual(["e2eeUnlockSuccess"]);
        expect(m.isOpen).toBe(false);
    });

    it("re-saves an old (v1) lock file in the current format", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        raw.cryptoEngine.needsLockMigration.mockReturnValue(true);
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        const { button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await press(button("e2eeUnlockButton"));

        const hashed = await hashPassword(GOOD);
        expect(raw.cryptoEngine.updatePassword).toHaveBeenCalledWith(hashed);
        expect(raw.vaultLockService.uploadLockFile).toHaveBeenCalledWith(`lock-for:${hashed}`);
    });
});

describe("password change dialog", () => {
    const OLD = "the password set up before";

    it("needs the current password and a matching confirmation, then uploads the new lock file", async () => {
        const { ctx, raw, notices, secrets, acceptPassword } = makeCtx({ autoUnlock: true });
        await acceptPassword(OLD);
        const m = new E2EEPasswordChangeModal(ctx.app, ctx);
        m.open();
        const { button, passwords } = parts(m);
        const change = button("e2eeChangePasswordButton");
        const [current, pw, confirm] = passwords();

        await type(pw, GOOD);
        await type(confirm, GOOD);
        expect(change.disabled, "without the current password").toBe(true);
        await type(current, OLD);
        await type(confirm, GOOD + "!");
        expect(change.disabled).toBe(true);
        await type(confirm, GOOD);
        expect(change.disabled).toBe(false);
        await press(change);

        const hashed = await hashPassword(GOOD);
        expect(raw.cryptoEngine.verifyPassword).toHaveBeenCalledWith("lock-blob", await hashPassword(OLD));
        expect(raw.vaultLockService.uploadLockFile).toHaveBeenCalledWith(`lock-for:${hashed}`);
        expect(secrets.get("e2ee-password")).toBe(hashed);
        expect(notices).toEqual(["noticeE2EEPasswordChanged"]);
        expect(m.isOpen).toBe(false);
    });

    it("changes nothing with a wrong current password", async () => {
        const { ctx, raw, notices, secrets, acceptPassword } = makeCtx({ autoUnlock: true });
        await acceptPassword(OLD);
        const m = new E2EEPasswordChangeModal(ctx.app, ctx);
        m.open();
        const { el, button, passwords } = parts(m);
        const [current, pw, confirm] = passwords();
        await type(current, "a guess");
        await type(pw, GOOD);
        await type(confirm, GOOD);
        await press(button("e2eeChangePasswordButton"));

        expect(raw.cryptoEngine.updatePassword).not.toHaveBeenCalled();
        expect(raw.vaultLockService.uploadLockFile).not.toHaveBeenCalled();
        expect(secrets.get("e2ee-password")).toBe("stale");
        expect(notices).toEqual(["e2eeUnlockFailed"]);
        expect(el.textContent).toContain(t("e2eeUnlockFailed"));
        // Checking the password must not go through unlock: a wrong one would lock the vault
        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();
        expect(m.isOpen).toBe(true);
        expect(button("e2eeChangePasswordButton").disabled).toBe(false);
    });

    it("changes nothing when the current password cannot be checked", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(OLD);
        raw.vaultLockService.downloadLockFile.mockRejectedValueOnce(new Error("offline"));
        const m = new E2EEPasswordChangeModal(ctx.app, ctx);
        m.open();
        const { el, button, passwords } = parts(m);
        const [current, pw, confirm] = passwords();
        await type(current, OLD);
        await type(pw, GOOD);
        await type(confirm, GOOD);
        await press(button("e2eeChangePasswordButton"));

        expect(raw.cryptoEngine.updatePassword).not.toHaveBeenCalled();
        expect(el.textContent).toContain(t("e2eeRecoveryVerifyError"));
        expect(el.textContent).not.toContain(t("e2eeUnlockFailed"));
        expect(m.isOpen).toBe(true);
    });

    it("keeps the dialog usable when the upload fails", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(OLD);
        raw.vaultLockService.uploadLockFile.mockRejectedValueOnce(new Error("offline"));
        const m = new E2EEPasswordChangeModal(ctx.app, ctx);
        m.open();
        const { button, passwords } = parts(m);
        const [current, pw, confirm] = passwords();
        await type(current, OLD);
        await type(pw, GOOD);
        await type(confirm, GOOD);
        await press(button("e2eeChangePasswordButton"));

        expect(Notice.shown).toEqual(["Error: offline"]);
        expect(m.isOpen).toBe(true);
        expect(button("e2eeChangePasswordButton").disabled).toBe(false);
    });
});

describe("recovery dialogs", () => {
    const CODE = "A".repeat(43) + "=";

    it("restores only with a code that looks like a recovery code", async () => {
        const { ctx, raw, notices } = makeCtx();
        const m = new E2EERecoveryImportModal(ctx.app, ctx);
        m.open();
        const { el, button, passwords } = parts(m);
        const restore = button("e2eeRecoveryRestoreButton");
        const [pw, confirm] = passwords();
        await type(pw, GOOD);
        await type(confirm, GOOD);

        await type(el.querySelector("textarea")!, "not a code");
        expect(restore.disabled).toBe(true);
        await type(el.querySelector("textarea")!, `  ${CODE}\n`);
        expect(restore.disabled).toBe(false);
        await press(restore);

        const hashed = await hashPassword(GOOD);
        expect(raw.vaultLockService.uploadLockFile).toHaveBeenCalledWith(`recovered:${CODE}:${hashed}`);
        expect(raw.cryptoEngine.unlockVault).toHaveBeenCalledWith(`recovered:${CODE}:${hashed}`, hashed);
        expect(notices).toEqual(["noticeE2EERecoveryComplete"]);
        expect(m.isOpen).toBe(false);
    });

    // External audit 2026-12-08 (C-04): the engine took the code's key before the
    // lock holding it was written; a failed write left it encrypting with that key.
    it("takes the code's key only once the new lock is written", async () => {
        const { ctx, raw, notices } = makeCtx();
        raw.vaultLockService.checkKey.mockResolvedValue("no-data");
        raw.vaultLockService.uploadLockFile.mockRejectedValueOnce(new Error("offline"));
        const m = new E2EERecoveryImportModal(ctx.app, ctx);
        m.open();
        const { el, button, passwords } = parts(m);
        const [pw, confirm] = passwords();
        await type(pw, GOOD);
        await type(confirm, GOOD);
        await type(el.querySelector("textarea")!, CODE);
        await press(button("e2eeRecoveryRestoreButton"));

        expect(raw.vaultLockService.uploadLockFile).toHaveBeenCalled();
        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();
        expect(notices).not.toContain("noticeE2EERecoveryComplete");
    });

    it("shows the code only after the password is entered again", async () => {
        const { ctx, raw, notices, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        const writeText = vi.fn(async () => {});
        Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
        const m = new E2EERecoveryExportModal(ctx.app, ctx);
        m.open();
        await flush();
        const { el, button, passwords } = parts(m);

        expect(el.querySelector("textarea")).toBeNull();
        expect(raw.cryptoEngine.exportRecoveryCode).not.toHaveBeenCalled();

        await type(passwords()[0], "a wrong password");
        await press(button("e2eeRecoveryVerifyButton"));
        expect(notices).toEqual(["e2eeUnlockFailed"]);
        expect(el.querySelector("textarea")).toBeNull();
        expect(raw.cryptoEngine.exportRecoveryCode).not.toHaveBeenCalled();
        // Checking the password must not go through unlock: a wrong one would lock the vault
        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();

        await type(passwords()[0], GOOD);
        await press(button("e2eeRecoveryVerifyButton"));
        expect(el.querySelector("textarea")!.value).toBe(CODE);
        expect(el.querySelector("textarea")!.readOnly).toBe(true);
        expect(el.textContent).toContain("ab:cd:ef");
        expect(passwords()).toEqual([]);
        await press(button("e2eeRecoveryCopy"));
        expect(writeText).toHaveBeenCalledWith(CODE);
        await press(button("e2eeRecoveryClose"));
        expect(m.isOpen).toBe(false);
    });

    it("does not show the code when the password cannot be checked", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        raw.vaultLockService.downloadLockFile.mockRejectedValueOnce(new Error("offline"));
        const m = new E2EERecoveryExportModal(ctx.app, ctx);
        m.open();
        await flush();
        const { el, button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await press(button("e2eeRecoveryVerifyButton"));

        expect(el.querySelector("textarea")).toBeNull();
        expect(Notice.shown).toEqual([`${t("e2eeRecoveryVerifyError")} offline`]);
        expect(m.isOpen).toBe(true);
    });

    it("shows the code once right after setup, without asking again", async () => {
        const { ctx } = makeCtx();
        const m = new E2EERecoveryExportModal(ctx.app, ctx, "after-setup");
        m.open();
        await flush();
        const { el, passwords } = parts(m);

        expect(passwords()).toEqual([]);
        expect(el.querySelector("textarea")!.value).toBe(CODE);
        expect(el.textContent).toContain(t("e2eeRecoverySetupDesc"));
    });
});

/**
 * The calm way back when the usual unlock cannot work: what happened, that
 * nothing on this device is lost, and every way out. Nothing is written to
 * the cloud unless it is checked against the vault's files first.
 */
describe("recovery screen", () => {
    const CODE = "A".repeat(43) + "=";
    const OTHER = "B".repeat(43) + "=";
    const body = () => document.body;
    const buttonIn = (el: HTMLElement, key: string) =>
        [...el.querySelectorAll("button")].find((b) => b.textContent === t(key)) as HTMLButtonElement;
    const sectionOf = (key: string) =>
        [...body().querySelectorAll(".vault-syncer-recover-option")].find(
            (s) => s.querySelector("h3")?.textContent === t(key),
        ) as HTMLElement;
    async function settle() {
        for (let i = 0; i < 5; i++) await flush();
    }

    it("comes up instead of the unlock dialog when the cloud vault has no lock", async () => {
        const { ctx, raw } = makeCtx();
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "encrypted", copy: true });
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        await settle();

        expect(m.isOpen).toBe(false);
        expect(body().textContent).toContain(firstLine("e2eeRecoverIntro_lock-missing"));
        expect(body().textContent).toContain(t("e2eeRecoverSafe"));
        // Every gentle way is offered: the copy, the recovery code, another device
        expect(sectionOf("e2eeRecoverCopyTitle")).toBeTruthy();
        expect(sectionOf("e2eeRecoverCodeTitle")).toBeTruthy();
        expect(sectionOf("e2eeRecoverElsewhereTitle").textContent).toContain(t("e2eeRecoverTrashHint"));
        // Building anew is folded away, last
        expect(body().querySelector("details summary")?.textContent).toBe(t("e2eeRecoverRebuildSummary"));
    });

    it("says what happened when the lock is damaged", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        raw.vaultLockService.downloadLockFile.mockResolvedValue("bad-lock");
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        await settle();
        expect(m.isOpen).toBe(false);
        expect(body().textContent).toContain(firstLine("e2eeRecoverIntro_lock-damaged"));
        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();
    });

    it("offers this device's copy when the password opens it but not the cloud's lock", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        raw.cryptoEngine.unlockVault.mockRejectedValue(new Error("wrong password"));
        raw.vaultLockService.loadCopy.mockResolvedValue("copy-blob");
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "present", data: "encrypted", copy: true });
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        await settle();
        const { button, passwords } = parts(m);
        await type(passwords()[0], GOOD);
        await press(button("e2eeUnlockButton"));
        await settle();

        expect(m.isOpen).toBe(false);
        expect(body().textContent).toContain(firstLine("e2eeRecoverIntro_lock-mismatch"));
    });

    it("links to the other ways from the unlock dialog", async () => {
        const { ctx } = makeCtx();
        const m = new E2EEUnlockModal(ctx.app, ctx);
        m.open();
        await settle();
        const link = m.contentEl.querySelector(".vault-syncer-recover-link a") as HTMLAnchorElement;
        expect(link.textContent).toBe(t("e2eeUnlockOtherWays"));
        link.click();
        await settle();
        expect(m.isOpen).toBe(false);
        expect(body().textContent).toContain(t("e2eeRecoverIntro_password-unknown"));
        // Forgot the password: the copy needs it too, so it is not offered
        expect(sectionOf("e2eeRecoverCopyTitle")).toBeUndefined();
    });

    it("puts this device's copy back only when it opens the vault's files", async () => {
        const { ctx, raw, notices, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "encrypted", copy: true });
        raw.vaultLockService.loadCopy.mockResolvedValue("copy-blob");
        new E2EEVaultRecoveryModal(ctx.app, ctx, "lock-missing").open();
        await settle();
        const box = sectionOf("e2eeRecoverCopyTitle");
        const pw = box.querySelector("input[type=password]")!;

        // The vault was set up again elsewhere: the old copy must not come back
        raw.vaultLockService.checkKey.mockResolvedValueOnce("mismatch");
        await type(pw, GOOD);
        await press(buttonIn(box, "e2eeRecoverCopyButton"));
        expect(box.textContent).toContain(t("e2eeRecoverCopyMismatch"));
        expect(raw.vaultLockService.uploadLockFile).not.toHaveBeenCalled();

        await press(buttonIn(box, "e2eeRecoverCopyButton"));
        expect(raw.vaultLockService.uploadLockFile).toHaveBeenCalledWith("copy-blob");
        expect(raw.cryptoEngine.unlockVault).toHaveBeenCalledWith("copy-blob", await hashPassword(GOOD));
        expect(notices).toEqual(["noticeE2EELockRestored"]);
    });

    it("never puts the copy into a vault made plain elsewhere meanwhile", async () => {
        const { ctx, raw, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "encrypted", copy: true });
        raw.vaultLockService.loadCopy.mockResolvedValue("copy-blob");
        new E2EEVaultRecoveryModal(ctx.app, ctx, "lock-missing").open();
        await settle();
        const box = sectionOf("e2eeRecoverCopyTitle");
        raw.vaultLockService.checkKey.mockResolvedValueOnce("plain");
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "plain", copy: true });
        await type(box.querySelector("input[type=password]")!, GOOD);
        await press(buttonIn(box, "e2eeRecoverCopyButton"));
        await settle();

        expect(raw.vaultLockService.uploadLockFile).not.toHaveBeenCalled();
        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();
        expect(body().textContent).toContain(firstLine("e2eeRecoverIntro_made-plain"));
        expect(buttonIn(body(), "e2eeRecoverFollowButton")).toBeTruthy();
    });

    it("writes a new lock only with a recovery code that opens the vault's files", async () => {
        const { ctx, raw, notices } = makeCtx();
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "encrypted", copy: false });
        new E2EEVaultRecoveryModal(ctx.app, ctx, "lock-missing").open();
        await settle();
        const box = sectionOf("e2eeRecoverCodeTitle");
        const [pw, confirm] = [...box.querySelectorAll("input[type=password]")];
        await type(pw, GOOD);
        await type(confirm, GOOD);
        const restore = buttonIn(box, "e2eeRecoveryRestoreButton");

        raw.vaultLockService.checkKey.mockResolvedValueOnce("mismatch");
        await type(box.querySelector("textarea")!, OTHER);
        await press(restore);
        expect(box.textContent).toContain(t("e2eeRecoverCodeMismatch"));
        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();
        expect(raw.vaultLockService.uploadLockFile).not.toHaveBeenCalled();

        await type(box.querySelector("textarea")!, CODE);
        await press(restore);
        expect(raw.vaultLockService.uploadLockFile).toHaveBeenCalledWith(`recovered:${CODE}:${await hashPassword(GOOD)}`);
        expect(notices).toEqual(["noticeE2EERecoveryComplete"]);
    });

    it("refuses a recovery code that does not open the vault in the recovery dialog too", async () => {
        const { ctx, raw } = makeCtx();
        raw.vaultLockService.checkKey.mockResolvedValue("mismatch");
        const m = new E2EERecoveryImportModal(ctx.app, ctx);
        m.open();
        const { el, button, passwords } = parts(m);
        const [pw, confirm] = passwords();
        await type(pw, GOOD);
        await type(confirm, GOOD);
        await type(el.querySelector("textarea")!, OTHER);
        await press(button("e2eeRecoveryRestoreButton"));

        expect(raw.cryptoEngine.unlockVault).not.toHaveBeenCalled();
        expect(raw.vaultLockService.uploadLockFile).not.toHaveBeenCalled();
        expect(el.textContent).toContain(t("e2eeRecoverCodeMismatch"));
        expect(m.isOpen).toBe(true);
    });

    it("builds the vault anew only after the user says they understand", async () => {
        const { ctx, raw, notices } = makeCtx();
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "encrypted", copy: false });
        const m = new E2EEVaultRecoveryModal(ctx.app, ctx, "lock-missing");
        m.open();
        await settle();
        const details = body().querySelector("details") as HTMLElement;
        const addon = buttonIn(details, "e2eeRecoverRebuildAddonButton");
        const plain = buttonIn(details, "e2eeRecoverRebuildPlainButton");
        const [pw, confirm] = [...details.querySelectorAll("input[type=password]")];
        await type(pw, GOOD);
        await type(confirm, GOOD);
        expect(addon.disabled).toBe(true);
        expect(plain.disabled).toBe(true);

        await toggle(details.querySelector("input[type=checkbox]")!, true);
        expect(plain.disabled).toBe(false);
        await press(addon);
        await settle();

        expect(raw.migrationService.startRebuild).toHaveBeenCalledWith("addon", await hashPassword(GOOD));
        expect(raw.migrationService.finalizeMigration).toHaveBeenCalledWith("rebuild-adapter");
        expect(notices).toEqual(["noticeE2EERebuilt"]);
        expect(m.isOpen).toBe(false);
    });

    it("keeps both rebuild buttons off while a rebuild runs, whatever is typed meanwhile", async () => {
        const { ctx, raw } = makeCtx();
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "encrypted", copy: false });
        let finish = () => {};
        raw.migrationService.runMigration.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
        new E2EEVaultRecoveryModal(ctx.app, ctx, "lock-missing").open();
        await settle();
        const details = body().querySelector("details") as HTMLElement;
        const addon = buttonIn(details, "e2eeRecoverRebuildAddonButton");
        const plain = buttonIn(details, "e2eeRecoverRebuildPlainButton");
        const [pw, confirm] = [...details.querySelectorAll("input[type=password]")];
        await type(pw, GOOD);
        await type(confirm, GOOD);
        await toggle(details.querySelector("input[type=checkbox]")!, true);
        void press(addon);
        await settle();

        await type(pw, GOOD + "x");
        await type(confirm, GOOD + "x");
        expect(addon.disabled).toBe(true);
        expect(plain.disabled).toBe(true);
        await press(plain);
        expect(raw.migrationService.startRebuild).toHaveBeenCalledTimes(1);
        finish();
        await settle();
    });

    it("can build the vault anew without the add-on, and this device follows", async () => {
        const { ctx, raw, notices } = makeCtx();
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "none", copy: false });
        new E2EEVaultRecoveryModal(ctx.app, ctx, "vault-empty").open();
        await settle();
        const details = body().querySelector("details") as HTMLElement;
        // An empty vault loses nothing: no confirmation needed
        expect(details.textContent).toContain(firstLine("e2eeRecoverRebuildDescEmpty"));
        await press(buttonIn(details, "e2eeRecoverRebuildPlainButton"));
        await settle();

        expect(raw.migrationService.startRebuild).toHaveBeenCalledWith("plain", null);
        expect(raw.followPlainVault).toHaveBeenCalled();
        expect(notices).toEqual(["noticeAddonStopped"]);
    });

    it("lets this device follow a vault made plain elsewhere", async () => {
        const { ctx, raw } = makeCtx();
        raw.vaultLockService.inspectVault.mockResolvedValue({ lock: "missing", data: "plain", copy: true });
        new E2EEVaultRecoveryModal(ctx.app, ctx, "made-plain").open();
        await settle();
        expect(body().textContent).not.toContain(t("e2eeRecoverRebuildSummary"));
        await press(buttonIn(body(), "e2eeRecoverFollowButton"));
        expect(raw.followPlainVault).toHaveBeenCalled();
    });

    it("tells the user to check the connection when the vault cannot be inspected", async () => {
        const { ctx, raw } = makeCtx();
        raw.vaultLockService.inspectVault.mockRejectedValue(new Error("offline"));
        new E2EEVaultRecoveryModal(ctx.app, ctx, "password-unknown").open();
        await settle();
        expect(body().textContent).toContain(firstLine("e2eeRecoverOffline"));
        expect(body().querySelector("button:not(.modal-close-button)")).toBeNull();
    });
});

describe("stop dialog", () => {
    it("asks for the current password and the user's understanding first", async () => {
        const { ctx, raw, notices, acceptPassword } = makeCtx();
        await acceptPassword(GOOD);
        const m = new E2EEStopModal(ctx.app, ctx);
        m.open();
        const { el, button, passwords } = parts(m);
        const stop = button("e2eeStopButton");
        expect(el.textContent).toContain(firstLine("e2eeStopDesc"));
        await type(passwords()[0], "wrong password here");
        expect(stop.disabled).toBe(true);
        await toggle(el.querySelector("input[type=checkbox]")!, true);
        await press(stop);
        expect(el.textContent).toContain(t("e2eeUnlockFailed"));
        expect(raw.migrationService.startDecryption).not.toHaveBeenCalled();

        await type(passwords()[0], GOOD);
        await press(stop);
        expect(raw.migrationService.startDecryption).toHaveBeenCalled();
        expect(raw.migrationService.finalizeMigration).toHaveBeenCalledWith("plain-adapter");
        expect(raw.followPlainVault).toHaveBeenCalled();
        expect(notices).toEqual(["noticeAddonStopped"]);
        expect(m.isOpen).toBe(false);
    });
});
