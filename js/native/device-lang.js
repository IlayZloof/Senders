/**
 * Native app: the device language (@capacitor/device) as the default UI language when the user never
 * picked one (js/i18n.js readLang(): saved choice > device > 'en'). Loaded with a dynamic import()
 * only when isNative(); the website uses navigator.language(s).
 */
import { Device } from '@capacitor/device';
import { syncDeviceLang } from '../i18n.js';

export async function syncNativeLang() {
  return syncDeviceLang(async () => (await Device.getLanguageCode()).value);
}
