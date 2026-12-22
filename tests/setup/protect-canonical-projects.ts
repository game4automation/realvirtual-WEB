import { createRequire } from 'node:module';
createRequire(import.meta.url)('../../scripts/test-project-write-guard.cjs').installProjectWriteGuard();
