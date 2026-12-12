/**
 * "Delete account" section (edit-profile.html, waiting.html). Opens an inline confirmation that
 * needs the confirm word typed, then calls deleteMyAccount() (Worker POST /api/account/delete).
 * docs/native-apps.md "Account deletion".
 */
import { deleteMyAccount } from './store.js';
import { t } from './i18n.js';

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

/** Renders the section into `container`; `onDeleted` runs after a successful deletion. */
export function mountAccountDelete(container, { onDeleted } = {}) {
  if (!container) return;
  container.innerHTML = `
    <section class="account-delete" aria-labelledby="accountDeleteTitle">
      <h2 class="account-delete-title" id="accountDeleteTitle">${esc(t('account.delete.title'))}</h2>
      <p class="account-delete-lead">${esc(t('account.delete.lead'))}</p>
      <button type="button" class="btn btn-danger-ghost" data-ad-open>${esc(t('account.delete.open'))}</button>
      <div class="account-delete-confirm" data-ad-panel hidden>
        <label class="form-group">
          <span>${esc(t('account.delete.confirmLabel'))}</span>
          <input type="text" data-ad-input autocomplete="off" autocapitalize="characters" spellcheck="false">
        </label>
        <div class="form-error" data-ad-error hidden></div>
        <p class="form-info" data-ad-status hidden></p>
        <div class="account-delete-actions">
          <button type="button" class="btn btn-ghost" data-ad-cancel>${esc(t('account.delete.cancel'))}</button>
          <button type="button" class="btn btn-danger" data-ad-confirm disabled>${esc(t('account.delete.confirm'))}</button>
        </div>
      </div>
      <p class="form-hint account-delete-help"><a href="/delete-account.html">${esc(t('account.delete.help'))}</a></p>
    </section>
  `;
  const panel = container.querySelector('[data-ad-panel]');
  const input = container.querySelector('[data-ad-input]');
  const confirmBtn = container.querySelector('[data-ad-confirm]');
  const errorEl = container.querySelector('[data-ad-error]');
  const statusEl = container.querySelector('[data-ad-status]');
  const word = t('account.delete.confirmWord');
  const matches = () => {
    const v = String(input.value || '').trim();
    return v === word || v.toUpperCase() === 'DELETE';
  };

  container.querySelector('[data-ad-open]').addEventListener('click', () => {
    panel.hidden = false;
    input.focus();
  });
  container.querySelector('[data-ad-cancel]').addEventListener('click', () => {
    panel.hidden = true;
    input.value = '';
    confirmBtn.disabled = true;
    errorEl.hidden = true;
  });
  input.addEventListener('input', () => {
    confirmBtn.disabled = !matches();
  });
  confirmBtn.addEventListener('click', async () => {
    if (!matches()) return;
    confirmBtn.disabled = true;
    errorEl.hidden = true;
    statusEl.textContent = t('account.delete.working');
    statusEl.hidden = false;
    try {
      await deleteMyAccount();
      statusEl.textContent = t('account.delete.done');
      if (onDeleted) onDeleted();
      else setTimeout(() => window.location.replace('index.html'), 1200);
    } catch (err) {
      statusEl.hidden = true;
      errorEl.textContent = errorText(err);
      errorEl.hidden = false;
      confirmBtn.disabled = !matches();
    }
  });
}
