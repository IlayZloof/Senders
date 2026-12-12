/**
 * Admin moderation queue (admin.html): open reports from the reports table (migration 025) with
 * view / dismiss / remove content / suspend user, using the existing admin capabilities
 * (deleteJumpVideo, deleteSpot, updateUserStatus) plus comment/post deletion (025 policies).
 * docs/native-apps.md "Moderation".
 */
import {
  deleteJumpVideo,
  deleteJumpVideoComment,
  deleteSpot,
  deleteSpotPost,
  getReports,
  resolveReport,
  updateUserStatus,
} from './store.js';
import { t } from './i18n.js';
import { reportTargetUrl } from './data-guards.js';

export { reportTargetUrl };

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Removes the reported content; returns a short action label for the report row. */
export async function removeReportedContent(report) {
  switch (report.target_type) {
    case 'video':
      await deleteJumpVideo(report.target_id);
      return 'video removed';
    case 'comment':
      await deleteJumpVideoComment(report.target_id);
      return 'comment removed';
    case 'post':
      await deleteSpotPost(report.target_id);
      return 'post removed';
    case 'spot':
      await deleteSpot(report.target_id);
      return 'spot removed';
    default:
      throw new Error('nothing to remove');
  }
}

function card(r) {
  const url = reportTargetUrl(r);
  const ctx = r.context || {};
  const canRemove = ['video', 'comment', 'post', 'spot'].includes(r.target_type);
  const userId = r.target_user_id || (r.target_type === 'user' ? r.target_id : '');
  return `
    <div class="admin-pending-card admin-report-card" data-report="${esc(r.id)}">
      <strong>${esc(t(`mod.type.${r.target_type}`))} · ${esc(t(`report.reason.${r.reason}`))}</strong>
      <p class="admin-report-meta">
        ${esc(t('mod.reporter'))}: ${esc(r.reporterName || r.reporter_id)} · ${esc(new Date(r.created_at).toLocaleString())}
        ${r.targetUserName || userId ? ` · ${esc(t('mod.owner'))}: ${esc(r.targetUserName || userId)}` : ''}
      </p>
      ${ctx.excerpt ? `<div class="admin-report-excerpt">${esc(ctx.excerpt)}</div>` : ''}
      ${r.details ? `<div class="admin-report-excerpt">${esc(r.details)}</div>` : ''}
      <div class="mod-inline-actions">
        ${url ? `<a class="btn btn-ghost btn-sm" href="${esc(url)}" target="_blank" rel="noopener">${esc(t('mod.view'))}</a>` : ''}
        <button type="button" class="btn btn-ghost btn-sm" data-mod-act="dismiss">${esc(t('mod.dismiss'))}</button>
        ${canRemove ? `<button type="button" class="btn btn-danger btn-sm" data-mod-act="remove">${esc(t('mod.remove'))}</button>` : ''}
        ${userId ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-mod-act="ban" data-user="${esc(userId)}">${esc(t('mod.ban'))}</button>` : ''}
      </div>
      <p class="form-hint" data-mod-status hidden></p>
    </div>
  `;
}

export async function mountModerationQueue(container, countEl) {
  if (!container) return;
  let reports = [];
  const render = () => {
    if (countEl) countEl.textContent = reports.length ? `(${reports.length})` : '';
    container.innerHTML = reports.length ? reports.map(card).join('') : `<p class="muted">${esc(t('mod.empty'))}</p>`;
  };
  try {
    reports = await getReports({ status: 'open' });
  } catch (err) {
    container.innerHTML = `<p class="muted">${esc(t('mod.fail'))}${esc(err?.message || '')}</p>`;
    return;
  }
  render();

  container.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-mod-act]');
    if (!btn) return;
    const cardEl = btn.closest('[data-report]');
    const report = reports.find((r) => r.id === cardEl?.getAttribute('data-report'));
    if (!report) return;
    const act = btn.getAttribute('data-mod-act');
    if (act === 'remove' && !window.confirm(t('mod.confirmRemove'))) return;
    if (act === 'ban' && !window.confirm(t('mod.confirmBan'))) return;
    const statusEl = cardEl.querySelector('[data-mod-status]');
    cardEl.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      if (act === 'dismiss') {
        await resolveReport(report.id, 'dismissed');
      } else if (act === 'remove') {
        await resolveReport(report.id, 'actioned', await removeReportedContent(report));
      } else if (act === 'ban') {
        await updateUserStatus(btn.getAttribute('data-user'), 'disabled');
        await resolveReport(report.id, 'actioned', 'user suspended');
      }
      reports = reports.filter((r) => r.id !== report.id);
      render();
    } catch (err) {
      cardEl.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      statusEl.textContent = `${t('mod.fail')}${err?.message || ''}`;
      statusEl.hidden = false;
    }
  });
}
