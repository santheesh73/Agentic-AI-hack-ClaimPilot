import type { NextConfig } from "next";

// Next injects inline scripts, so script-src allows them: a nonce-based policy would force every page to render
// dynamically (see Next's CSP guide). The policy still blocks foreign scripts, framing, plugins and exfiltration
// by fetch or form post. React needs eval in development only.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// Baseline response headers (F-014).
const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  /* config options here */
  // app/api/cases/sample/route.ts reads samples/* via a dynamically-built path
  // (the filename depends on a request body value), which Next's build-time
  // file tracer can't follow statically -- without this, the serverless
  // function bundle on Vercel may not include samples/*, and the "Load sample
  // case" buttons would fail with ENOENT in production despite working in dev.
  outputFileTracingIncludes: {
    "/api/cases/sample": ["./samples/**"],
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
