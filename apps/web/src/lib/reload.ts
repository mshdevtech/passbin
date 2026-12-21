/**
 * Reload the page on purpose (the PassBin logo). Once the person has confirmed it, the
 * "leave this page?" warning for running cloud uploads isn't shown a second time.
 */
let confirmed = false;

export const reloadConfirmed = () => confirmed;

export function reloadPage(alreadyConfirmed = false) {
  confirmed = alreadyConfirmed;
  window.location.reload();
}
