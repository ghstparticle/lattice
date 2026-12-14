/**
 * The one opaque, searchable list dialog shared by Graph, Bridges, Reader, Path and Data.
 * Long lists render 60 rows at a time; focus returns to the control that opened it.
 */

const PAGE = 60;
const num = (value: number) => value.toLocaleString("en-US");

export interface PickerOptions<T> {
  label: (row: T) => string;
  detail: (row: T) => string;
  /** Text the filter matches; defaults to the label and detail. */
  search?: (row: T) => string;
  select: (row: T) => void;
  placeholder?: string;
}

export class Picker {
  private dialog: HTMLDialogElement;
  private heading: HTMLElement;
  private input: HTMLInputElement;
  private count: HTMLElement;
  private results: HTMLElement;
  private rows: unknown[] = [];
  private options: PickerOptions<unknown> | null = null;
  private opener: HTMLElement | null = null;

  constructor() {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    this.dialog = $<HTMLDialogElement>("flare-picker");
    this.heading = $("flare-picker-title");
    this.input = $<HTMLInputElement>("flare-picker-input");
    this.count = $("flare-picker-count");
    this.results = $("flare-picker-results");
    this.input.addEventListener("input", () => this.list());
    this.dialog.addEventListener("close", () => {
      const opener = this.opener;
      this.opener = null;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    });
  }

  get open(): boolean {
    return this.dialog.open;
  }

  choose<T>(title: string, rows: T[], options: PickerOptions<T>): void {
    this.rows = rows;
    this.options = options as PickerOptions<unknown>;
    this.heading.textContent = title;
    this.input.value = "";
    this.input.placeholder = options.placeholder ?? "Filter by title or path";
    this.list();
    if (!this.dialog.open) {
      this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.dialog.showModal();
    }
    this.input.focus();
  }

  close(): void {
    if (this.dialog.open) this.dialog.close();
  }

  private list(): void {
    const options = this.options;
    if (!options) return;
    const query = this.input.value.trim().toLowerCase();
    const text = options.search ?? ((row: unknown) => `${options.label(row)} ${options.detail(row)}`);
    const matches = query ? this.rows.filter((row) => text(row).toLowerCase().includes(query)) : this.rows;
    this.count.textContent = `${num(matches.length)} ${matches.length === 1 ? "result" : "results"}`;
    this.results.replaceChildren();
    let shown = 0;
    const page = () => {
      for (const row of matches.slice(shown, shown + PAGE)) {
        const button = document.createElement("button");
        button.type = "button";
        const small = document.createElement("small");
        small.textContent = options.detail(row);
        button.append(options.label(row), small);
        button.addEventListener("click", () => {
          // Focus returns to the opener only if the choice left it on the page.
          this.close();
          options.select(row);
        });
        this.results.append(button);
      }
      shown += PAGE;
      if (shown < matches.length) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "more";
        more.textContent = `Show more (${num(matches.length - shown)} left)`;
        more.addEventListener("click", () => {
          more.remove();
          page();
        });
        this.results.append(more);
      }
    };
    page();
    this.results.scrollTop = 0;
  }
}
