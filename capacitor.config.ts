import type { CapacitorConfig } from '@capacitor/cli';

/**
 * iOS + Android app shell (docs/native-apps.md). The environment comes from SENDERS_ENV (dev|prod,
 * default dev) when running `npx cap ...` (npm run native:dev / native:prod set it), from the web
 * build in native-web/ (config/<env>.env), and per platform from build settings set by CI:
 *   Android  applicationId / label: gradle -PAPP_ID -PAPP_LABEL (android/app/build.gradle)
 *   iOS      bundle id / display name: ios/App/Config/Env.xcconfig (dev.xcconfig | prod.xcconfig)
 *     prod   co.aviz.senders      "Senders"
 *     dev    co.aviz.senders.dev  "Senders Dev"
 * The Android namespace / Java package stays co.aviz.senders for both environments.
 */
const ENV = process.env.SENDERS_ENV === 'prod' ? 'prod' : 'dev';

const APPS = {
  prod: { appId: 'co.aviz.senders', appName: 'Senders' },
  dev: { appId: 'co.aviz.senders.dev', appName: 'Senders Dev' },
} as const;

const config: CapacitorConfig = {
  appId: APPS[ENV].appId,
  appName: APPS[ENV].appName,
  // scripts/prepare-native-web.mjs: dist/ without the service worker / web-only files, and with the
  // spot photos downscaled for the app.
  webDir: 'native-web',
  // Page origins: capacitor://localhost (iOS), https://localhost (Android). Both are allowed by the
  // Worker's CORS (worker.js ALLOWED_ORIGINS) for /api/*.
  ios: {
    contentInset: 'never',
  },
  plugins: {
    SocialLogin: {
      // Google + Sign in with Apple only; no Facebook/Twitter SDKs in the apps.
      providers: { google: true, apple: true, facebook: false, twitter: false },
      logLevel: 1,
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
  },
};

export default config;
