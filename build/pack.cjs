/**
 * How the app is packaged: electron-builder.yml, plus signing, which depends on
 * which certificates this machine was given.
 *
 * With nothing set, the result is what it always was: an ad-hoc signature on
 * macOS and unsigned installers on Windows. Signing turns on by itself when the
 * credentials are in the environment (CI maps them from repository secrets; see
 * "Signed builds" in the README):
 *
 *   macOS    CSC_LINK + CSC_KEY_PASSWORD          a Developer ID Application certificate (.p12, base64)
 *            and, to notarize, either
 *            APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID, or
 *            APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER
 *   Windows  WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD  a code-signing certificate (.pfx, base64), or
 *            AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET with
 *            AZURE_SIGN_ENDPOINT + AZURE_SIGN_ACCOUNT + AZURE_SIGN_PROFILE + AZURE_SIGN_PUBLISHER (Azure Trusted Signing)
 */
const { mac, notarize, win, azure } = require("./signing.cjs");
const env = process.env;

module.exports = {
  extends: "electron-builder.yml",
  // With a certificate present, a build that fails to sign is a failed build, not a quietly unsigned one.
  forceCodeSigning: mac || win,
  mac: mac
    ? {
        // The hardened runtime is what notarization requires; the entitlements are the few things it would otherwise forbid.
        hardenedRuntime: true,
        entitlements: "build/entitlements.mac.plist",
        entitlementsInherit: "build/entitlements.mac.plist",
        ...(notarize ? {} : { notarize: false }),
      }
    : {
        // "-" is an ad-hoc signature: Apple Silicon refuses to start an app that has none at all.
        identity: "-",
        hardenedRuntime: false,
        notarize: false,
      },
  ...(azure
    ? {
        win: {
          azureSignOptions: {
            publisherName: env.AZURE_SIGN_PUBLISHER,
            endpoint: env.AZURE_SIGN_ENDPOINT,
            codeSigningAccountName: env.AZURE_SIGN_ACCOUNT,
            certificateProfileName: env.AZURE_SIGN_PROFILE,
          },
        },
      }
    : {}),
};
