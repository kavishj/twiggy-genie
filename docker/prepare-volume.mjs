import { chownSync } from 'node:fs';
import { posix } from 'node:path';

const dataDir = '/var/lib/twiggy';
const { RAILWAY_ENVIRONMENT_ID, RAILWAY_VOLUME_MOUNT_PATH, TWIGGY_DB } = process.env;

if (RAILWAY_ENVIRONMENT_ID) {
  if (RAILWAY_VOLUME_MOUNT_PATH !== dataDir) {
    throw new Error(`Attach a Railway volume at ${dataDir} before starting Twiggy.`);
  }
  if (!TWIGGY_DB || posix.dirname(posix.normalize(TWIGGY_DB)) !== dataDir) {
    throw new Error(`TWIGGY_DB must point to a SQLite file inside ${dataDir} on Railway.`);
  }
}

if (process.getuid?.() === 0) {
  // The official Node image uses UID and GID 1000 for the node user.
  const nodeId = 1000;
  chownSync(dataDir, nodeId, nodeId);
  process.setgroups([]);
  process.setgid(nodeId);
  process.setuid(nodeId);
}
