/**
 * The four SLA policies and the fulfilment classes of the SLA commit as
 * docs/CATALOG-DEFAULTS.md prints them: a documentation mirror of
 * apps/api/src/seed/catalog/sla.ts (POLICY_SPECS) and seed/options.ts
 * (OPTION_SEEDS.fulfilment_class), rendered by write-report.mjs. The mirror is
 * pinned to the code by apps/api/test/sla-defaults.test.ts ("the documentation
 * tables match the specs"), which imports this module and compares every minute,
 * default flag, class key, label and metadata, so a change to the specs fails
 * the test until this file (and the regenerated document) follow.
 * Minutes: working minutes on the policy's calendar (1 bh = 60, 1 bd = 540 on the
 * seeded business calendar) for the 9x5 pair; calendar minutes for the 24x7 pair.
 * Row cells: [row, acknowledge, respond, restore, resolve]; "—" is no target.
 */
export const SLA_DEFAULTS = [
  { key: 'gold_24x7', name: 'Gold 24x7', calendar: '24x7', clock: 'calendar time on every target', isDefault: false, warn: '60 % on P1/P2 resolution, 75 % elsewhere',
    rows: [['P1', '10', '15', '120 (2h)', '240 (4h)'], ['P2', '15', '30', '240 (4h)', '480 (8h)'], ['P3', '—', '60', '—', '1,440 (1 day)'], ['P4', '—', '240', '—', '2,880 (2 days)'], ['P5', '—', '480', '—', '7,200 (5 days)'], ['request · any', '—', '60', '—', '1,440 (class overrides)'], ['problem · any', '—', '1,440', '—', '43,200 (30 days)']] },
  { key: 'silver_24x7', name: 'Silver 24x7', calendar: '24x7', clock: 'calendar time on every target', isDefault: false, warn: '70 % on P1/P2 resolution, 75 % elsewhere',
    rows: [['P1', '15', '30', '240 (4h)', '480 (8h)'], ['P2', '30', '60', '480 (8h)', '960 (16h)'], ['P3', '—', '120', '—', '2,880 (2 days)'], ['P4', '—', '480', '—', '4,320 (3 days)'], ['P5', '—', '1,440', '—', '10,080 (7 days)'], ['request · any', '—', '240', '—', '2,880 (class overrides)'], ['problem · any', '—', '1,440', '—', '43,200 (30 days)']] },
  { key: 'gold_9x5', name: 'Gold 9x5', calendar: 'Business Hours (Mon-Fri 09:00-18:00 IST), India Public Holidays', clock: 'working minutes', isDefault: false, warn: '60 % on P1/P2 resolution, 75 % elsewhere',
    rows: [['P1', '10', '15', '120 (2 bh)', '240 (4 bh)'], ['P2', '15', '30', '240 (4 bh)', '540 (1 bd)'], ['P3', '—', '60 (1 bh)', '—', '1,620 (3 bd)'], ['P4', '—', '240 (4 bh)', '—', '2,700 (5 bd)'], ['P5', '—', '540 (1 bd)', '—', '5,400 (10 bd)'], ['request · any', '—', '60 (1 bh)', '—', '1,080 (2 bd; class overrides)'], ['problem · any', '—', '540 (1 bd)', '—', '16,200 (30 bd)']] },
  { key: 'standard_9x5', name: 'Standard 9x5', calendar: 'Business Hours (Mon-Fri 09:00-18:00 IST), India Public Holidays', clock: 'working minutes', isDefault: true, warn: '75 %',
    rows: [['P1', '30', '60 (1 bh)', '240 (4 bh)', '480 (8 bh)'], ['P2', '60 (1 bh)', '120 (2 bh)', '540 (1 bd)', '1,080 (2 bd)'], ['P3', '—', '240 (4 bh)', '—', '2,700 (5 bd)'], ['P4', '—', '540 (1 bd)', '—', '5,400 (10 bd)'], ['P5', '—', '1,080 (2 bd)', '—', '10,800 (20 bd)'], ['request · any', '—', '60 (1 bh)', '—', '2,700 (5 bd = F3; class overrides)'], ['problem · any', '—', '540 (1 bd)', '—', '16,200 (30 bd)']] },
];
/** [key, label, metadata as printed, the resolution clock in words]. */
export const FULFILMENT_CLASSES = [
  ['f1', 'F1 · 4 business hours', '`{ hours: 4 }`', '240 working minutes on a 9x5 policy; 4 hours on a 24x7 policy'],
  ['f2', 'F2 · 2 business days', '`{ days: 2 }`', '1,080 working minutes on the seeded business calendar (two 9-hour days), 1,440 on Extended Hours; 2 calendar days (2,880) on a 24x7 policy'],
  ['f3', 'F3 · 5 business days', '`{ days: 5 }`', '2,700 working minutes on the business calendar; 5 calendar days on a 24x7 policy'],
  ['f4', 'F4 · 10 business days / agreed date', '`{ days: 10, agreedDate: true }`', '5,400 working minutes on the business calendar; the ticket says "or agreed date" wherever the target is shown'],
];
