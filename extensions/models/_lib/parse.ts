// ---------------------------------------------------------------------------
// Anchor-based Hetzner-invoice parser: extracted text -> typed HetznerInvoice.
//
// Pure text-in / struct-out, fully unit-testable against SYNTHETIC fixtures. It
// keys ONLY on structural text anchors (never on any real sample value): the
// "Invoice no."/"Invoice number" line, the "Invoice date" line (DD/MM/YYYY), the
// "Customer ID" line, the billing "Period" line, the currency read FROM the
// document (ISO code or symbol), the "Overview" per-project table rows
// (project label -> amount), and the net/VAT/total summary. The detected ISO
// currency is persisted so the report can show it AND the USD-only expense guard
// can enforce it (H1). Tolerant of surrounding whitespace and label punctuation.
// ---------------------------------------------------------------------------

/** One Overview-table row: a project and its amount (net, excl VAT). */
export interface HetznerProjectLine {
  /** The project label exactly as printed in the Overview table. */
  project: string;
  /**
   * A URL-safe slug of `project`, GUARANTEED injective within one invoice
   * (collisions are disambiguated with a numeric suffix — F5) so the downstream
   * dedup key `hetzner:<invoiceNo>:<slug>` never collapses two distinct lines.
   */
  slug: string;
  /** The project subtotal (net, excl VAT). */
  amount: number;
}

/** A parsed Hetzner invoice. Nulls where an anchor was not found. */
export interface HetznerInvoice {
  invoiceNumber: string | null;
  customerId: string | null;
  /** Normalized ISO `YYYY-MM-DD` (parsed from the printed `DD/MM/YYYY`). */
  invoiceDate: string | null;
  /** The billing period, verbatim (e.g. a month or a date range). */
  period: string | null;
  /** Detected ISO-4217 currency (e.g. `USD`, `EUR`), or null if undetectable. */
  currency: string | null;
  perProject: HetznerProjectLine[];
  /** Net total excl VAT (invoice level). */
  netExclVat: number | null;
  /** VAT / tax amount. */
  tax: number | null;
  /** Gross total. */
  total: number | null;
  /**
   * Whether the per-project subtotals reconcile with the parsed net total
   * (excl VAT), within a one-cent tolerance. `null` when it cannot be
   * determined (no net total parsed, or no per-project lines). A `false` means
   * a line was mis-parsed or dropped, so the emitted per-project expense
   * candidates would NOT sum to the invoice -- the caller must surface it before
   * any money-write (see {@link reconcilePerProject}).
   */
  reconciled: boolean | null;
}

/** Symbol -> ISO code for the currencies Hetzner bills in. */
const SYMBOL_ISO: Record<string, string> = {
  "$": "USD",
  "€": "EUR",
  "£": "GBP",
};

/**
 * Parse an amount token to a number, or null when it is not a well-formed
 * decimal. Handles BOTH US (`1,234.56`) and EU (`1.234,56` / `17,50`) number
 * formats so a non-USD invoice's per-project spend is still parseable for the
 * read-only report (expense sync is USD-only regardless). Heuristic: when both
 * separators are present, the LAST one is the decimal point; a lone comma with
 * other than 3 trailing digits is a decimal comma, else a thousands separator.
 * A trailing/leading currency symbol or ISO code is tolerated.
 */
export function parseAmount(raw: string): number | null {
  const m = raw.match(/-?\d[\d.,]*\d|-?\d/);
  if (!m) return null;
  const neg = m[0].startsWith("-");
  const tok = m[0].replace(/^-/, "");
  const lastComma = tok.lastIndexOf(",");
  const lastDot = tok.lastIndexOf(".");
  let normalized: string;
  if (lastComma >= 0 && lastDot >= 0) {
    // Both present: the later separator is the decimal point.
    normalized = lastComma > lastDot
      ? tok.replace(/\./g, "").replace(",", ".")
      : tok.replace(/,/g, "");
  } else if (lastComma >= 0) {
    const after = tok.length - lastComma - 1;
    const single = (tok.match(/,/g) ?? []).length === 1;
    normalized = single && after !== 3
      ? tok.replace(",", ".") // decimal comma (e.g. 17,50)
      : tok.replace(/,/g, ""); // thousands commas
  } else {
    normalized = tok; // dot-only: dot is the decimal point
  }
  const n = Number((neg ? "-" : "") + normalized);
  return Number.isFinite(n) ? n : null;
}

/** The first money token in `s` with its index, or null when there is none. */
export function firstAmount(
  s: string,
): { value: number; index: number } | null {
  const m = s.match(/-?\d[\d.,]*\d|-?\d/);
  if (!m || m.index === undefined) return null;
  const v = parseAmount(m[0]);
  return v === null ? null : { value: v, index: m.index };
}

/**
 * Every money amount in a line, in printed order. A real Hetzner Overview row is
 * `<label> <MM/YYYY> <net> <tax> <gross>` (five columns), so a data/summary row
 * carries several amounts; a simple 2-column fixture carries one. Used to tell a
 * column-header row (ZERO amounts -> never closes the table) from a totals row,
 * and to pick the net/tax/gross columns off the Overview summary row.
 */
export function allAmounts(line: string): number[] {
  const out: number[] = [];
  for (const m of line.matchAll(/-?\d[\d.,]*\d|-?\d/g)) {
    const v = parseAmount(m[0]);
    if (v !== null) out.push(v);
  }
  return out;
}

/** Slugify a project label: lowercase, non-alnum -> `-`, trimmed + collapsed. */
export function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

/** Normalize a printed `DD/MM/YYYY` date to ISO `YYYY-MM-DD`; null if unparsable. */
export function normalizeDate(raw: string): string | null {
  const m = raw.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Reconciliation tolerance in whole cents: absorbs sub-cent float accumulation
 * plus a single per-line rounding, while still catching a dropped or misparsed
 * line (which is off by dollars, not cents).
 */
export const RECONCILE_TOLERANCE_CENTS = 1;

/**
 * Whether the per-project subtotals reconcile with the invoice-level net total
 * (excl VAT), within {@link RECONCILE_TOLERANCE_CENTS}. Per-project amounts are
 * net, so they are compared to `netExclVat` (NOT the gross `total`). Returns
 * `null` when it cannot be determined -- no net total parsed, or no lines --
 * which is an UNKNOWN, not a pass. A `false` means a line was mis-parsed or
 * dropped: the downstream per-project expense candidates would not sum to the
 * invoice, so the caller must surface it before any money-write. Compared in
 * integer cents so float noise never flips the verdict.
 */
export function reconcilePerProject(
  perProject: HetznerProjectLine[],
  netExclVat: number | null,
): boolean | null {
  if (netExclVat === null || perProject.length === 0) return null;
  const sumCents = Math.round(
    perProject.reduce((acc, p) => acc + p.amount, 0) * 100,
  );
  const netCents = Math.round(netExclVat * 100);
  return Math.abs(sumCents - netCents) <= RECONCILE_TOLERANCE_CENTS;
}

/**
 * A tiny deterministic, dependency-free string hash (FNV-1a, 32-bit, hex). NOT
 * cryptographic -- used only to derive a stable surrogate discriminator for an
 * invoice that parsed WITHOUT an invoice number, so two DISTINCT such invoices
 * get DISTINCT keys instead of colliding on a shared constant.
 */
export function stableHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * The stable identity key for an invoice, used for BOTH the per-project dedup id
 * (`hetzner:<key>:<slug>`) and the `invoices` resource instance name. When the
 * invoice number parsed, it IS the key. When it did NOT (null/blank), a constant
 * placeholder would make two distinct number-less invoices collide -- dedup
 * would drop one line, and the resource instance name would overwrite the other.
 * Instead derive a content fingerprint from the stable identifying fields:
 * distinct invoices differ in date/period/lines and get distinct keys, while
 * re-parsing the SAME invoice yields the SAME key (idempotent). `retrievedAt`
 * and the derived `reconciled` flag are deliberately excluded so the key stays
 * stable across re-parses.
 */
export function invoiceKey(inv: HetznerInvoice): string {
  const num = inv.invoiceNumber?.trim();
  if (num) return num;
  const fp = stableHash([
    inv.customerId ?? "",
    inv.invoiceDate ?? "",
    inv.period ?? "",
    inv.currency ?? "",
    inv.netExclVat ?? "",
    inv.total ?? "",
    ...inv.perProject.map((p) => `${p.project}=${p.amount}`),
  ].join("|"));
  return `no-number-${fp}`;
}

/** First capture group of `re` over `text`, trimmed, or null. */
function firstMatch(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m && m[1] ? m[1].trim() : null;
}

/**
 * Detect the ISO-4217 currency from the document. Prefers an explicit ISO code
 * (USD/EUR/GBP) anywhere in the text; falls back to a currency symbol. Returns
 * null when neither is present (the USD-only guard then rejects the batch
 * loudly rather than silently assuming a currency).
 */
export function detectCurrency(text: string): string | null {
  const iso = text.match(/\b(USD|EUR|GBP)\b/);
  if (iso) return iso[1];
  for (const [sym, code] of Object.entries(SYMBOL_ISO)) {
    if (text.includes(sym)) return code;
  }
  return null;
}

/** A totals line keyword (ends the Overview table). */
const NET_RE = /\b(?:net\s+total|total\s+excl|subtotal|net\s+amount)\b/i;
const TAX_RE = /\b(?:VAT|tax|sales\s*tax)\b/i;
const TOTAL_RE = /\b(?:total)\b/i;

/**
 * Parse extracted invoice text into a {@link HetznerInvoice}. Line-structured:
 * the Overview region is the lines between the `Overview` header and the first
 * totals line; each non-totals amount-bearing line in that region is one
 * per-project row. Project slugs are made injective within the invoice (F5).
 */
export function parseHetznerInvoice(text: string): HetznerInvoice {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) =>
    l.length > 0
  );

  const invoiceNumber = firstMatch(
    text,
    /Invoice\s+(?:no\.?|number)\s*:?\s*([^\s].*?)\s*$/im,
  );
  const customerId = firstMatch(text, /Customer\s+ID\s*:?\s*([^\s].*?)\s*$/im);
  const dateRaw = firstMatch(
    text,
    /Invoice\s+date\s*:?\s*(\d{2}\/\d{2}\/\d{4})/i,
  );
  const invoiceDate = dateRaw ? normalizeDate(dateRaw) : null;
  // Anchor `Period` to the START of a line: a real invoice-level period line is
  // `Period October 2026`, whereas a multi-column Overview's column-header row
  // has `Period` MID-line (`Service Period Total (excl. VAT) Tax Total`) -- an
  // un-anchored match there captured the trailing header cells as the period.
  // No start-of-line `Period` -> null (honest "not found"), never header noise.
  const period = firstMatch(text, /^Period\s*:?\s*([^\s].*?)\s*$/im);
  const currency = detectCurrency(text);

  // Locate the Overview table header.
  const overviewIdx = lines.findIndex((l) => /^Overview\b/i.test(l));
  const perProject: HetznerProjectLine[] = [];
  let netExclVat: number | null = null;
  let tax: number | null = null;
  let total: number | null = null;

  if (overviewIdx >= 0) {
    let inTable = true;
    for (let i = overviewIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      const amounts = allAmounts(line);
      // A row with NO amount is the Overview COLUMN-HEADER (`Service Period Total
      // (excl. VAT) Tax Total`) or layout noise. It must NEVER close the table:
      // the header literally contains the words `Tax`/`Total`, and the old code
      // let those keywords trip the table-close before a single project row was
      // read -- so every row was dropped. Skipping amountless rows is what lets a
      // real multi-column Overview parse at all.
      if (amounts.length === 0) continue;

      // Split the row at its billing-period token (`MM/YYYY`) when present -- a
      // real five-column row is `<label> MM/YYYY <net> <tax> <gross>` -- else at
      // the first amount (a simple 2-column `<label> <amount>` fixture row). The
      // LABEL drives totals-keyword classification; the project net is the FIRST
      // money column after the period (the `Total (excl. VAT)` column), never the
      // trailing gross.
      const periodM = line.match(/\b\d{2}\/\d{4}\b/);
      const splitIdx = periodM && periodM.index !== undefined
        ? periodM.index
        : (firstAmount(line)?.index ?? line.length);
      const label = line.slice(0, splitIdx).trim();
      const after = periodM && periodM.index !== undefined
        ? line.slice(periodM.index + periodM[0].length)
        : line.slice(splitIdx);
      const net = firstAmount(after)?.value ?? amounts[0];

      const isNet = NET_RE.test(label);
      const isTax = TAX_RE.test(label);
      const isTotal = TOTAL_RE.test(label);
      // A totals-keyword LABEL closes the per-project table and feeds the summary
      // block. The real Overview summary is ONE row with three money columns
      // (`Total  <net>  <tax>  <gross>`); a simple fixture splits them across
      // single-amount `Net total` / `VAT` / `Total` lines. Handle both. The
      // `=== null` guards stop a later detail-section `Subtotal (excl. VAT)` or
      // `VAT Reg. No.` line from overwriting a figure already taken here.
      if (isNet || isTax || isTotal) {
        inTable = false;
        if (amounts.length >= 3) {
          if (netExclVat === null) netExclVat = amounts[0];
          if (tax === null) tax = amounts[1];
          if (total === null) total = amounts[amounts.length - 1];
        } else {
          if (isNet && netExclVat === null) netExclVat = amounts[0];
          else if (isTax && tax === null) tax = amounts[0];
          else if (isTotal && total === null) total = amounts[0];
        }
        // Once the summary is fully captured, stop: everything below the Overview
        // (per-project detail tables, the bank/VAT-registration footer) can only
        // corrupt the figures now.
        if (netExclVat !== null && tax !== null && total !== null) break;
        continue;
      }

      if (inTable && label.length > 0 && net !== null) {
        perProject.push({ project: label, slug: slugify(label), amount: net });
      }
    }
  }

  dedupeSlugs(perProject);
  return {
    invoiceNumber,
    customerId,
    invoiceDate,
    period,
    currency,
    perProject,
    netExclVat,
    tax,
    total,
    reconciled: reconcilePerProject(perProject, netExclVat),
  };
}

/**
 * Guarantee slug injectivity WITHIN one invoice (F5 dedup-key collision guard):
 * if two Overview rows reduce to the same slug (or a blank slug), disambiguate
 * by appending `-2`, `-3`, ... in row order so `hetzner:<invoiceNo>:<slug>`
 * stays unique and no project line is silently deduped away.
 */
export function dedupeSlugs(lines: HetznerProjectLine[]): void {
  const seen = new Map<string, number>();
  for (const line of lines) {
    const base = line.slug || "project";
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    line.slug = count === 0 ? base : `${base}-${count + 1}`;
  }
}
