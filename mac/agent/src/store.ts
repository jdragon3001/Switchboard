// Pacing and freeze state, one small JSON file per account.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { emptyState, type State } from './pacing.ts';
import { pacingFile } from './paths.ts';

export interface Store {
  load(accountId: string): State;
  save(accountId: string, state: State): void;
}

export const fileStore: Store = {
  load(id) {
    try {
      const s = JSON.parse(readFileSync(pacingFile(id), 'utf8')) as State;
      return { log: Array.isArray(s.log) ? s.log : [], frozenUntil: Number(s.frozenUntil) || 0, frozenReason: s.frozenReason };
    } catch {
      return emptyState();
    }
  },
  save(id, state) {
    const f = pacingFile(id);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(`${f}.tmp`, JSON.stringify(state));
    renameSync(`${f}.tmp`, f);
  },
};

export function memoryStore(): Store {
  const m = new Map<string, State>();
  return {
    load: (id) => structuredClone(m.get(id) ?? emptyState()),
    save: (id, s) => void m.set(id, structuredClone(s)),
  };
}
