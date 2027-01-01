import { it, expect } from 'vitest';
import { RegistryStore } from '../../src/registry/store.js';
it('a database connection that dies while idle does not crash the process', async () => {
  const s = RegistryStore.connect('postgres://pm:pm@127.0.0.1:1/none');
  expect(() => s.pool.emit('error', new Error('Connection terminated unexpectedly'), undefined as never)).not.toThrow();
  await s.close();
});
