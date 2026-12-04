/**
 * Moves historical classification from the legacy categories onto the loaded
 * tree. Dry run by default; `--apply` commits and writes one audit row per
 * changed record. Bundled as `dist/remap-legacy.js` beside migrate and seed
 * (`build.mjs`), so the container runs it as `remap-legacy` through the
 * entrypoint; a source checkout runs it with the API's environment exported:
 *
 *   npm run db:remap-legacy -w apps/api            # report only, nothing changes
 *   npm run db:remap-legacy -w apps/api -- --apply # move the references, settle the legacy rows
 *   docker compose run --rm app remap-legacy [--apply]
 *
 * Exit code 0 when the run completed (also when there was nothing to remap),
 * 2 on an unknown argument, 1 on an error. Never deletes a row: legacy rows
 * that nothing references any more are deactivated by the settlement at the end.
 */
import { closeDb } from '@/db/client';
import { logger } from '@/core/logger';
import { runRemap, formatRemapReport } from '@/seed/catalog/remap';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const unknown = args.filter((a) => a !== '--apply');
if (unknown.length) {
  process.stderr.write(`Unknown argument(s): ${unknown.join(' ')}\nUsage: npm run db:remap-legacy -w apps/api [-- --apply]  (container: docker compose run --rm app remap-legacy [--apply])\n`);
  process.exit(2);
}

runRemap({ apply })
  .then((result) => {
    process.stdout.write(`${formatRemapReport(result, apply)}\n`);
    return closeDb();
  })
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error({ err }, 'legacy remap failed');
    process.exit(1);
  });
