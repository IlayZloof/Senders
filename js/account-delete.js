/**
 * "Delete account" (Settings section of edit-profile.html). The button opens a confirmation dialog
 * that needs the confirm word typed, then calls deleteMyAccount() (Worker POST /api/account/delete).
 * docs/native-apps.md "Account deletion".
 */
import { deleteMyAccount } from './store.js';
import { legalHref, t } from './i18n.js';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function errorText(err) {
  const code = String(err?.code || '');
  if (code === 'last_admin') return t('account.delete.errLastAdmin');
  if (code === 'unauthenticated') return t('account.delete.errAuth');
  if (code === 'network') return t('account.delete.errNetwork');
  return t('account.delete.errGeneric');
}

/** True when the typed text confirms (the localized word, or DELETE in any language). */
export function confirmWordMatches(value, word = t('account.delete.confirmWord')) {
  const v = String(value || '').trim();
  return v === word || v.toUpperCase() === 'DELETE';
}

/** Confirmation dialog; resolves true after a successful deletion, false when cancelled. */
export function openAccountDeleteDialog() {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'mod-overlay';
    el.innerHTML = `
      <div class="mod-dialog account-delete-dialog" role="alertdialog" aria-modal="true" aria-labelledby="adDialogTitle" aria-describedby="adDialogLead">
        <h2 class="mod-title" id="adDialogTitle">${esc(t('account.delete.dialogTitle'))}</h2>
        <p class="mod-lead" id="adDialogLead">${esc(t('account.delete.lead'))}</p>
        <label class="form-group">
          <span>${esc(t('account.delete.confirmLabel'))}</span>
          <input type="text" data-ad-input autocomplete="off" autocapitalize="characters" spellcheck="false">
        </label>
        <div class="form-error" data-ad-error role="alert" hidden></div>
        <p class="form-info" data-ad-status hidden></p>
        <div class="mod-actions">
          <button type="button" class="btn btn-ghost" data-ad-cancel>${esc(t('account.delete.cancel'))}</button>
          <button type="button" class="btn btn-danger" data-ad-confirm disabled>${esc(t('account.delete.confirm'))}</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    const input = el.querySelector('[data-ad-input]');
    const confirmBtn = el.querySelector('[data-ad-confirm]');
    const cancelBtn = el.querySelector('[data-ad-cancel]');
    const errorEl = el.querySelector('[data-ad-error]');
    const statusEl = el.querySelector('[data-ad-status]');
    let busy = false;
    const finish = (value) => {
      el.remove();
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && !busy) finish(false);
    };
    document.addEventListener('keydown', onKey);
    el.addEventListener('click', (e) => {
      if (e.target === el && !busy) finish(false);
    });
    cancelBtn.addEventListener('click', () => !busy && finish(false));
    input.addEventListener('input', () => {
      confirmBtn.disabled = busy || !confirmWordMatches(input.value);
    });
    confirmBtn.addEventListener('click', async () => {
      if (busy || !confirmWordMatches(input.value)) return;
      busy = true;
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      errorEl.hidden = true;
      statusEl.textContent = t('account.delete.working');
      statusEl.hidden = false;
      try {
        await deleteMyAccount();
        statusEl.textContent = t('account.delete.done');
        setTimeout(() => finish(true), 900);
      } catch (err) {
        busy = false;
        cancelBtn.disabled = false;
        statusEl.hidden = true;
        errorEl.textContent = errorText(err);
        errorEl.hidden = false;
        confirmBtn.disabled = !confirmWordMatches(input.value);
      }
    });
    input.focus();
  });
}

/** Renders the section into `container`; `onDeleted` runs after a successful deletion. */
export function mountAccountDelete(container, { onDeleted } = {}) {
  if (!container) return;
  container.innerHTML = `
    <section class="account-delete" aria-labelledby="accountDeleteTitle">
      <h3 class="account-delete-title" id="accountDeleteTitle">${esc(t('account.delete.title'))}</h3>
      <p class="account-delete-lead">${esc(t('account.delete.short'))}</p>
      <button type="button" class="btn btn-danger-ghost" data-ad-open>${esc(t('account.delete.open'))}</button>
      <p class="form-hint account-delete-help"><a href="${esc(legalHref('delete-account'))}" data-legal-fixed>${esc(t('account.delete.help'))}</a></p>
    </section>
  `;
  container.querySelector('[data-ad-open]').addEventListener('click', async () => {
    if (!(await openAccountDeleteDialog())) return;
    if (onDeleted) onDeleted();
    else window.location.replace('login.html');
  });
}
