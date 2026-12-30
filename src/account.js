// Everything stored on the device (photo cache, folder selection, pending
// edits, …) belongs to one pCloud account. Signing back in to the same account
// keeps it, so an expired session costs nothing; signing in to another one
// clears it first, or the two libraries would be mixed.
import { getAccountId } from './pcloud.js';
import { isNewSignIn, confirmSignIn, logout } from './auth.js';
import { clearAllStores } from './db.js';
import { log } from './log.js';

const ACCOUNT_KEY = 'mappho_account';
// Settings of the device or the sign-in itself rather than of the library.
const KEEP = new Set(['pcloud_token', 'pcloud_host', 'pcloud_deviceid', 'pcloud_new_signin', 'mappho-grid-zoom-cols', ACCOUNT_KEY]);

// Call before anything reads the local data. Resolves to true if another
// account's data was cleared; the caller should then reload the page. Throws,
// signed out, if a new sign-in can't be matched to an account.
export async function checkAccount() {
  const known = localStorage.getItem(ACCOUNT_KEY);
  if (!isNewSignIn()) {
    // Signed in before accounts were recorded. Needn't hold up an offline start.
    if (!known) {
      getAccountId()
        .then(id => localStorage.setItem(ACCOUNT_KEY, id))
        .catch(e => log('Account', `could not be identified yet: ${e.message}`));
    }
    return false;
  }

  let id;
  try { id = await getAccountId(); }
  catch (e) { logout(); throw e; }

  const switched = known != null && known !== id;
  if (switched) {
    log('Account', 'different pCloud account — clearing local data');
    await clearAllStores();
    for (const key of Object.keys(localStorage)) if (!KEEP.has(key)) localStorage.removeItem(key);
  }
  // Last, so that being killed midway repeats the clean-up on the next start.
  localStorage.setItem(ACCOUNT_KEY, id);
  confirmSignIn();
  return switched;
}
