/**
 * In-app Settings (edit-profile.html, reached from the profile page / nav): language picker and
 * account deletion. The language choice is saved (LANG_KEY) and applied at once (setLang reloads).
 */
import { readLang, savedLang, setLang, t } from './i18n.js';
import { mountAccountDelete } from './account-delete.js';

const LANG_OPTIONS = [
  { value: 'he', label: 'עברית', dir: 'rtl' },
  { value: 'en', label: 'English', dir: 'ltr' },
];

export function settingsHtml(lang = readLang()) {
  const buttons = LANG_OPTIONS.map((o) => {
    const on = o.value === lang;
    return `<button type="button" class="btn ${on ? 'btn-primary' : 'btn-ghost'} settings-lang-btn" data-settings-lang="${o.value}"
      lang="${o.value}" dir="${o.dir}" aria-pressed="${on ? 'true' : 'false'}">${o.label}</button>`;
  }).join('');
  return `
    <section class="settings-card" id="settings" aria-labelledby="settingsTitle">
      <h2 class="settings-title" id="settingsTitle">${t('settings.title')}</h2>
      <div class="settings-row" role="group" aria-labelledby="settingsLangLabel">
        <h3 class="settings-label" id="settingsLangLabel">${t('settings.language')}</h3>
        <p class="form-hint">${savedLang() ? t('settings.languageSaved') : t('settings.languageAuto')}</p>
        <div class="settings-lang">${buttons}</div>
      </div>
      <div id="accountDeleteMount"></div>
    </section>`;
}

/** Renders Settings into `container` and binds it. */
export function mountSettings(container, { onDeleted } = {}) {
  if (!container) return;
  container.innerHTML = settingsHtml();
  container.querySelectorAll('[data-settings-lang]').forEach((btn) => {
    btn.addEventListener('click', () => setLang(btn.getAttribute('data-settings-lang')));
  });
  mountAccountDelete(container.querySelector('#accountDeleteMount'), { onDeleted });
}
