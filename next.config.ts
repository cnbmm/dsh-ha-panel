import type { NextConfig } from "next";

const DSH_UPSTREAM = "http://127.0.0.1:3080";

const nextConfig: NextConfig = {
  output: "standalone",
  // Task 18: the trailing-slash 308 re-serializes the query string, which
  // destroys dsh's "/plugins/??list&rev=x" combo syntax ("?@scope/…" becomes
  // "%3F%40scope/…=" — the shim comment's "path normalizers mangle it"). Let
  // /plugins requests flow straight into the fidelity-forwarder route.
  skipTrailingSlashRedirect: true,
  /* config options here */
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  async rewrites() {
    return {
      beforeFiles: [
        // DeepSeek Harness static/asset paths that the dsh UI references with
        // root-absolute URLs. Requests carrying ?XTransformPort=3080 are served
        // directly by the gateway; these rewrites are the no-query fallback.
        // NOTE: "/plugins" is intentionally NOT here — the raw combo syntax
        // needs byte-exact forwarding and would get mangled on the way;
        // src/app/plugins/[[...path]]/route.ts owns that path instead.
        { source: "/assets/:path*", destination: `${DSH_UPSTREAM}/assets/:path*` },
        { source: "/favicon.svg", destination: `${DSH_UPSTREAM}/favicon.svg` },
        { source: "/manifest.webmanifest", destination: `${DSH_UPSTREAM}/manifest.webmanifest` },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
