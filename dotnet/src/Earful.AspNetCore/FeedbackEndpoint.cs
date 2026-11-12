using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Earful.AspNetCore;

/// <summary>Per-endpoint settings of <see cref="FeedbackEndpointRouteBuilderExtensions.MapEarful(IEndpointRouteBuilder, string, Action{FeedbackEndpointOptions}?)"/>.</summary>
public sealed class FeedbackEndpointOptions
{
    /// <summary>The OpenAPI operation id. Must be unique when mounting more than once. Default "SubmitFeedback".</summary>
    public string EndpointName { get; set; } = "SubmitFeedback";

    /// <summary>The service to use; default: the one registered by AddEarful.</summary>
    public FeedbackService? Service { get; set; }

    /// <summary>The flood guard; default: the one registered by AddEarful. Ignored when <see cref="DisableRateLimit"/>.</summary>
    public IFeedbackRateLimiter? RateLimiter { get; set; }

    /// <summary>Turns the built-in rate limiter off (e.g. when ASP.NET Core rate limiting already guards the route).</summary>
    public bool DisableRateLimit { get; set; }

    /// <summary>
    /// The bucket a request counts against, e.g. the user id or a client IP your own proxy sets.
    /// Default: one bucket for the whole endpoint, because without trusted proxy headers every
    /// visitor looks the same.
    /// </summary>
    public Func<HttpContext, string>? ClientKey { get; set; }

    /// <summary>Who is sending, from the host's own session. Never read from the body.</summary>
    public Func<HttpContext, ValueTask<SubmissionContext?>>? Identify { get; set; }

    /// <summary>Store the User-Agent header with the report. Off by default (privacy).</summary>
    public bool StoreUserAgent { get; set; }

    /// <summary>
    /// The visitor's IP, passed to the challenge verifier (Turnstile's <c>remoteip</c>) when set.
    /// Unset by default, so no IP leaves the server: Turnstile works without it. For example
    /// <c>context =&gt; context.Connection.RemoteIpAddress?.ToString()</c> behind trusted forwarded headers.
    /// </summary>
    public Func<HttpContext, string?>? RemoteIp { get; set; }
}

/// <summary>The 202 body: the reference the visitor can quote.</summary>
/// <param name="Id">The report's id.</param>
public sealed record FeedbackAccepted(Guid Id);

/// <summary>The JSON form of a report; multipart sends the same fields plus <c>files</c>.</summary>
public sealed record FeedbackSubmissionBody
{
    /// <summary>bug | idea | other.</summary>
    public string? Category { get; init; }

    /// <summary>Required, up to 2000 characters.</summary>
    public string? Message { get; init; }

    /// <summary>Optional reply address; stored, never sent to chat.</summary>
    public string? ContactEmail { get; init; }

    /// <summary>The path the visitor was on.</summary>
    public string? Page { get; init; }

    /// <summary>Honeypot field: non-empty means spam (not set by the client).</summary>
    public string? Website { get; init; }

    /// <summary>Human-check token (e.g. Cloudflare Turnstile), provided by the client.</summary>
    public string? ChallengeToken { get; init; }
}

/// <summary>Maps the contract v1 endpoint.</summary>
public static class FeedbackEndpointRouteBuilderExtensions
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private static readonly Dictionary<int, string> ProblemTypes = new()
    {
        [400] = "https://tools.ietf.org/html/rfc9110#section-15.5.1",
        [413] = "https://tools.ietf.org/html/rfc9110#section-15.5.14",
        [415] = "https://tools.ietf.org/html/rfc9110#section-15.5.16",
        [429] = "https://tools.ietf.org/html/rfc6585#section-4",
        [500] = "https://tools.ietf.org/html/rfc9110#section-15.6.1",
    };

    /// <summary>
    /// <c>POST {pattern}</c>: a report as multipart/form-data (with up to 3 files) or JSON, answered
    /// 202 {id}, or problem details keyed by field (docs/contract.md). Anonymous; rate limited.
    /// </summary>
    public static RouteHandlerBuilder MapEarful(this IEndpointRouteBuilder endpoints, string pattern, Action<FeedbackEndpointOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(endpoints);
        var options = new FeedbackEndpointOptions();
        configure?.Invoke(options);

        // A Delegate (not a RequestDelegate), so the IResult is written and the builder is a RouteHandlerBuilder.
        Func<HttpContext, Task<IResult>> handler = context => HandleAsync(context, options);
        return endpoints.MapPost(pattern, handler)
            .AllowAnonymous()
            // A cookieless endpoint that acts on nobody's session: there is no forgery to guard.
            .DisableAntiforgery()
            .WithName(options.EndpointName)
            .WithTags("Feedback")
            .WithSummary("Send feedback, optionally with screenshots or a short screen recording")
            .WithDescription(
                "Stores a visitor's report (category bug | idea | other, message up to 2000 characters, optional reply " +
                "email, the page path) and notifies the team. As multipart/form-data it may carry up to 3 files in " +
                "`files`: pictures (PNG, JPEG, WebP, GIF; 3 MB each) or one video (WebM, MP4; 8 MB), 9.5 MB in all, " +
                "typed by their bytes and stored privately. One refused file refuses the report (400, keyed files[i]). " +
                "The reply email is stored but never sent to chat. Contract v1 of Earful.")
            // No .Accepts(...): routing would then answer other content types with a bare 415 itself,
            // and the contract wants problem details. The body is described above instead.
            .Produces<FeedbackAccepted>(StatusCodes.Status202Accepted)
            .ProducesValidationProblem()
            .ProducesProblem(StatusCodes.Status413PayloadTooLarge)
            .ProducesProblem(StatusCodes.Status415UnsupportedMediaType)
            .ProducesProblem(StatusCodes.Status429TooManyRequests);
    }

    private static async Task<IResult> HandleAsync(HttpContext context, FeedbackEndpointOptions options)
    {
        var services = context.RequestServices;
        var service = options.Service ?? services.GetRequiredService<FeedbackService>();
        var logger = (ILogger?)services.GetService<ILoggerFactory>()?.CreateLogger("Earful.Endpoint") ?? NullLogger.Instance;
        var cancellationToken = context.RequestAborted;
        context.Response.Headers.XContentTypeOptions = "nosniff";

        var rateResult = await CheckRateLimitAsync(context, service, options, cancellationToken).ConfigureAwait(false);
        if (rateResult is { } rateProblem)
            return rateProblem;

        // The media type is decided from the headers, before a byte of a body that would be refused anyway is read.
        var mediaType = MediaTypeOf(context.Request);
        if (mediaType is null)
            return Problem(415, "Unsupported media type.", Errors("request", service.Say(MessageKeys.RequestUnsupportedMediaType)));
        // A multipart header the form reader cannot use (no boundary, an unterminated quote) is refused
        // before the body is read, not discovered as an exception after buffering up to 10 MiB.
        if (mediaType == "multipart/form-data" && !HasUsableBoundary(context.Request))
            return Malformed(service);

        // The limit is enforced here, on the bytes actually read, whatever the server's own limit is.
        var body = await ReadLimitedAsync(context.Request, service.Limits.MaxRequestBytes, cancellationToken).ConfigureAwait(false);
        if (body is null)
            return Problem(413, "Content too large.", Errors("request", service.Say(MessageKeys.RequestTooLarge)));

        var raw = mediaType == "application/json"
            ? ParseJson(body.Value)
            : await ParseMultipartAsync(context, body.Value, cancellationToken).ConfigureAwait(false);
        if (raw is null)
            return Malformed(service);

        var identity = options.Identify is null ? null : await options.Identify(context).ConfigureAwait(false);
        // Only when the host asks: an IP sent to the verifier is personal data leaving the server.
        var remoteIp = options.RemoteIp?.Invoke(context);
        var submission = (identity ?? new SubmissionContext()) with
        {
            UserAgent = options.StoreUserAgent ? context.Request.Headers.UserAgent.ToString() : null,
            RemoteIp = remoteIp,
        };

        return await SubmitAsync(service, raw, submission, logger, cancellationToken).ConfigureAwait(false);
    }

    private static async Task<IResult?> CheckRateLimitAsync(
        HttpContext context, FeedbackService service, FeedbackEndpointOptions options, CancellationToken cancellationToken)
    {
        var services = context.RequestServices;
        // Off when the endpoint says so, or when AddEarful turned the built-in limiter off for every endpoint.
        if (options.DisableRateLimit || services.GetService<EarfulOptions>()?.RateLimitEnabled == false)
            return null;
        var limiter = options.RateLimiter ?? services.GetRequiredService<IFeedbackRateLimiter>();
        // Each endpoint has its own buckets, as each TypeScript handler has its own limiter: the
        // limiter is one service shared by every MapEarful, so the route is part of the key.
        var scope = (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText ?? context.Request.Path.Value;
        var key = scope + "\n" + (options.ClientKey?.Invoke(context) ?? "all");
        var decision = await limiter.TakeAsync(key, cancellationToken).ConfigureAwait(false);
        if (!decision.Allowed)
        {
            context.Response.Headers.RetryAfter = decision.RetryAfterSeconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
            return Problem(429, "Too many requests.", Errors("request", service.Say(MessageKeys.RequestRateLimited)));
        }
        return null;
    }

    /// <summary>"application/json" or "multipart/form-data" (lower-cased, without parameters), or null for anything else.</summary>
    private static string? MediaTypeOf(HttpRequest request)
    {
        var mediaType = (request.ContentType ?? "").Split(';')[0].Trim().ToLowerInvariant();
        return mediaType is "application/json" or "multipart/form-data" ? mediaType : null;
    }

    private static IResult Malformed(FeedbackService service) =>
        Problem(400, "One or more validation errors occurred.", Errors("request", service.Say(MessageKeys.RequestMalformed)));

    private static Dictionary<string, string[]> Errors(string key, string message) => new(StringComparer.Ordinal) { [key] = [message] };

    /// <summary>An application/problem+json response in ASP.NET Core's validation-problem shape, keys in order.</summary>
    private static IResult Problem(int status, string title, IReadOnlyDictionary<string, string[]>? errors)
    {
        var body = new Dictionary<string, object>(StringComparer.Ordinal)
        {
            ["type"] = ProblemTypes[status],
            ["title"] = title,
            ["status"] = status,
        };
        if (errors is not null)
            body["errors"] = errors;
        return Results.Content(JsonSerializer.Serialize(body, Json), "application/problem+json; charset=utf-8", Encoding.UTF8, status);
    }

    /// <summary>Whether the multipart Content-Type parses and names a boundary.</summary>
    private static bool HasUsableBoundary(HttpRequest request) =>
        Microsoft.Net.Http.Headers.MediaTypeHeaderValue.TryParse(request.ContentType, out var type)
        && !Microsoft.Extensions.Primitives.StringSegment.IsNullOrEmpty(Microsoft.Net.Http.Headers.HeaderUtilities.RemoveQuotes(type.Boundary));

    private const int InitialBufferBytes = 64 * 1024;

    /// <summary>
    /// The body, or null as soon as it passes <paramref name="max"/> bytes, whatever Content-Length
    /// said. One buffer, grown as the bytes arrive, and handed out without a copy.
    /// </summary>
    private static async Task<ArraySegment<byte>?> ReadLimitedAsync(HttpRequest request, long max, CancellationToken cancellationToken)
    {
        if (request.ContentLength > max)
            return null;
        // Grown as bytes arrive, never sized from Content-Length up front: a client that declares
        // 10 MiB and then trickles bytes would otherwise hold 10 MiB of the heap for each connection.
        using var buffer = new MemoryStream(request.ContentLength is { } length ? (int)Math.Min(length, InitialBufferBytes) : 0);
        var chunk = new byte[81920];
        int read;
        while ((read = await request.Body.ReadAsync(chunk, cancellationToken).ConfigureAwait(false)) > 0)
        {
            if (buffer.Length + read > max)
                return null;
            buffer.Write(chunk, 0, read);
        }

        return buffer.TryGetBuffer(out var segment) ? segment : new ArraySegment<byte>(buffer.ToArray());
    }

    private static RawSubmission? ParseJson(ArraySegment<byte> body)
    {
        try
        {
            using var document = JsonDocument.Parse(body.AsMemory());
            if (document.RootElement.ValueKind != JsonValueKind.Object)
                return null;
            string? Text(string name) =>
                document.RootElement.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            return new RawSubmission { Category = Text("category"), Message = Text("message"), ContactEmail = Text("contactEmail"), Page = Text("page"), Website = Text("website"), ChallengeToken = Text("challengeToken") };
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            // InvalidOperationException: a string that is not valid UTF-8 inside otherwise valid JSON.
            return null;
        }
    }

    private static async Task<RawSubmission?> ParseMultipartAsync(HttpContext context, ArraySegment<byte> body, CancellationToken cancellationToken)
    {
        // The body was read once (to bound it); the form reader reads the same bytes again, in place.
        context.Request.Body = new MemoryStream(body.Array!, body.Offset, body.Count, writable: false);
        try
        {
            var form = await context.Request.ReadFormAsync(cancellationToken).ConfigureAwait(false);
            var files = new List<byte[]>();
            foreach (var file in form.Files.GetFiles("files"))
            {
                // Exactly the file's size, so the stream's own array is the file: no further copy.
                var bytes = new byte[file.Length];
                using var content = new MemoryStream(bytes, writable: true);
                await file.CopyToAsync(content, cancellationToken).ConfigureAwait(false);
                files.Add(bytes);
            }

            string? Text(string name) => form.TryGetValue(name, out var values) && values.Count > 0 ? values[0] : null;
            return new RawSubmission
            {
                Category = Text("category"),
                Message = Text("message"),
                ContactEmail = Text("contactEmail"),
                Page = Text("page"),
                Files = files,
                Website = Text("website"),
                ChallengeToken = Text("challengeToken"),
            };
        }
        // NotSupportedException and ArgumentException: a part declaring a charset .NET cannot decode (utf-7).
        catch (Exception ex) when (ex is InvalidDataException or IOException or BadHttpRequestException or InvalidOperationException
            or NotSupportedException or ArgumentException)
        {
            return null;
        }
    }

    private static async Task<IResult> SubmitAsync(
        FeedbackService service, RawSubmission raw, SubmissionContext submission, ILogger logger, CancellationToken cancellationToken)
    {
        try
        {
            var result = await service.SubmitAsync(raw, submission, cancellationToken).ConfigureAwait(false);
            return result switch
            {
                SubmitResult.Accepted accepted => Results.Content(
                    JsonSerializer.Serialize(new FeedbackAccepted(accepted.Id), Json), "application/json; charset=utf-8", Encoding.UTF8, 202),
                SubmitResult.Invalid invalid => Problem(400, "One or more validation errors occurred.", invalid.Errors),
                _ => throw new InvalidOperationException("Unknown submit result."),
            };
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            logger.LogError(ex, "Feedback report could not be stored");
            return Problem(500, "The report could not be stored. Please try again.", null);
        }
    }
}
