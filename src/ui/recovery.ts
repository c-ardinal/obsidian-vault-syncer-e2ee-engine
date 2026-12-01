import { Modal, Setting, App, ButtonComponent } from "obsidian";
import { hashPassword } from "../encryption/crypto-primitives";
import { isPasswordAcceptable } from "../encryption/password-policy";
import type { E2EEPluginContext, MigrationProgress, VaultInspection } from "../interfaces";
import { addPasswordInput, addPasswordRuleHint, createAsciiWarning } from "./password-field";
import { createErrorLine, formatError, setTextWithBreaks } from "./dialog-parts";
import { E2EERecoveryExportModal } from "./modals";
import { recoverWithCheckedCode, type RecoverySituation } from "./recovery-checks";

export { recoverySituation, recoverWithCheckedCode, type RecoverySituation } from "./recovery-checks";

/**
 * Progress of a run that builds the vault anew (rebuild, stop): the same bar as
 * the setup dialog. The dialog cannot be closed while it runs.
 */
class RunProgress {
    private bar: HTMLDivElement;
    private status: HTMLDivElement;
    private file: HTMLDivElement;
    private box: HTMLDivElement;

    constructor(private modal: Modal, container: HTMLElement) {
        this.box = container.createDiv({ cls: "vault-syncer-migration-container" });
        const wrap = this.box.createDiv({ cls: "vault-syncer-progress-wrapper" });
        this.bar = wrap.createDiv({ cls: "vault-syncer-progress-bar" });
        this.status = this.box.createDiv({ cls: "vault-syncer-migration-status" });
        this.file = this.box.createDiv({ cls: "vault-syncer-migration-file" });
        this.box.hide();
    }

    private hold(on: boolean): void {
        const close = this.modal.modalEl.querySelector(".modal-close-button") as HTMLElement | null;
        if (close) close.style.display = on ? "none" : "";
        const bg = this.modal.containerEl.querySelector(".modal-bg") as HTMLElement | null;
        if (bg) bg.style.pointerEvents = on ? "none" : "";
    }

    async run(ctx: E2EEPluginContext, start: () => Promise<unknown>): Promise<void> {
        this.box.show();
        this.hold(true);
        try {
            const adapter = await start();
            await ctx.migrationService.runMigration(adapter, (p: MigrationProgress) => {
                const percent = p.total > 0 ? Math.round((p.current / p.total) * 100) : 100;
                this.bar.style.width = `${percent}%`;
                this.status.setText(`${p.current} / ${p.total} (${percent}%)`);
                this.file.setText(p.fileName);
            });
            this.status.setText(ctx.t("e2eeSetupFinalizing"));
            this.file.setText("");
            await ctx.migrationService.finalizeMigration(adapter);
        } finally {
            this.hold(false);
        }
    }
}

/**
 * The calm way back when the vault cannot be unlocked the usual way: what
 * happened, that nothing on this device is lost, and every way out, the
 * gentle ones first. Building the vault anew comes last and asks first.
 */
export class E2EEVaultRecoveryModal extends Modal {
    private found: VaultInspection | null = null;

    constructor(
        app: App,
        private ctx: E2EEPluginContext,
        private situation: RecoverySituation,
    ) {
        super(app);
    }

    private t(key: string): string {
        return this.ctx.t(key);
    }

    onOpen(): void {
        void this.render();
    }

    private async render(): Promise<void> {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl("h2", { text: this.t("e2eeRecoverTitle") });
        try {
            this.found = await this.ctx.vaultLockService.inspectVault();
        } catch (e) {
            // Offline: nothing can be told about the cloud vault now
            const p = contentEl.createEl("p");
            setTextWithBreaks(p, this.t("e2eeRecoverOffline"));
            await this.ctx.log(`E2EE: the cloud vault could not be inspected: ${formatError(e)}`, "warn");
            return;
        }
        const intro = contentEl.createEl("p");
        setTextWithBreaks(intro, this.t(`e2eeRecoverIntro_${this.situation}`));
        contentEl.createEl("p", { text: this.t("e2eeRecoverSafe"), cls: "vault-syncer-recover-safe" });

        if (this.situation === "made-plain") {
            this.renderMadePlain(contentEl);
            return;
        }
        if (this.found.copy && this.situation !== "password-unknown") this.renderCopy(contentEl);
        this.renderCode(contentEl);
        this.renderHints(contentEl);
        this.renderRebuild(contentEl);
    }

    /** Heading and description of one way out */
    private section(container: HTMLElement, title: string, desc: string): HTMLElement {
        const box = container.createDiv({ cls: "vault-syncer-recover-option" });
        box.createEl("h3", { text: title });
        const p = box.createEl("p");
        setTextWithBreaks(p, desc);
        return box;
    }

    private done(): void {
        this.close();
        this.ctx.refreshSettingsUI?.();
    }

    /** This device's copy of the vault-lock goes back, checked against the vault's files first */
    private renderCopy(container: HTMLElement): void {
        const box = this.section(container, this.t("e2eeRecoverCopyTitle"), this.t("e2eeRecoverCopyDesc"));
        let password = "";
        addPasswordInput({
            container: box,
            t: (k) => this.t(k),
            label: this.t("e2eeUnlockPasswordLabel"),
            autocomplete: "current-password",
            onPasswordChange: (pw) => (password = pw),
        });
        const showError = createErrorLine(box);
        new Setting(box).addButton((btn) =>
            btn
                .setButtonText(this.t("e2eeRecoverCopyButton"))
                .setCta()
                .onClick(async () => {
                    showError("");
                    btn.setDisabled(true);
                    try {
                        const copy = await this.ctx.vaultLockService.loadCopy();
                        if (!copy) {
                            showError(this.t("e2eeRecoverCopyGone"));
                            return;
                        }
                        const hashed = await hashPassword(password);
                        let probe;
                        try {
                            probe = await this.ctx.cryptoEngine.probeLock(copy, hashed);
                        } catch {
                            showError(this.t("e2eeUnlockFailed"));
                            return;
                        }
                        const check = await this.ctx.vaultLockService.checkKey(probe);
                        if (check === "plain") {
                            // Made plain elsewhere meanwhile: a lock must not go into it
                            this.situation = "made-plain";
                            await this.render();
                            return;
                        }
                        if (check === "mismatch") {
                            showError(this.t("e2eeRecoverCopyMismatch"));
                            return;
                        }
                        await this.ctx.vaultLockService.uploadLockFile(copy);
                        await this.ctx.cryptoEngine.unlockVault(copy, hashed);
                        await this.ctx.log("E2EE: the vault-lock was restored from this device's copy.", "warn");
                        this.ctx.setCurrentTrigger("e2ee-modal");
                        await this.ctx.notify("noticeE2EELockRestored");
                        this.done();
                    } catch (e) {
                        showError(`${this.t("e2eeRecoverFailed")} ${formatError(e)}`);
                    } finally {
                        btn.setDisabled(false);
                    }
                }),
        );
    }

    /** A recovery code: accepted only when it opens the vault's files */
    private renderCode(container: HTMLElement): void {
        const box = this.section(container, this.t("e2eeRecoverCodeTitle"), this.t("e2eeRecoverCodeDesc"));
        let code = "";
        let pw = "";
        let confirm = "";
        let button: ButtonComponent | null = null;
        const update = () =>
            button?.setDisabled(
                code.trim().length < 40 || !isPasswordAcceptable(pw, this.ctx.checkPasswordStrength) || pw !== confirm,
            );
        new Setting(box).setName(this.t("e2eeRecoveryCodeLabel")).addTextArea((text) => {
            text.inputEl.rows = 2;
            text.inputEl.style.cssText = "width:100%;font-family:monospace;";
            text.onChange((v) => {
                code = v.trim();
                update();
            });
        });
        const ascii = { show: (_: boolean) => {} };
        addPasswordInput({
            container: box,
            t: (k) => this.t(k),
            label: this.t("e2eeChangePasswordNewLabel"),
            autocomplete: "new-password",
            onPasswordChange: (v) => {
                pw = v;
                update();
            },
            onAsciiViolation: (v) => ascii.show(v),
        });
        ascii.show = createAsciiWarning(box, (k) => this.t(k));
        addPasswordRuleHint(box, (k) => this.t(k));
        new Setting(box).setName(this.t("e2eeChangePasswordConfirmLabel")).addText((text) => {
            text.inputEl.type = "password";
            text.inputEl.setAttribute("autocomplete", "new-password");
            text.onChange((v) => {
                confirm = v;
                update();
            });
        });
        const showError = createErrorLine(box);
        new Setting(box).addButton((btn) => {
            button = btn;
            btn.setButtonText(this.t("e2eeRecoveryRestoreButton"))
                .setDisabled(true)
                .onClick(async () => {
                    showError("");
                    btn.setDisabled(true);
                    try {
                        const blob = await recoverWithCheckedCode(this.ctx, code, pw);
                        if (blob === "mismatch") {
                            showError(this.t("e2eeRecoverCodeMismatch"));
                            return;
                        }
                        if (blob === "invalid") {
                            showError(this.t("e2eeRecoverCodeInvalid"));
                            return;
                        }
                        this.done();
                    } catch (e) {
                        showError(`${this.t("e2eeRecoverFailed")} ${formatError(e)}`);
                    } finally {
                        update();
                    }
                });
        });
    }

    /** Ways out that need nothing here: another device, the cloud's trash */
    private renderHints(container: HTMLElement): void {
        const box = this.section(container, this.t("e2eeRecoverElsewhereTitle"), this.t("e2eeRecoverElsewhereDesc"));
        if (this.situation === "lock-missing" || this.situation === "vault-empty") {
            const p = box.createEl("p");
            setTextWithBreaks(p, this.t("e2eeRecoverTrashHint"));
        }
    }

    /** Last resort: the vault is built anew from this device's files */
    private renderRebuild(container: HTMLElement): void {
        const details = container.createEl("details", { cls: "vault-syncer-recover-rebuild" });
        details.createEl("summary", { text: this.t("e2eeRecoverRebuildSummary") });
        const p = details.createEl("p");
        const empty = this.found?.data === "none";
        setTextWithBreaks(p, this.t(empty ? "e2eeRecoverRebuildDescEmpty" : "e2eeRecoverRebuildDesc"));

        let understood = empty;
        let pw = "";
        let confirm = "";
        const buttons: ButtonComponent[] = [];
        // While a rebuild runs, no input may start a second one
        let running = false;
        const update = () => {
            const pwOk = isPasswordAcceptable(pw, this.ctx.checkPasswordStrength) && pw === confirm;
            buttons[0]?.setDisabled(running || !understood || !pwOk);
            buttons[1]?.setDisabled(running || !understood);
        };
        if (!empty) {
            new Setting(details).setName(this.t("e2eeRecoverRebuildUnderstood")).addToggle((tg) =>
                tg.setValue(false).onChange((v) => {
                    understood = v;
                    update();
                }),
            );
        }
        details.createEl("h4", { text: this.t("e2eeRecoverRebuildAddonTitle") });
        addPasswordInput({
            container: details,
            t: (k) => this.t(k),
            label: this.t("e2eeSetupPasswordLabel"),
            autocomplete: "new-password",
            onPasswordChange: (v) => {
                pw = v;
                update();
            },
        });
        addPasswordRuleHint(details, (k) => this.t(k));
        new Setting(details).setName(this.t("e2eeChangePasswordConfirmLabel")).addText((text) => {
            text.inputEl.type = "password";
            text.inputEl.setAttribute("autocomplete", "new-password");
            text.onChange((v) => {
                confirm = v;
                update();
            });
        });
        const progress = new RunProgress(this, details);
        const showError = createErrorLine(details);
        const run = async (target: "addon" | "plain") => {
            if (running) return;
            running = true;
            showError("");
            update();
            try {
                const hashed = target === "addon" ? await hashPassword(pw) : null;
                this.ctx.setCurrentTrigger("migration");
                await progress.run(this.ctx, () => this.ctx.migrationService.startRebuild(target, hashed));
                if (target === "addon") {
                    if (this.ctx.secureStorage) {
                        await this.ctx.secureStorage.removeExtraSecret("e2ee-password").catch(() => {});
                        if (this.ctx.settings.e2eeAutoUnlock && hashed) {
                            await this.ctx.secureStorage.setExtraSecret("e2ee-password", hashed).catch(() => {});
                        }
                    }
                    await this.ctx.notify("noticeE2EERebuilt");
                    this.done();
                    new E2EERecoveryExportModal(this.app, this.ctx, "after-setup").open();
                } else {
                    await this.ctx.followPlainVault();
                    await this.ctx.notify("noticeAddonStopped");
                    this.done();
                }
            } catch (e) {
                await this.ctx.log(`E2EE: rebuilding the vault failed: ${formatError(e)}`, "error");
                showError(`${this.t("e2eeRecoverFailed")} ${formatError(e)}`);
            } finally {
                running = false;
                update();
            }
        };
        new Setting(details).addButton((btn) => {
            buttons[0] = btn;
            btn.setButtonText(this.t("e2eeRecoverRebuildAddonButton")).onClick(() => run("addon"));
        });
        details.createEl("h4", { text: this.t("e2eeRecoverRebuildPlainTitle") });
        const pp = details.createEl("p");
        setTextWithBreaks(pp, this.t("e2eeRecoverRebuildPlainDesc"));
        new Setting(details).addButton((btn) => {
            buttons[1] = btn;
            btn.setButtonText(this.t("e2eeRecoverRebuildPlainButton")).setWarning().onClick(() => run("plain"));
        });
        update();
    }

    /** The vault no longer uses the add-on: follow, or set it up again */
    private renderMadePlain(container: HTMLElement): void {
        const showError = createErrorLine(container);
        new Setting(container)
            .setName(this.t("e2eeRecoverFollowTitle"))
            .setDesc(this.t("e2eeRecoverFollowDesc"))
            .addButton((btn) =>
                btn.setButtonText(this.t("e2eeRecoverFollowButton")).setCta().onClick(async () => {
                    try {
                        await this.ctx.followPlainVault();
                        this.done();
                    } catch (e) {
                        showError(formatError(e));
                    }
                }),
            );
        new Setting(container)
            .setName(this.t("e2eeRecoverReapplyTitle"))
            .setDesc(this.t("e2eeRecoverReapplyDesc"))
            .addButton((btn) =>
                btn.setButtonText(this.t("e2eeRecoverReapplyButton")).onClick(async () => {
                    try {
                        await this.ctx.followPlainVault();
                        this.close();
                        this.ctx.cryptoEngine.showSetupModal(this.ctx);
                    } catch (e) {
                        showError(formatError(e));
                    }
                }),
            );
    }
}

/**
 * Stop using the add-on: the vault on the cloud becomes one without it. Asks
 * for the current password (an unlocked device alone is not enough), says what
 * happens (history starts anew, every other device asks before it follows).
 */
export class E2EEStopModal extends Modal {
    constructor(app: App, private ctx: E2EEPluginContext) {
        super(app);
    }

    onOpen(): void {
        const { contentEl } = this;
        const t = (k: string) => this.ctx.t(k);
        contentEl.empty();
        contentEl.createEl("h2", { text: t("e2eeStopTitle") });
        const p = contentEl.createEl("p");
        setTextWithBreaks(p, t("e2eeStopDesc"));
        let password = "";
        let understood = false;
        let button: ButtonComponent | null = null;
        // While the vault is converted, no input may start a second run
        let running = false;
        const update = () => button?.setDisabled(running || !understood || password.length === 0);
        addPasswordInput({
            container: contentEl,
            t,
            label: t("e2eeChangePasswordCurrentLabel"),
            autocomplete: "current-password",
            onPasswordChange: (v) => {
                password = v;
                update();
            },
        });
        new Setting(contentEl).setName(t("e2eeStopUnderstood")).addToggle((tg) =>
            tg.setValue(false).onChange((v) => {
                understood = v;
                update();
            }),
        );
        const progress = new RunProgress(this, contentEl);
        const showError = createErrorLine(contentEl);
        new Setting(contentEl).addButton((btn) => {
            button = btn;
            btn.setButtonText(t("e2eeStopButton"))
                .setWarning()
                .setDisabled(true)
                .onClick(async () => {
                    if (running) return;
                    running = true;
                    showError("");
                    update();
                    try {
                        const blob = await this.ctx.vaultLockService.downloadLockFile();
                        if (!(await this.ctx.cryptoEngine.verifyPassword(blob, await hashPassword(password)))) {
                            showError(t("e2eeUnlockFailed"));
                            return;
                        }
                        this.ctx.setCurrentTrigger("migration");
                        await progress.run(this.ctx, () => this.ctx.migrationService.startDecryption());
                        // The key leaves memory, the saved password and the lock's copy go
                        await this.ctx.followPlainVault();
                        await this.ctx.notify("noticeAddonStopped");
                        this.close();
                        this.ctx.refreshSettingsUI?.();
                    } catch (e) {
                        await this.ctx.log(`E2EE: stopping the add-on failed: ${formatError(e)}`, "error");
                        showError(`${t("e2eeRecoverFailed")} ${formatError(e)}`);
                    } finally {
                        running = false;
                        update();
                    }
                });
        });
    }
}
