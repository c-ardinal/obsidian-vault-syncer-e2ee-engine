import { Modal, Setting, App, Notice, ButtonComponent, TextAreaComponent } from "obsidian";
import { hashPassword } from "../encryption/crypto-primitives";
import { isPasswordAcceptable } from "../encryption/password-policy";
import type { E2EEPluginContext, MigrationProgress } from "../interfaces";
import {
    addPasswordInput,
    addPasswordRuleHint,
    createAsciiWarning,
    renderStrengthIndicator,
} from "./password-field";
import { createErrorLine, formatError, setTextWithBreaks } from "./dialog-parts";
import { recoverySituation, recoverWithCheckedCode, type RecoverySituation } from "./recovery-checks";

export { createErrorLine, formatError, setTextWithBreaks };

/**
 * Migration Setup Modal
 */
export class E2EESetupModal extends Modal {
    private password = "";
    private progressBar!: HTMLDivElement;
    private statusText!: HTMLDivElement;
    private fileText!: HTMLDivElement;
    private statsText!: HTMLDivElement;
    private startTime: number = 0;
    private lastLogTime: number = 0;
    private passwordInput?: HTMLInputElement;
    private strengthIndicator?: HTMLDivElement;
    private startBtn?: ButtonComponent;
    private showAsciiWarning?: (visible: boolean) => void;

    constructor(
        app: App,
        private ctx: E2EEPluginContext,
    ) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl("h2", { text: this.ctx.t("e2eeSetupTitle") });

        const desc = contentEl.createEl("p");
        setTextWithBreaks(desc, this.ctx.t("e2eeSetupDesc"));

        // Check for active or interrupted migration
        const { migrationService } = this.ctx;

        if (migrationService && migrationService.isMigrating) {
            contentEl.createEl("div", {
                text: this.ctx.t("e2eeSetupMigratingBg"),
                cls: "vault-syncer-warning",
            });
            const p = migrationService.currentProgress;
            if (p) {
                contentEl.createEl("div", { text: `${p.current} / ${p.total} files` });
            }
            return;
        }

        // Check for interrupted
        this.checkInterrupted(contentEl);

        // Password input with show/hide toggle
        this.passwordInput = addPasswordInput({
            container: contentEl,
            t: (k) => this.ctx.t(k),
            label: this.ctx.t("e2eeSetupPasswordLabel"),
            descKey: "e2eeSetupPasswordDesc",
            autocomplete: "new-password",
            onPasswordChange: (pw) => {
                this.password = pw;
                this.updateButtonState();
                if (this.strengthIndicator) {
                    renderStrengthIndicator(
                        this.strengthIndicator, pw,
                        this.ctx.checkPasswordStrength, (k) => this.ctx.t(k),
                    );
                }
            },
            onAsciiViolation: (violated) => this.showAsciiWarning?.(violated),
        });

        // ASCII-only warning (hidden by default)
        this.showAsciiWarning = createAsciiWarning(contentEl, (k) => this.ctx.t(k));

        // Length, strength and allowed characters hint
        addPasswordRuleHint(contentEl, (k) => this.ctx.t(k));

        // Password strength indicator
        this.strengthIndicator = contentEl.createDiv({ cls: "vault-syncer-password-strength" });

        // Progress UI (initially hidden)
        const mgContainer = contentEl.createDiv({ cls: "vault-syncer-migration-container" });
        const barWrapper = mgContainer.createDiv({ cls: "vault-syncer-progress-wrapper" });
        this.progressBar = barWrapper.createDiv({ cls: "vault-syncer-progress-bar" });
        this.statusText = mgContainer.createDiv({ cls: "vault-syncer-migration-status" });
        this.fileText = mgContainer.createDiv({ cls: "vault-syncer-migration-file" });
        this.statsText = mgContainer.createDiv({ cls: "vault-syncer-migration-status" });
        mgContainer.hide();

        // Start Migration button (disabled until the password meets the policy)
        new Setting(contentEl).addButton((btn) => {
            this.startBtn = btn;
            btn.setButtonText(this.ctx.t("e2eeSetupStartButton"))
                .setCta()
                .setDisabled(true)
                .onClick(async () => {
                    const closeBtn = this.modalEl.querySelector(
                        ".modal-close-button",
                    ) as HTMLElement;
                    if (closeBtn) closeBtn.style.display = "none";
                    if (this.passwordInput) this.passwordInput.disabled = true;

                    // Prevent closing on outside click
                    (this as any).closeOnOutsideClick = false;
                    const bg = this.containerEl.querySelector(".modal-bg") as HTMLElement;
                    if (bg) bg.style.pointerEvents = "none";

                    mgContainer.show();
                    btn.setDisabled(true);
                    btn.setButtonText(this.ctx.t("e2eeSetupMigratingButton"));
                    this.startTime = Date.now();
                    this.lastLogTime = 0;

                    try {
                        const hashedPassword = await hashPassword(this.password);

                        this.ctx.setCurrentTrigger("migration");
                        await this.ctx.notify("noticeMigrationStarted");

                        const adapter =
                            await this.ctx.migrationService.startMigration(hashedPassword);

                        await this.ctx.migrationService.runMigration(
                            adapter,
                            (p: MigrationProgress) => {
                                const percent = Math.round((p.current / p.total) * 100);
                                this.progressBar.style.width = `${percent}%`;
                                this.statusText.setText(
                                    `${p.current} / ${p.total} (${percent}%)`,
                                );
                                this.fileText.setText(p.fileName);

                                const elapsedSec = (Date.now() - this.startTime) / 1000;
                                if (elapsedSec > 1 && p.current > 0) {
                                    const speed = p.current / elapsedSec;
                                    const remaining = p.total - p.current;
                                    const etaSec = Math.round(remaining / speed);

                                    const etaMin = Math.floor(etaSec / 60);
                                    const etaRemainSec = etaSec % 60;
                                    const etaStr =
                                        etaMin > 0 ? `${etaMin}m ${etaRemainSec}s` : `${etaSec}s`;

                                    const completionTime = new Date(
                                        Date.now() + etaSec * 1000,
                                    ).toLocaleTimeString([], {
                                        hour: "2-digit",
                                        minute: "2-digit",
                                        second: "2-digit",
                                    });

                                    const statsMsg = `ETA: ${etaStr} (${completionTime})`;
                                    this.statsText.setText(statsMsg);

                                    const now = Date.now();
                                    if (now - this.lastLogTime > 10000) {
                                        this.ctx.log(
                                            `Migration: ${percent}% (${p.current}/${p.total}). ${statsMsg}`,
                                            "info",
                                        );
                                        this.lastLogTime = now;
                                    }
                                }
                            },
                        );

                        this.statusText.setText(this.ctx.t("e2eeSetupFinalizing"));
                        this.fileText.setText("");
                        this.statsText.setText(this.ctx.t("e2eeSetupSwapping"));

                        await this.ctx.migrationService.finalizeMigration(adapter);

                        // Save the password for auto-unlock only when the user turned it on.
                        // Setup has no such toggle, so this is off unless already enabled.
                        if (this.ctx.settings.e2eeAutoUnlock && this.ctx.secureStorage) {
                            try {
                                await this.ctx.secureStorage.setExtraSecret(
                                    "e2ee-password",
                                    hashedPassword,
                                );
                                await this.ctx.log(
                                    "E2EE Password saved to SecureStorage.",
                                    "info",
                                );
                            } catch (err) {
                                console.error("Failed to save password to SecureStorage", err);
                                await this.ctx.notify("e2eeSetupKeychainFailed");
                            }
                        } else if (this.ctx.secureStorage) {
                            // A password saved for an earlier vault must not linger here.
                            try {
                                await this.ctx.secureStorage.removeExtraSecret("e2ee-password");
                            } catch (_) { /* non-critical */ }
                        }

                        this.ctx.settings.e2eeEnabled = true;
                        await this.ctx.saveSettings();
                        await this.ctx.notify("noticeMigrationComplete");
                        this.close();
                        this.ctx.refreshSettingsUI?.();
                        // The one time the code is shown without asking for the password again
                        new E2EERecoveryExportModal(this.app, this.ctx, "after-setup").open();
                    } catch (e: unknown) {
                        const closeBtn = this.modalEl.querySelector(
                            ".modal-close-button",
                        ) as HTMLElement;
                        if (closeBtn) closeBtn.style.display = "";

                        (this as any).closeOnOutsideClick = true;
                        const bg = this.containerEl.querySelector(".modal-bg") as HTMLElement;
                        if (bg) bg.style.pointerEvents = "";

                        if (this.passwordInput) this.passwordInput.disabled = false;

                        await this.ctx.log(
                            `Migration failed: ${formatError(e)}`,
                            "error",
                        );
                        await this.ctx.notify("noticeMigrationFailed");
                        console.error(e);
                        btn.setDisabled(false);
                        btn.setButtonText(this.ctx.t("e2eeSetupStartButton"));
                        this.statusText.setText(this.ctx.t("e2eeSetupError"));
                        this.statsText.setText("");
                    }
                });
        });
    }

    private updateButtonState() {
        if (this.startBtn) {
            this.startBtn.setDisabled(
                !isPasswordAcceptable(this.password, this.ctx.checkPasswordStrength),
            );
        }
    }

    async checkInterrupted(contentEl: HTMLElement) {
        const { migrationService } = this.ctx;
        if (!migrationService) return;

        const interrupted = await migrationService.checkForInterruptedMigration();
        if (interrupted) {
            contentEl.empty();
            contentEl.createEl("h2", { text: this.ctx.t("e2eeInterruptedTitle") });

            const desc = contentEl.createEl("div", { cls: "vault-syncer-warning" });
            setTextWithBreaks(desc, this.ctx.t("e2eeInterruptedDesc"));

            new Setting(contentEl)
                .setName(this.ctx.t("e2eeInterruptedCleanLabel"))
                .setDesc(this.ctx.t("e2eeInterruptedCleanDesc"))
                .addButton((btn) =>
                    btn
                        .setButtonText(this.ctx.t("e2eeInterruptedResetButton"))
                        .setCta()
                        .onClick(async () => {
                            btn.setDisabled(true);
                            btn.setButtonText(this.ctx.t("e2eeInterruptedCleaning"));
                            try {
                                await migrationService.cancelMigration();
                                await this.ctx.notify("e2eeInterruptedDone");
                                this.close();
                            } catch (e: unknown) {
                                await this.ctx.log(
                                    `[E2EE] Cleanup failed: ${formatError(e)}`, "error",
                                );
                                new Notice(formatError(e));
                            }
                        }),
                );
        }
    }
}

/**
 * Unlock Modal
 */
export class E2EEUnlockModal extends Modal {
    private password = "";
    private passwordInput?: HTMLInputElement;
    private autoUnlock = false;
    private showAsciiWarning?: (visible: boolean) => void;

    constructor(
        app: App,
        private ctx: E2EEPluginContext,
    ) {
        super(app);
        this.autoUnlock = !!this.ctx.settings?.e2eeAutoUnlock;
    }

    /** Closes this dialog and opens the calm recovery screen instead */
    private toRecovery(situation: RecoverySituation): void {
        this.close();
        void this.ctx.cryptoEngine.showRecoveryOptionsModal(this.ctx, situation);
    }

    /**
     * The cloud vault cannot be unlocked the usual way (no lock, damaged lock,
     * no longer uses the add-on): the recovery screen comes up instead of a
     * password field that can never succeed. Offline: the usual dialog stays.
     */
    private async checkSituation(): Promise<void> {
        let situation: RecoverySituation | null = null;
        try {
            situation = await recoverySituation(this.ctx);
        } catch {
            return;
        }
        if (situation && this.opened) this.toRecovery(situation);
    }

    private opened = false;

    onClose() {
        this.opened = false;
    }

    onOpen() {
        const { contentEl } = this;
        this.opened = true;
        contentEl.empty();
        contentEl.createEl("h2", { text: this.ctx.t("e2eeUnlockTitle") });
        void this.checkSituation();
        this.passwordInput = addPasswordInput({
            container: contentEl,
            t: (k) => this.ctx.t(k),
            label: this.ctx.t("e2eeUnlockPasswordLabel"),
            autocomplete: "current-password",
            onPasswordChange: (pw) => {
                this.password = pw;
            },
            onAsciiViolation: (violated) => this.showAsciiWarning?.(violated),
        });

        // ASCII-only warning (hidden by default)
        this.showAsciiWarning = createAsciiWarning(contentEl, (k) => this.ctx.t(k));
        const showError = createErrorLine(contentEl);
        new Setting(contentEl)
            .setName(this.ctx.t("e2eeUnlockAutoUnlock"))
            .addToggle((toggle) => {
                toggle.setValue(this.autoUnlock);
                toggle.onChange((v) => (this.autoUnlock = v));
            });
        new Setting(contentEl).addButton((btn) =>
            btn
                .setButtonText(this.ctx.t("e2eeUnlockButton"))
                .setCta()
                .onClick(async () => {
                    showError("");
                    let blob: string;
                    try {
                        blob = await this.ctx.vaultLockService.downloadLockFile();
                    } catch (e) {
                        // No lock on the cloud: the recovery screen says what happened
                        // and offers the ways out. Otherwise offline: nothing was checked.
                        const situation = await recoverySituation(this.ctx).catch(() => null);
                        if (situation) {
                            this.toRecovery(situation);
                            return;
                        }
                        showError(`${this.ctx.t("e2eeRecoveryVerifyError")} ${formatError(e)}`);
                        console.error(e);
                        return;
                    }
                    if (!this.ctx.cryptoEngine.isLockFormatValid(blob)) {
                        this.toRecovery("lock-damaged");
                        return;
                    }
                    try {
                        const hashedPassword = await hashPassword(this.password);
                        await this.ctx.cryptoEngine.unlockVault(
                            blob,
                            hashedPassword,
                        );
                        // Opened with the password: this device's copy from now on (a lock
                        // only read is not kept, it may be one this device cannot open).
                        // The copy is a reserve: failing to save it is not a failed unlock.
                        await this.ctx.vaultLockService.keepOpenedCopy(blob).catch((err) =>
                            this.ctx.log(`E2EE: could not keep this device's copy of the vault-lock: ${err}`, "warn"),
                        );
                        // Old (v1) lock files use a fast, unsalted outer key that allows
                        // offline password guessing. Re-save in the v2 format once unlocked.
                        if (this.ctx.cryptoEngine.needsLockMigration?.()) {
                            try {
                                const upgraded =
                                    await this.ctx.cryptoEngine.updatePassword(hashedPassword);
                                await this.ctx.vaultLockService.uploadLockFile(upgraded);
                                await this.ctx.log(
                                    "E2EE: vault-lock upgraded to the v2 key format.",
                                    "info",
                                );
                            } catch (err) {
                                await this.ctx.log(
                                    `E2EE: vault-lock upgrade failed, will retry next unlock: ${err}`,
                                    "warn",
                                );
                            }
                        }
                        await this.ctx.notify("e2eeUnlockSuccess");

                        // Sync auto-unlock setting (non-critical, don't block unlock)
                        try {
                            this.ctx.settings.e2eeAutoUnlock = this.autoUnlock;
                            await this.ctx.saveSettings();

                            if (this.autoUnlock && this.ctx.secureStorage) {
                                await this.ctx.secureStorage.setExtraSecret(
                                    "e2ee-password",
                                    hashedPassword,
                                );
                            } else if (!this.autoUnlock && this.ctx.secureStorage) {
                                await this.ctx.secureStorage.removeExtraSecret(
                                    "e2ee-password",
                                );
                            }
                        } catch (err) {
                            console.error("Failed to save auto-unlock preference", err);
                        }

                        this.close();
                        this.ctx.refreshSettingsUI?.();
                    } catch (e) {
                        // The password may open this device's copy of the lock but not
                        // the cloud's (changed on another device, or the cloud's copy
                        // is damaged): the recovery screen offers the copy back.
                        if (await this.opensLocalCopy(blob)) {
                            this.toRecovery("lock-mismatch");
                            return;
                        }
                        showError(this.ctx.t("e2eeUnlockFailed"));
                        await this.ctx.notify("e2eeUnlockFailed");
                        console.error(e);
                    }
                }),
        );
        // Forgot the password, or the usual way does not work: every other way
        const other = contentEl.createEl("p", { cls: "vault-syncer-recover-link" });
        const link = other.createEl("a", { text: this.ctx.t("e2eeUnlockOtherWays"), href: "#" });
        link.addEventListener("click", (ev) => {
            ev.preventDefault();
            this.toRecovery("password-unknown");
        });
    }

    /** The password opens this device's copy of the lock, and the copy differs from the cloud's */
    private async opensLocalCopy(cloudBlob: string): Promise<boolean> {
        try {
            const copy = await this.ctx.vaultLockService.loadCopy();
            if (!copy || copy === cloudBlob) return false;
            await this.ctx.cryptoEngine.probeLock(copy, await hashPassword(this.password));
            return true;
        } catch {
            return false;
        }
    }
}

/**
 * Password Change Modal
 */
/**
 * The current password is asked first: an unlocked vault alone is not enough
 * (with auto-unlock on, anyone at the device could set a password of their
 * own and then read the recovery code with it).
 */
export class E2EEPasswordChangeModal extends Modal {
    private currentPassword = "";
    private newPassword = "";
    private confirmPassword = "";
    private passwordInput?: HTMLInputElement;
    private strengthIndicator?: HTMLDivElement;
    private changeBtn?: ButtonComponent;
    private showAsciiWarning?: (visible: boolean) => void;

    constructor(
        app: App,
        private ctx: E2EEPluginContext,
    ) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl("h2", { text: this.ctx.t("e2eeChangePasswordTitle") });

        const desc = contentEl.createEl("p");
        setTextWithBreaks(desc, this.ctx.t("e2eeChangePasswordDesc"));

        addPasswordInput({
            container: contentEl,
            t: (k) => this.ctx.t(k),
            label: this.ctx.t("e2eeChangePasswordCurrentLabel"),
            autocomplete: "current-password",
            onPasswordChange: (pw) => {
                this.currentPassword = pw;
                this.updateButtonState();
            },
        });

        // New password input with show/hide toggle
        this.passwordInput = addPasswordInput({
            container: contentEl,
            t: (k) => this.ctx.t(k),
            label: this.ctx.t("e2eeChangePasswordNewLabel"),
            autocomplete: "new-password",
            onPasswordChange: (pw) => {
                this.newPassword = pw;
                this.updateButtonState();
                if (this.strengthIndicator) {
                    renderStrengthIndicator(
                        this.strengthIndicator, pw,
                        this.ctx.checkPasswordStrength, (k) => this.ctx.t(k),
                    );
                }
            },
            onAsciiViolation: (violated) => this.showAsciiWarning?.(violated),
        });

        // ASCII-only warning (hidden by default)
        this.showAsciiWarning = createAsciiWarning(contentEl, (k) => this.ctx.t(k));
        addPasswordRuleHint(contentEl, (k) => this.ctx.t(k));

        // Password strength indicator
        this.strengthIndicator = contentEl.createDiv({ cls: "vault-syncer-password-strength" });

        // Confirm password
        new Setting(contentEl)
            .setName(this.ctx.t("e2eeChangePasswordConfirmLabel"))
            .addText((text) => {
                text.inputEl.type = "password";
                text.inputEl.setAttribute("autocomplete", "new-password");
                text.onChange((v) => {
                    this.confirmPassword = v;
                    this.updateButtonState();
                });
            });

        const showError = createErrorLine(contentEl);

        // Change Password button
        new Setting(contentEl).addButton((btn) => {
            this.changeBtn = btn;
            btn.setButtonText(this.ctx.t("e2eeChangePasswordButton"))
                .setCta()
                .setDisabled(true)
                .onClick(async () => {
                    btn.setDisabled(true);
                    btn.setButtonText("...");
                    showError("");
                    let current: boolean;
                    try {
                        const blob = await this.ctx.vaultLockService.downloadLockFile();
                        current = await this.ctx.cryptoEngine.verifyPassword(
                            blob,
                            await hashPassword(this.currentPassword),
                        );
                    } catch (e) {
                        // The lock file could not be read (offline): the password was not checked
                        const message = `${this.ctx.t("e2eeRecoveryVerifyError")} ${formatError(e)}`;
                        showError(message);
                        new Notice(message);
                        btn.setButtonText(this.ctx.t("e2eeChangePasswordButton"));
                        this.updateButtonState();
                        return;
                    }
                    if (!current) {
                        showError(this.ctx.t("e2eeUnlockFailed"));
                        await this.ctx.notify("e2eeUnlockFailed");
                        btn.setButtonText(this.ctx.t("e2eeChangePasswordButton"));
                        this.updateButtonState();
                        return;
                    }
                    try {
                        const hashedPassword = await hashPassword(this.newPassword);
                        const newBlob = await this.ctx.cryptoEngine.updatePassword(hashedPassword);

                        await this.ctx.vaultLockService.uploadLockFile(newBlob);

                        // Update saved auto-unlock password if enabled
                        if (this.ctx.settings.e2eeAutoUnlock && this.ctx.secureStorage) {
                            try {
                                await this.ctx.secureStorage.setExtraSecret(
                                    "e2ee-password", hashedPassword,
                                );
                            } catch (_) { /* non-critical */ }
                        }

                        await this.ctx.notify("noticeE2EEPasswordChanged");
                        this.close();
                    } catch (e: unknown) {
                        new Notice(`Error: ${formatError(e)}`);
                        btn.setDisabled(false);
                        btn.setButtonText(this.ctx.t("e2eeChangePasswordButton"));
                    }
                });
        });
    }

    private updateButtonState() {
        if (this.changeBtn) {
            const valid = this.currentPassword.length > 0
                && isPasswordAcceptable(this.newPassword, this.ctx.checkPasswordStrength)
                && this.newPassword === this.confirmPassword;
            this.changeBtn.setDisabled(!valid);
        }
    }
}

/**
 * Recovery Code Export Modal
 *
 * The code is the vault's key itself, so it is shown in two cases only: right
 * after setup (the password was just entered), and after the password is
 * entered again. An unlocked vault alone is not enough: with auto-unlock on,
 * anyone at the device could otherwise read it.
 */
export class E2EERecoveryExportModal extends Modal {
    private password = "";

    constructor(
        app: App,
        private ctx: E2EEPluginContext,
        private mode: "verify" | "after-setup" = "verify",
    ) {
        super(app);
    }

    async onOpen() {
        if (this.mode === "after-setup") await this.showCode();
        else this.askPassword();
    }

    onClose() {
        this.contentEl.empty();
    }

    private renderHeader(descKey: string): void {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl("h2", { text: this.ctx.t("e2eeRecoveryExportTitle") });
        contentEl.createEl("p", { text: this.ctx.t(descKey) });
    }

    private askPassword(): void {
        const { contentEl } = this;
        this.renderHeader("e2eeRecoveryVerifyDesc");
        let showAsciiWarning: ((visible: boolean) => void) | undefined;
        const input = addPasswordInput({
            container: contentEl,
            t: (k) => this.ctx.t(k),
            label: this.ctx.t("e2eeUnlockPasswordLabel"),
            autocomplete: "current-password",
            onPasswordChange: (pw) => {
                this.password = pw;
            },
            onAsciiViolation: (violated) => showAsciiWarning?.(violated),
        });
        showAsciiWarning = createAsciiWarning(contentEl, (k) => this.ctx.t(k));
        const showError = createErrorLine(contentEl);

        let busy = false;
        const confirm = async (btn: ButtonComponent) => {
            if (busy || !this.password) return;
            busy = true;
            btn.setDisabled(true);
            showError("");
            try {
                const blob = await this.ctx.vaultLockService.downloadLockFile();
                const ok = await this.ctx.cryptoEngine.verifyPassword(
                    blob,
                    await hashPassword(this.password),
                );
                if (!ok) {
                    showError(this.ctx.t("e2eeUnlockFailed"));
                    await this.ctx.notify("e2eeUnlockFailed");
                    return;
                }
                this.password = "";
                await this.showCode();
            } catch (e) {
                // The lock file could not be read (offline): the password was not checked
                const message = `${this.ctx.t("e2eeRecoveryVerifyError")} ${formatError(e)}`;
                showError(message);
                new Notice(message);
            } finally {
                busy = false;
                btn.setDisabled(false);
            }
        };
        new Setting(contentEl).addButton((btn) => {
            btn.setButtonText(this.ctx.t("e2eeRecoveryVerifyButton"))
                .setCta()
                .onClick(() => confirm(btn));
            input.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter" && !ev.isComposing) void confirm(btn);
            });
        });
    }

    private async showCode(): Promise<void> {
        const { contentEl } = this;
        this.renderHeader(
            this.mode === "after-setup" ? "e2eeRecoverySetupDesc" : "e2eeRecoveryExportDesc",
        );

        // Warning banner
        const warningEl = contentEl.createDiv({ cls: "vault-syncer-recovery-warning" });
        warningEl.style.cssText = "background:var(--background-modifier-error);padding:8px 12px;border-radius:4px;margin-bottom:12px;";
        warningEl.setText(this.ctx.t("e2eeRecoveryWarning"));

        const engine = this.ctx.cryptoEngine;

        // Recovery code (read-only textarea)
        const code = await engine.exportRecoveryCode();
        const codeArea = contentEl.createEl("textarea");
        codeArea.value = code;
        codeArea.readOnly = true;
        codeArea.rows = 2;
        codeArea.style.cssText = "width:100%;font-family:monospace;font-size:14px;margin-bottom:8px;";

        // Key fingerprint
        const fp = await engine.getKeyFingerprint();
        contentEl.createEl("div", {
            text: `Key Fingerprint: ${fp}`,
            cls: "setting-item-description",
        });

        // Copy + Close buttons
        new Setting(contentEl)
            .addButton((btn) =>
                btn.setButtonText(this.ctx.t("e2eeRecoveryCopy")).onClick(() => {
                    navigator.clipboard.writeText(code);
                    btn.setButtonText(this.ctx.t("e2eeRecoveryCopied"));
                    setTimeout(() => btn.setButtonText(this.ctx.t("e2eeRecoveryCopy")), 2000);
                }),
            )
            .addButton((btn) =>
                btn.setButtonText(this.ctx.t("e2eeRecoveryClose")).onClick(() => this.close()),
            );
    }
}

/**
 * Recovery Code Import (Restore) Modal
 */
export class E2EERecoveryImportModal extends Modal {
    private recoveryCode = "";
    private newPassword = "";
    private confirmPassword = "";
    private passwordInput?: HTMLInputElement;
    private strengthIndicator?: HTMLDivElement;
    private restoreBtn?: ButtonComponent;
    private showAsciiWarning?: (visible: boolean) => void;

    constructor(
        app: App,
        private ctx: E2EEPluginContext,
    ) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl("h2", { text: this.ctx.t("e2eeRecoveryImportTitle") });
        contentEl.createEl("p", { text: this.ctx.t("e2eeRecoveryImportDesc") });

        // Recovery code input
        new Setting(contentEl)
            .setName(this.ctx.t("e2eeRecoveryCodeLabel"))
            .addTextArea((text: TextAreaComponent) => {
                text.inputEl.rows = 2;
                text.inputEl.style.cssText = "width:100%;font-family:monospace;";
                text.onChange((val: string) => {
                    this.recoveryCode = val.trim();
                    this.updateButtonState();
                });
            });

        // New password
        this.passwordInput = addPasswordInput({
            container: contentEl,
            t: (k) => this.ctx.t(k),
            label: this.ctx.t("e2eeChangePasswordNewLabel"),
            autocomplete: "new-password",
            onPasswordChange: (pw) => {
                this.newPassword = pw;
                this.updateButtonState();
                if (this.strengthIndicator) {
                    renderStrengthIndicator(
                        this.strengthIndicator, pw,
                        this.ctx.checkPasswordStrength, (k) => this.ctx.t(k),
                    );
                }
            },
            onAsciiViolation: (violated) => this.showAsciiWarning?.(violated),
        });

        // ASCII-only warning
        this.showAsciiWarning = createAsciiWarning(contentEl, (k) => this.ctx.t(k));
        addPasswordRuleHint(contentEl, (k) => this.ctx.t(k));

        // Password strength indicator
        this.strengthIndicator = contentEl.createDiv({ cls: "vault-syncer-password-strength" });

        // Confirm password
        new Setting(contentEl)
            .setName(this.ctx.t("e2eeChangePasswordConfirmLabel"))
            .addText((text) => {
                text.inputEl.type = "password";
                text.inputEl.setAttribute("autocomplete", "new-password");
                text.onChange((v) => {
                    this.confirmPassword = v;
                    this.updateButtonState();
                });
            });

        const showError = createErrorLine(contentEl);
        // Restore button
        new Setting(contentEl).addButton((btn) => {
            this.restoreBtn = btn;
            btn.setButtonText(this.ctx.t("e2eeRecoveryRestoreButton"))
                .setCta()
                .setDisabled(true)
                .onClick(async () => {
                    btn.setDisabled(true);
                    btn.setButtonText("...");
                    showError("");
                    try {
                        // Written into the lock only when the code opens the vault's files:
                        // a wrong code would leave every device unable to open the vault.
                        const result = await recoverWithCheckedCode(
                            this.ctx, this.recoveryCode, this.newPassword,
                        );
                        if (result === "mismatch" || result === "invalid") {
                            showError(this.ctx.t(
                                result === "mismatch" ? "e2eeRecoverCodeMismatch" : "e2eeRecoverCodeInvalid",
                            ));
                        } else {
                            this.close();
                            this.ctx.refreshSettingsUI?.();
                            return;
                        }
                    } catch (e: unknown) {
                        showError(`${this.ctx.t("e2eeRecoverFailed")} ${formatError(e)}`);
                    }
                    btn.setButtonText(this.ctx.t("e2eeRecoveryRestoreButton"));
                    this.updateButtonState();
                });
        });
    }

    private updateButtonState() {
        if (this.restoreBtn) {
            // Pre-validate Base64 format: 32 bytes → 44 chars Base64 (with padding)
            const isValidBase64 = /^[A-Za-z0-9+/]+=*$/.test(this.recoveryCode)
                && this.recoveryCode.length >= 40
                && this.recoveryCode.length <= 48;
            const valid = isValidBase64
                && isPasswordAcceptable(this.newPassword, this.ctx.checkPasswordStrength)
                && this.newPassword === this.confirmPassword;
            this.restoreBtn.setDisabled(!valid);
        }
    }
}
