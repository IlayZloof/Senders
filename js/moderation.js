/**
 * Report & block UI (App Store guideline 1.2; docs/native-apps.md "Moderation").
 * openReportDialog(): reason + optional details -> reports table (store.reportContent).
 * confirmBlockUser(): confirmation -> user_blocks (store.blockUser); the blocked user's reels,
 * comments and posts disappear for the viewer.
 */
import { blockUser, reportContent } from './store.js';
import { REPORT_REASONS } from './data-guards.js';
import { t } from './i18n.js';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function overlay(html) {
  const el = document.createElement('div');
  el.className = 'mod-overlay';
  el.innerHTML = `<div class="mod-dialog" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(el);
  return el;
}

function close(el) {
  el?.remove();
}

/**
 * Report dialog. `target` = { targetType, targetId, targetUserId?, context?, title? }.
 * Resolves true when a report was filed, false when cancelled.
 */
export function openReportDialog(target) {
  return new Promise((resolve) => {
    const titleKey = `report.title.${target.targetType}`;
    const el = overlay(`
      <form class="mod-form">
        <h2 class="mod-title">${esc(t(titleKey))}</h2>
        <p class="mod-lead">${esc(t('report.lead'))}</p>
        <label class="form-group">
          <span>${esc(t('report.reason'))}</span>
          <select name="reason" required>
            <option value="">${esc(t('report.choose'))}</option>
            ${REPORT_REASONS.map((r) => `<option value="${r}">${esc(t(`report.reason.${r}`))}</option>`).join('')}
          </select>
        </label>
        <label class="form-group">
          <span>${esc(t('report.details'))} <span class="form-hint">(${esc(t('common.optional'))})</span></span>
          <textarea name="details" rows="3" maxlength="1000"></textarea>
        </label>
        <div class="form-error" data-mod-error hidden></div>
        <p class="form-info" data-mod-info hidden></p>
        <div class="mod-actions">
          <button type="button" class="btn btn-ghost" data-mod-cancel>${esc(t('common.cancel'))}</button>
          <button type="submit" class="btn btn-primary" data-mod-submit>${esc(t('report.send'))}</button>
        </div>
      </form>
    `);
    const form = el.querySelector('form');
    const errorEl = el.querySelector('[data-mod-error]');
    const infoEl = el.querySelector('[data-mod-info]');
    const submit = el.querySelector('[data-mod-submit]');
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      close(el);
      resolve(value);
    };
    el.querySelector('[data-mod-cancel]').addEventListener('click', () => finish(false));
    el.addEventListener('click', (e) => {
      if (e.target === el) finish(false);
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const reason = String(fd.get('reason') || '');
      if (!reason) {
        errorEl.textContent = t('report.needReason');
        errorEl.hidden = false;
        return;
      }
      submit.disabled = true;
      errorEl.hidden = true;
      try {
        await reportContent({ ...target, reason, details: String(fd.get('details') || '') });
        infoEl.textContent = t('report.thanks');
        infoEl.hidden = false;
        form.querySelectorAll('select, textarea, [data-mod-submit]').forEach((n) => { n.disabled = true; });
        setTimeout(() => finish(true), 1400);
      } catch (err) {
        submit.disabled = false;
        errorEl.textContent = err?.code === 'unauthenticated' ? t('report.needLogin') : t('report.fail');
        errorEl.hidden = false;
      }
    });
    el.querySelector('select')?.focus();
  });
}

/** Confirm + block. Resolves true when the user was blocked. */
export function confirmBlockUser(userId, displayName = '') {
  return new Promise((resolve) => {
    const name = displayName || t('common.user');
    const el = overlay(`
      <h2 class="mod-title">${esc(t('block.title', { name }))}</h2>
      <p class="mod-lead">${esc(t('block.lead'))}</p>
      <div class="form-error" data-mod-error hidden></div>
      <div class="mod-actions">
        <button type="button" class="btn btn-ghost" data-mod-cancel>${esc(t('common.cancel'))}</button>
        <button type="button" class="btn btn-danger" data-mod-confirm>${esc(t('block.confirm'))}</button>
      </div>
    `);
    const errorEl = el.querySelector('[data-mod-error]');
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      close(el);
      resolve(value);
    };
    el.querySelector('[data-mod-cancel]').addEventListener('click', () => finish(false));
    el.addEventListener('click', (e) => {
      if (e.target === el) finish(false);
    });
    el.querySelector('[data-mod-confirm]').addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try {
        await blockUser(userId);
        finish(true);
      } catch (err) {
        e.currentTarget.disabled = false;
        errorEl.textContent = err?.code === 'unauthenticated' ? t('report.needLogin') : t('block.fail');
        errorEl.hidden = false;
      }
    });
  });
}
