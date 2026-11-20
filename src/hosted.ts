/** Build a lazy, deduplicated session restore. Creating it never reads credentials.
 * Keep this in memory only: a previous launch must not authorize a future restore.
 */
export function hostedRestore(load: () => Promise<{ signed_in: boolean }>) {
  let pending: Promise<{ signed_in: boolean }> | undefined;
  return () => {
    if (!pending) {
      pending = load().catch((error) => {
        pending = undefined;
        throw error;
      });
    }
    return pending;
  };
}
