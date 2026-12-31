const { PHASE_PRODUCTION_BUILD, PHASE_DEVELOPMENT_SERVER } = require('next/constants');

/**
 * NEXT_PUBLIC_API_URL is inlined into the client bundle at build time, so a production build without
 * it would silently call http://localhost:5000 from every user's browser (audit P2-10). `next build`
 * therefore fails unless it is an absolute http(s) URL. Exceptions, for local and isolated test
 * builds only:
 *   - ALLOW_LOCALHOST_API_FALLBACK=true  build anyway with the localhost fallback (prints a warning)
 *   - NODE_ENV set to something other than 'production' (e.g. NODE_ENV=test next build)
 * `next dev` never checks. Vercel Production AND Preview environments must define the variable.
 */
function assertProductionApiUrl(env = process.env) {
  const raw = (env.NEXT_PUBLIC_API_URL || '').trim();
  if (raw) {
    let url = null;
    try { url = new URL(raw); } catch { url = null; }
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      throw new Error(`NEXT_PUBLIC_API_URL must be an absolute http(s) URL such as https://api.spaceautotech.com (got "${raw.slice(0, 100)}").`);
    }
    return { apiUrl: raw, fallback: false };
  }
  if (env.ALLOW_LOCALHOST_API_FALLBACK === 'true' || (env.NODE_ENV && env.NODE_ENV !== 'production')) {
    console.warn('Warning: NEXT_PUBLIC_API_URL is not set: this build calls http://localhost:5000. Local/test use only, never deploy it.');
    return { apiUrl: 'http://localhost:5000', fallback: true };
  }
  throw new Error(
    'NEXT_PUBLIC_API_URL is not set. A production build would call http://localhost:5000 from every browser. ' +
    'Set it (e.g. NEXT_PUBLIC_API_URL=https://api.spaceautotech.com, also for Vercel Preview builds), or for a local/test build only set ALLOW_LOCALHOST_API_FALLBACK=true.'
  );
}

/** http(s) origin of the API plus its Socket.IO ws(s) origin; [] when the URL is unusable. */
function apiOrigins(apiUrl) {
  try {
    const url = new URL(apiUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return [];
    return [url.origin, `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`];
  } catch {
    return [];
  }
}

/**
 * Content-Security-Policy for the app (audit SEC-01, safe phase). Scripts only from this origin and
 * Google Identity Services; network only to this origin, the API (HTTPS + Socket.IO WSS) and Google;
 * images also from OpenStreetMap tiles, the Leaflet marker icons on unpkg and Google avatars.
 * 'unsafe-inline' stays in script-src because Next.js emits inline bootstrap scripts and nonces
 * would force every page to render dynamically; third-party script ORIGINS are still blocked, and
 * object/base/form/frame-ancestors are locked. `next dev` also needs eval and the HMR websocket.
 * M-02: script-src-attr 'none' blocks inline event-handler ATTRIBUTES (onerror=, onclick=, ...), the
 * usual payload of an HTML-injection bug (`<img src=x onerror=...>`; <script> elements inserted
 * through innerHTML never execute anyway). React attaches listeners in JavaScript and Next emits no
 * handler attributes; CI checks the built HTML (scripts/checkBuiltHtml.mjs). Browsers without
 * script-src-attr fall back to script-src (no change for them).
 * PWA: the manifest and the service worker (public/sw.js) may only come from this origin.
 */
function buildContentSecurityPolicy({ apiUrl, dev = false } = {}) {
  const api = apiOrigins(apiUrl || 'http://localhost:5000');
  const google = 'https://accounts.google.com';
  const directives = {
    'default-src': ["'self'"],
    'script-src': ["'self'", "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : []), google],
    'script-src-attr': ["'none'"],
    'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', google],
    'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com'],
    'img-src': ["'self'", 'data:', 'blob:', 'https://*.tile.openstreetmap.org', 'https://unpkg.com', 'https://*.googleusercontent.com', ...api.slice(0, 1)],
    'connect-src': ["'self'", ...api, google, 'data:', 'blob:', ...(dev ? ['ws://localhost:*', 'http://localhost:*'] : [])],
    'frame-src': ["'self'", google],
    'worker-src': ["'self'"],
    'manifest-src': ["'self'"],
    'media-src': ["'self'", 'data:', 'blob:'],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'", google],
    'frame-ancestors': ["'none'"],
  };
  return Object.entries(directives).map(([k, v]) => `${k} ${[...new Set(v)].join(' ')}`).join('; ');
}

/**
 * public/ground-monitoring/ (audit GM-02). Served sandboxed WITHOUT allow-same-origin even when
 * opened in its own tab, so it never shares this origin's localStorage tokens. It has no network access
 * at all (connect-src 'none'): live data and commands reach it from the SCADA wrapper over postMessage
 * (lib/groundCalibrationBridge.ts). Only this origin may frame it.
 * Keep in sync with vercel.json and the iframe sandbox in app/scada/ground-monitoring/page.tsx.
 */
const GROUND_MONITORING_CSP = [
  'sandbox allow-scripts allow-forms allow-modals allow-downloads',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

/**
 * The service worker script (public/sw.js) is always re-fetched, so a fix reaches every installed app on
 * its next visit; its scope is the whole app. Keep in sync with vercel.json.
 */
const SERVICE_WORKER_HEADERS = [
  { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
  { key: 'Service-Worker-Allowed', value: '/' },
];

/** @type {(opts: { apiUrl: string, dev: boolean }) => import('next').NextConfig} */
const makeNextConfig = ({ apiUrl, dev }) => ({
  reactStrictMode: true,
  poweredByHeader: false,
  // The app root is frontend/ (Vercel root directory). Pinned because Next 15 otherwise picks the
  // repository root as the tracing root when it sees another lockfile above this folder.
  outputFileTracingRoot: __dirname,

  // Transpile React Three Fiber packages for proper bundling
  transpilePackages: ['three', '@react-three/fiber', '@react-three/drei'],

  // Allow build to succeed even with TypeScript/ESLint warnings
  typescript: {
    ignoreBuildErrors: false,
  },
  eslint: {
    ignoreDuringBuilds: false,
  },

  // Image optimization
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'lh3.googleusercontent.com',
      },
      {
        protocol: 'https',
        hostname: 'api.spaceautotech.com',
      },
    ],
  },

  // Security headers
  // Old bookmarks of removed screens (valve manifolds, OMS). Temporary, so browsers do not keep them for ever.
  async redirects() {
    return [
      { source: '/manifolds/:path*', destination: '/scada', permanent: false },
      { source: '/oms/:path*', destination: '/dashboard', permanent: false },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
          {
            key: 'Cross-Origin-Embedder-Policy',
            value: 'unsafe-none',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
      // Nothing may frame the app — except the static Ground Monitoring dashboard below.
      // The app CSP is built here (not in vercel.json) because it depends on NEXT_PUBLIC_API_URL.
      {
        source: '/:path((?!ground-monitoring/).*)',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'Content-Security-Policy',
            value: buildContentSecurityPolicy({ apiUrl, dev }),
          },
        ],
      },
      // PWA service worker: never cached by the browser or a CDN (see SERVICE_WORKER_HEADERS).
      {
        source: '/sw.js',
        headers: SERVICE_WORKER_HEADERS,
      },
      // public/ground-monitoring/ is embedded by /scada/ground-monitoring (same-origin iframe
      // only), sandboxed (GM-02). Keep in sync with vercel.json.
      {
        source: '/ground-monitoring/:path*',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'Content-Security-Policy',
            value: GROUND_MONITORING_CSP,
          },
        ],
      },
    ];
  },
});

// Function form: Next passes the phase, so only `next build` checks the API URL.
module.exports = (phase) => {
  const apiUrl = phase === PHASE_PRODUCTION_BUILD
    ? assertProductionApiUrl(process.env).apiUrl
    : ((process.env.NEXT_PUBLIC_API_URL || '').trim() || 'http://localhost:5000');
  return makeNextConfig({ apiUrl, dev: phase === PHASE_DEVELOPMENT_SERVER });
};
module.exports.assertProductionApiUrl = assertProductionApiUrl;
module.exports.buildContentSecurityPolicy = buildContentSecurityPolicy;
module.exports.GROUND_MONITORING_CSP = GROUND_MONITORING_CSP;
module.exports.SERVICE_WORKER_HEADERS = SERVICE_WORKER_HEADERS;
