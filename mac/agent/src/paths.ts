import { homedir } from 'node:os';
import { join } from 'node:path';

export type SiteId = 'instagram' | 'linkedin';

// SWITCHBOARD_DATA overrides the folder, which the tests use.
const DATA = process.env.SWITCHBOARD_DATA ?? join(homedir(), 'Library', 'Application Support', 'Switchboard');
export const siteRoot = (site: SiteId) => join(DATA, site);

// Account ids become folder names, so refuse anything that could climb out of the root.
export function safeId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('bad account id');
  return id;
}

export const profileDir = (site: SiteId, id: string) => join(siteRoot(site), safeId(id));
export const loginLockFile = (site: SiteId, id: string) => join(siteRoot(site), `${safeId(id)}.login.lock`);

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
