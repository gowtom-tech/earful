using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace FeedbackRelay.AspNetCore;

/// <summary>Per-endpoint settings of <see cref="FeedbackEndpointRouteBuilderExtensions.MapFeedbackRelay(IEndpointRouteBuilder, string, Action{FeedbackEndpointOptions}?)"/>.</summary>
public sealed class FeedbackEndpointOptions
{
    /// <summary>The OpenAPI operation id. Must be unique when mounting more than once. Default "SubmitFeedback".</summary>
    public string EndpointName { get; set; } = "SubmitFeedback";

    /// <summary>The service to use; default: the one registered by AddFeedbackRelay.</summary>
    public FeedbackService? Service { get; set; }

    /// <summary>The flood guard; default: the one registered by AddFeedbackRelay. Ignored when <see cref="DisableRateLimit"/>.</summary>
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
    public static RouteHandlerBuilder MapFeedbackRelay(this IEndpointRouteBuilder endpoints, string pattern, Action<FeedbackEndpointOptions>? configure = null)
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
                "The reply email is stored but never sent to chat. Contract v1 of feedback-relay.")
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
        var logger = (ILogger?)services.GetService<ILoggerFactory>()?.CreateLogger("FeedbackRelay.Endpoint") ?? NullLogger.Instance;
        var limits = service.Limits;
        var cancellationToken = context.RequestAborted;

        if (!options.DisableRateLimit)
        {
            var limiter = options.RateLimiter ?? services.GetRequiredService<IFeedbackRateLimiter>();
            var key = options.ClientKey?.Invoke(context) ?? "all";
            var decision = await limiter.TakeAsync(key, cancellationToken).ConfigureAwait(false);
            if (!decision.Allowed)
            {
                context.Response.Headers.RetryAfter = decision.RetryAfterSeconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
                return Problem(429, "Too many requests.", Errors("request", service.Say(MessageKeys.RequestRateLimited)));
            }
        }

        var mediaType = (context.Request.ContentType ?? "").Split(';')[0].Trim().ToLowerInvariant();
        if (mediaType is not ("application/json" or "multipart/form-data"))
            return Problem(415, "Unsupported media type.", Errors("request", service.Say(MessageKeys.RequestUnsupportedMediaType)));

        // The limit is enforced here, on the bytes actually read, whatever the server's own limit is.
        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } sizeFeature)
            sizeFeature.MaxRequestBodySize = null;
        var body = await ReadLimitedAsync(context.Request, limits.MaxRequestBytes, cancellationToken).ConfigureAwait(false);
        if (body is null)
            return Problem(413, "Content too large.", Errors("request", service.Say(MessageKeys.RequestTooLarge)));

        var raw = mediaType == "application/json"
            ? ParseJson(body)
            : await ParseMultipartAsync(context, body, cancellationToken).ConfigureAwait(false);
        if (raw is null)
            return Problem(400, "One or more validation errors occurred.", Errors("request", service.Say(MessageKeys.RequestMalformed)));

        var identity = options.Identify is null ? null : await options.Identify(context).ConfigureAwait(false);
        var submission = (identity ?? new SubmissionContext()) with
        {
            UserAgent = options.StoreUserAgent ? context.Request.Headers.UserAgent.ToString() : null,
        };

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

    /// <summary>The body, or null as soon as it passes <paramref name="max"/> bytes, whatever Content-Length said.</summary>
    private static async Task<byte[]?> ReadLimitedAsync(HttpRequest request, long max, CancellationToken cancellationToken)
    {
        if (request.ContentLength > max)
            return null;
        using var buffer = new MemoryStream();
        var chunk = new byte[81920];
        int read;
        while ((read = await request.Body.ReadAsync(chunk, cancellationToken).ConfigureAwait(false)) > 0)
        {
            if (buffer.Length + read > max)
                return null;
            buffer.Write(chunk, 0, read);
        }

        return buffer.ToArray();
    }

    private static RawSubmission? ParseJson(byte[] body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind != JsonValueKind.Object)
                return null;
            string? Text(string name) =>
                document.RootElement.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            return new RawSubmission { Category = Text("category"), Message = Text("message"), ContactEmail = Text("contactEmail"), Page = Text("page") };
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static async Task<RawSubmission?> ParseMultipartAsync(HttpContext context, byte[] body, CancellationToken cancellationToken)
    {
        // The body was read once (to bound it); the form reader reads the same bytes again.
        context.Request.Body = new MemoryStream(body, writable: false);
        try
        {
            var form = await context.Request.ReadFormAsync(cancellationToken).ConfigureAwait(false);
            var files = new List<byte[]>();
            foreach (var file in form.Files.GetFiles("files"))
            {
                using var content = new MemoryStream((int)Math.Min(file.Length, int.MaxValue));
                await file.CopyToAsync(content, cancellationToken).ConfigureAwait(false);
                files.Add(content.ToArray());
            }

            string? Text(string name) => form.TryGetValue(name, out var values) && values.Count > 0 ? values[0] : null;
            return new RawSubmission
            {
                Category = Text("category"),
                Message = Text("message"),
                ContactEmail = Text("contactEmail"),
                Page = Text("page"),
                Files = files,
            };
        }
        catch (Exception ex) when (ex is InvalidDataException or IOException or BadHttpRequestException)
        {
            return null;
        }
    }
}
