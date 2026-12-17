# Spam protection

A feedback form is a public endpoint that sends you a message. Earful layers its defences so that
the cheap ones stop most abuse and the rest costs a bot real effort, without making people solve
puzzles.

| Layer | On by default | Stops | Cost to a real visitor |
|---|---|---|---|
| Rate limit, per visitor | yes (10 at once, then 1 every 6 s) | floods from one address | none |
| Validation | yes | junk: empty, oversized, unknown fields and categories | none |
| Attachments typed by their bytes, re-encoded, optionally virus-scanned | yes | malicious files | none |
| Honeypot field | yes (the widget renders it) | form-filling bots | none |
| Human check (Cloudflare Turnstile, or your own) | opt in | bots that get past the rest | usually none (invisible), sometimes a click |
| Bounded notification queue | yes | a flood swamping your chat | none |

Every report is counted by outcome (`accepted`, `refused`, `spam`) on `earful.reports`
([telemetry.md](telemetry.md)), so you can see what each layer stops.

## The honeypot

The widget renders a field named `website` off-screen (not `display:none`, which some bots skip),
inside an `aria-hidden` container, with `tabindex="-1"` and `autocomplete="off"`, so people, screen
readers and password managers never fill it. A submission that fills it gets the usual `202` and a
made-up id, so the bot learns nothing, but nothing is stored, notified or published. It is decided
before anything else.

If you send reports from your own form, add the same field the same way, or leave it out: an
absent `website` is fine.

## A human check

Configure a verifier and every otherwise valid report must carry a token it accepts, in
`challengeToken`; a missing or refused one is a `400` with `errors.challenge` ("Please confirm
you're a person and try again."). The check runs after validation, so an invalid report never costs
a call to the verifier, and a verifier that fails (a timeout, the provider down) counts as a
refusal. Without a verifier, a token is ignored.

### Cloudflare Turnstile

Create a widget in the Cloudflare dashboard (Turnstile, free), choosing **Invisible** or **Managed**
mode and listing your hostnames. You get a site key (public, for the page) and a secret key (for the
server).

Server:

```ts
import { createFeedbackHandler, turnstileVerifier } from "@earful-dev/core";

const handler = createFeedbackHandler({
  store,
  challenge: turnstileVerifier({ secret: process.env.TURNSTILE_SECRET!, hostnames: ["shop.example"] }),
  remoteIp: (request) => request.headers.get("cf-connecting-ip") ?? undefined, // or your proxy's header
});
```

```csharp
builder.Services.AddEarful()
    .AddTurnstile(o =>
    {
        o.Secret = builder.Configuration["Turnstile:Secret"]!;
        o.Hostnames = ["shop.example"];
    });
```

`hostnames` refuses a token solved on a page that is not yours (anyone can embed your public site
key); leave it empty to accept any.

Page: load Cloudflare's script and give the widget a function that returns a fresh token. Tokens are
single use, so it is called before every send:

```html
<div id="turnstile"></div>
<earful-feedback endpoint="/api/feedback"></earful-feedback>
<script>
  // Called by Cloudflare's script once it has loaded (the onload parameter below).
  window.onTurnstileLoad = () => {
    let pending = null;
    const widgetId = turnstile.render("#turnstile", {
      sitekey: "<site key>",
      execution: "execute", // solve only when asked, not on page load
      callback: (token) => pending?.resolve(token),
      "error-callback": () => pending?.reject(new Error("Turnstile failed")),
    });
    document.querySelector("earful-feedback").challenge = () =>
      new Promise((resolve, reject) => {
        pending = { resolve, reject };
        turnstile.reset(widgetId); // a token is good for one send
        turnstile.execute(widgetId);
      });
  };
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad" async defer></script>
```

In React, pass the same function as `<Earful challenge={...} />`. Your Content Security Policy needs
`script-src` and `frame-src` for `https://challenges.cloudflare.com`.

### Your own check

Anything that can verify a token works: implement `ChallengeVerifier` (`verify(token, { remoteIp })`
returning `true` for a person) in TypeScript, or `IFeedbackChallengeVerifier` with
`UseChallengeVerifier` in .NET. hCaptcha and reCAPTCHA fit the same way.

## What it does not do

- It does not read the message to judge it. If your agent works your reports ([agents.md](agents.md)),
  let it dismiss obvious spam with a reason; a person can always reopen.
- The built-in rate limit is per process. Behind several replicas, or in front of a CDN, give it a
  shared limiter or rate-limit at the edge (a CDN rule on `POST` to your feedback path).
