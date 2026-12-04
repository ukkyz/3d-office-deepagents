/** @type {import('next').NextConfig} */
const nextConfig = {
  // Native/libsql and LangChain packages must stay as runtime requires in route handlers.
  serverExternalPackages: [
    "@libsql/client",
    "@libsql/linux-x64-gnu",
    "libsql",
    "@langchain/core",
    "@langchain/langgraph",
    "@langchain/openai",
    "deepagents",
    "langchain",
  ],
  outputFileTracingIncludes: {
    "/api/**": ["./lib/server/db/migrations/**/*", "./config/**/*"],
  },
};

export default nextConfig;
