import { homedir } from 'node:os';
import { join } from 'node:path';

// SWITCHBOARD_DATA overrides the folder, which the tests use.
export const ROOT =
  process.env.SWITCHBOARD_DATA ?? join(homedir(), 'Library', 'Application Support', 'Switchboard', 'instagram');

// Account ids become folder names, so refuse anything that could climb out of ROOT.
export function safeId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('bad account id');
  return id;
}

export const profileDir = (id: string) => join(ROOT, safeId(id));
export const pacingFile = (id: string) => join(ROOT, `${safeId(id)}.pacing.json`);
export const loginLockFile = (id: string) => join(ROOT, `${safeId(id)}.login.lock`);

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
