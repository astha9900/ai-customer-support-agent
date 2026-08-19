import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The CRM + policy files are read from disk at runtime by the agent tools.
  outputFileTracingIncludes: {
    "/api/**": ["./data/**"],
  },
};

export default nextConfig;
