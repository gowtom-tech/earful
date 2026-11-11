/** A human challenge verifier. Use it to gate the human check (e.g. Cloudflare Turnstile). */
export interface ChallengeVerifier {
  /**
   * Verify a challenge token. Returns true when the visitor is human.
   * `context.remoteIp` is the visitor's IP when the host supplied one; omit the key when absent.
   */
  verify(token: string, context: { remoteIp?: string }): Promise<boolean>;
}

/** Options for creating a Cloudflare Turnstile verifier. */
export interface TurnstileVerifierOptions {
  /** The site secret. Must be non-empty. */
  secret: string;
  /** Allowed hostnames. When given (and not empty) the token must have been solved on one of them. */
  hostnames?: string[];
  /** The fetch implementation to use. Default: `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Timeout for the verification request in milliseconds. Default: 5000. */
  timeoutMs?: number;
}

/**
 * Create a Cloudflare Turnstile `ChallengeVerifier`.
 *
 * Throws `Error("turnstileVerifier: a secret is required")` when `secret` is empty.
 */
export function turnstileVerifier({
  secret,
  hostnames,
  fetch = globalThis.fetch,
  timeoutMs = 5000,
}: TurnstileVerifierOptions): ChallengeVerifier {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("turnstileVerifier: a secret is required");
  }

  return {
    async verify(token: string, context: { remoteIp?: string }): Promise<boolean> {
      // Empty token is never verified — no network call.
      if (token.length === 0) return false;

      const params = new URLSearchParams();
      params.set("secret", secret);
      params.set("response", token);
      if (context.remoteIp !== undefined) {
        params.set("remoteip", context.remoteIp);
      }

      let response: Response;
      try {
        response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: params,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return false;
      }

      let json: unknown;
      try {
        json = await response.json();
      } catch {
        return false;
      }

      if (typeof json !== "object" || json === null) return false;
      if ((json as { success?: unknown }).success !== true) return false;

      // A token solved on another site (someone embedding your public site key) is refused.
      if (hostnames !== undefined && hostnames.length > 0) {
        const hostname = (json as { hostname?: unknown }).hostname;
        if (typeof hostname !== "string" || !hostnames.includes(hostname)) return false;
      }

      return true;
    },
  };
}
