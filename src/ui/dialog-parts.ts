// Small parts shared by the add-on's dialogs

/**
 * A line inside a dialog for the answer to what the user just did (wrong
 * password, lock file unreadable). It does not depend on the plugin's notice
 * settings, so a failure is never silent.
 */
export function createErrorLine(container: HTMLElement): (text: string) => void {
    const el = container.createDiv({ cls: "mod-warning" });
    el.setAttribute("role", "alert");
    el.style.display = "none";
    return (text: string) => {
        el.setText(text);
        el.style.display = text ? "" : "none";
    };
}

/** Set text content with \n → line breaks */
export function setTextWithBreaks(el: HTMLElement, text: string): void {
    el.empty();
    const lines = text.split("\n");
    lines.forEach((line, i) => {
        if (i > 0) el.createEl("br");
        el.appendText(line);
    });
}

export function formatError(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}
