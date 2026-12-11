export function sqliteRunGeneration(store) {
  const key = 'control:run-generation';
  return {
    read: () => store.get(key) ?? 0,
    write: generation => store.put(key, generation),
    transaction: write => store.transaction(write)
  };
}
