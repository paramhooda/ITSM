/** Types of the documentation mirror in sla-defaults-doc.mjs (see the comment there). */
export interface SlaDefaultDoc {
  key: string;
  name: string;
  calendar: string;
  clock: string;
  isDefault: boolean;
  warn: string;
  /** [row, acknowledge, respond, restore, resolve]: "P1".."P5", "request · any", "problem · any"; cells are "—" or "<minutes> (<words>)". */
  rows: [string, string, string, string, string][];
}
export declare const SLA_DEFAULTS: SlaDefaultDoc[];
/** [key, label, metadata as printed, the resolution clock in words]. */
export declare const FULFILMENT_CLASSES: [string, string, string, string][];
