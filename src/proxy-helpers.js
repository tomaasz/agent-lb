// Pure shared proxy helpers extracted to break the src/server.js <-> src/mitm.js
// circular import. Zero internal or external dependencies.

/**
 * Resolve an account pin token (qualified accountUuid/orgUuid, id, accountUuid,
 * orgUuid, exact name, or display name prefix before " (") to its account index,
 * or null if empty/unmatched.
 *
 * The rotation index is deliberately NOT accepted. It is array position, so
 * deleting an account would silently repoint every later pin at a DIFFERENT
 * account — a wrong-account misroute rather than an honest failure.
 */
export function resolveAccountPin(accountManager, token) {
  const accounts = accountManager?.accounts || [];
  const norm = (s) => (s || '').trim().toLowerCase();
  const t = norm(token);
  if (!t) return null;

  const at = (pick) => accounts.findIndex((a) => norm(pick(a)) === t);
  const qualified = accounts.findIndex(
    (a) =>
      a.accountUuid &&
      a.orgUuid &&
      `${norm(a.accountUuid)}/${norm(a.orgUuid)}` === t,
  );

  for (const i of [
    qualified,
    at((a) => a.id),
    at((a) => a.accountUuid),
    at((a) => a.orgUuid),
    at((a) => a.name),
    at((a) => (a.name || '').split(' (')[0]), // display name minus the org suffix
  ]) {
    if (i >= 0) return i;
  }

  return null;
}

/**
 * What actually went wrong on a failed connect, as a string worth printing.
 *
 * Node's happy-eyeballs dialer (`autoSelectFamily`) reports a connect where
 * every address failed as an AggregateError with an empty `message` and
 * per-address reasons in `.errors`. Global fetch wraps the same failure in a
 * TypeError('fetch failed') with the real error in `.cause`.
 */
export function describeConnectError(err) {
  const reasons = (e) =>
    Array.isArray(e?.errors)
      ? e.errors.map((c) => c?.message).filter(Boolean)
      : [];
  const own = reasons(err);
  return (
    (own.length ? own : reasons(err?.cause)).join('; ') ||
    err?.cause?.message ||
    err?.message
  );
}
