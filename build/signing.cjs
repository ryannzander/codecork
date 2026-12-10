/**
 * Which signing this run will do, worked out from the credentials in the environment.
 * Read by build/pack.cjs (the packaging settings) and by CI (to say what was built).
 */
const env = process.env;

const SIGNING = [
  "CSC_LINK", "CSC_KEY_PASSWORD", "CSC_NAME", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD",
  "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER",
  "AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_SIGN_ENDPOINT", "AZURE_SIGN_ACCOUNT", "AZURE_SIGN_PROFILE", "AZURE_SIGN_PUBLISHER",
];
// CI hands over a secret that does not exist as an empty string, which the packager would take for a certificate.
for (const name of SIGNING) if ((env[name] ?? "").trim() === "") delete env[name];

const has = (...names) => names.every((name) => env[name] !== undefined);

const mac = process.platform === "darwin" && (has("CSC_LINK") || has("CSC_NAME"));
const notarize = mac && (has("APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID") || has("APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"));
const azure =
  process.platform === "win32" &&
  has("AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_SIGN_ENDPOINT", "AZURE_SIGN_ACCOUNT", "AZURE_SIGN_PROFILE", "AZURE_SIGN_PUBLISHER");
const win = process.platform === "win32" && (azure || has("WIN_CSC_LINK"));

// Without a certificate of ours, never pick up whatever happens to be in this machine's keychain.
if (!mac) env.CSC_IDENTITY_AUTO_DISCOVERY = "false";

/** What this run will do, in words, for the build log. */
const plan = { mac: mac ? (notarize ? "signed and notarized" : "signed, NOT notarized") : "ad-hoc", windows: win ? (azure ? "signed (Azure Trusted Signing)" : "signed") : "unsigned" };

module.exports = { mac, notarize, win, azure, plan };
