// Preloaded with `node --import` (NODE_OPTIONS) by scripts that talk to GitHub through Node's fetch,
// such as release-please (scripts/release.sh). It retries a request whose TCP connection never opened.
//
// Why: from WSL on the maintainer's machine, about 1 in 10 new HTTPS connections to one address times out
// at connect (WSL's NAT, not GitHub). release-please makes
// hundreds of API calls per run and has no retry for that, so nearly every local run died on one.
//
// Only connect-phase failures are retried: the request never left this machine, so even a POST
// cannot be applied twice. Anything that failed after connecting is passed straight through.
const RETRYABLE = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);
const ATTEMPTS = 5;

const original = globalThis.fetch;
if (typeof original === "function") {
  globalThis.fetch = async function fetchWithConnectRetry(input, init) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await original(input, init);
      } catch (error) {
        const code = error?.cause?.code ?? error?.code;
        if (attempt >= ATTEMPTS || !RETRYABLE.has(code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      }
    }
  };
}
