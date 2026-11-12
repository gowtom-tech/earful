using System.Diagnostics.Metrics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace Earful.AspNetCore;

/// <summary>Settings of <see cref="TriageEndpointRouteBuilderExtensions.MapEarfulTriage"/>.</summary>
public sealed class TriageEndpointOptions
{
    /// <summary>
    /// The bearer tokens accepted, one per caller (your agent, each person) so one can be revoked alone.
    /// At least one is required, and none may be blank.
    /// </summary>
    public IList<string> Tokens { get; } = [];
}

/// <summary>
/// The triage API (docs/triage.md): list reports, read one, download its files and record a decision,
/// behind bearer tokens. Experimental: routes and shapes may change in a minor release.
/// </summary>
public static partial class TriageEndpointRouteBuilderExtensions
{
    private const int MaxBody = 64 * 1024;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    /// <summary>
    /// Maps <c>GET reports</c>, <c>GET reports/{ref}</c>, <c>GET reports/{ref}/files/{n}</c> and
    /// <c>POST reports/{ref}/status</c> under <paramref name="prefix"/>, every one behind a bearer token.
    /// Reports come from the <see cref="ITriageStore"/> that <c>AddEarful().AddStore(...)</c> registers,
    /// files from the <see cref="IFileStore"/> when there is one.
    /// </summary>
    /// <exception cref="InvalidOperationException">When no token is configured, or one is blank: the API is never open by accident.</exception>
    public static RouteGroupBuilder MapEarfulTriage(this IEndpointRouteBuilder endpoints, string prefix, Action<TriageEndpointOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(endpoints);
        ArgumentNullException.ThrowIfNull(prefix);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new TriageEndpointOptions();
        configure(options);
        if (options.Tokens.Count == 0 || options.Tokens.Any(string.IsNullOrWhiteSpace))
            throw new InvalidOperationException("Earful triage needs at least one token, and no blank ones: set TriageEndpointOptions.Tokens.");
        var digests = options.Tokens.Select(t => SHA256.HashData(Encoding.UTF8.GetBytes(t))).ToArray();

        var group = endpoints.MapGroup(prefix);
        group.AddEndpointFilter(async (context, next) =>
        {
            var response = context.HttpContext.Response;
            response.Headers.XContentTypeOptions = "nosniff";
            response.Headers.CacheControl = "no-store";
            if (!Authenticated(context.HttpContext.Request, digests))
            {
                response.Headers.WWWAuthenticate = "Bearer";
                return Problem(StatusCodes.Status401Unauthorized, "Authentication required.");
            }
            return await next(context).ConfigureAwait(false);
        });

        group.MapGet("/reports", ListAsync).WithName("EarfulTriageListReports").WithSummary("Reports, newest first, optionally of one status.");
        group.MapGet("/reports/{ref}", GetAsync).WithName("EarfulTriageGetReport").WithSummary("One report, by id or 8-character short ref.");
        group.MapGet("/reports/{ref}/files/{n}", FileAsync).WithName("EarfulTriageGetFile").WithSummary("A report's nth file (from 1), as a download.");
        group.MapPost("/reports/{ref}/status", SetStatusAsync).WithName("EarfulTriageSetStatus").WithSummary("Record a decision: status, resolution, and who, why and links on the event.");
        // Anything else under the prefix: 404 (after the token check, so nothing is learned without one).
        group.Map("/{**rest}", () => Problem(StatusCodes.Status404NotFound, "Not found."));
        return group;
    }

    private static async Task<IResult> ListAsync(HttpRequest request, ITriageStore store, CancellationToken cancellationToken)
    {
        string? status = request.Query.TryGetValue("status", out var s) ? s.ToString() : null;
        if (status is not null && !FeedbackStatus.IsValid(status))
            return Invalid("status", $"Unknown status: {status}.");
        var limit = 50;
        if (request.Query.TryGetValue("limit", out var l)
            && (!Digits().IsMatch(l.ToString()) || !int.TryParse(l.ToString(), out limit) || limit < 1 || limit > 200))
            return Invalid("limit", "limit must be an integer between 1 and 200.");

        var reports = await store.ListAsync(status, limit, cancellationToken).ConfigureAwait(false);
        return Results.Json(reports.Select(View).ToList(), Json);
    }

    private static async Task<IResult> GetAsync(string @ref, ITriageStore store, CancellationToken cancellationToken)
    {
        var report = await store.FindAsync(@ref, cancellationToken).ConfigureAwait(false);
        return report is null ? Problem(StatusCodes.Status404NotFound, "Report not found.") : Results.Json(View(report), Json);
    }

    private static async Task<IResult> FileAsync(string @ref, string n, HttpContext context, ITriageStore store, CancellationToken cancellationToken)
    {
        // Positions are 1, 2, 3...: digits only, so "1e0" or "+1" are not files.
        if (!Digits().IsMatch(n) || !int.TryParse(n, out var index) || index < 1)
            return Problem(StatusCodes.Status404NotFound, "File not found.");
        var report = await store.FindAsync(@ref, cancellationToken).ConfigureAwait(false);
        if (report is null)
            return Problem(StatusCodes.Status404NotFound, "Report not found.");
        var files = context.RequestServices.GetService(typeof(IFileStore)) as IFileStore;
        if (index > report.Files.Count || files is null)
            return Problem(StatusCodes.Status404NotFound, "File not found.");

        var file = report.Files[index - 1];
        var bytes = await files.ReadAsync(file.Key, cancellationToken).ConfigureAwait(false);
        if (bytes is null)
            return Problem(StatusCodes.Status404NotFound, "File not found.");

        // Named after the last segment of our key ("1.png"): never the visitor's name, never the full key.
        var name = SafeName().Replace(file.Key.Split('/')[^1], "");
        var headers = context.Response.Headers;
        headers.ContentDisposition = $"attachment; filename=\"{(name.Length == 0 ? "attachment" : name)}\"";
        headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        headers.CacheControl = "private, no-store";
        return Results.Bytes(bytes, file.ContentType);
    }

    private static async Task<IResult> SetStatusAsync(string @ref, HttpRequest request, ITriageStore store, CancellationToken cancellationToken)
    {
        // The body is checked before the report is looked up, as in TypeScript.
        if (request.ContentLength > MaxBody)
            return Problem(StatusCodes.Status413PayloadTooLarge, "The request body is too large.");
        JsonElement body;
        try
        {
            using var document = await JsonDocument.ParseAsync(request.Body, cancellationToken: cancellationToken).ConfigureAwait(false);
            body = document.RootElement.Clone();
        }
        catch (JsonException)
        {
            return Invalid("body", "The body must be a JSON object.");
        }
        if (body.ValueKind != JsonValueKind.Object)
            return Invalid("body", "The body must be a JSON object.");

        var errors = new Dictionary<string, string[]>(StringComparer.Ordinal);
        var status = String(body, "status", errors, required: true, min: 1, max: 50);
        if (status is not null && !FeedbackStatus.IsValid(status))
            errors["status"] = [$"Unknown status: {status}."];
        var resolution = String(body, "resolution", errors, required: false, min: 0, max: 500);
        var actor = String(body, "actor", errors, required: false, min: 1, max: 200);
        var reason = String(body, "reason", errors, required: false, min: 0, max: 2000);
        var links = Links(body, errors);
        if (errors.Count > 0)
            return Results.Json(ProblemBody(StatusCodes.Status400BadRequest, "One or more validation errors occurred.", errors), Json, "application/problem+json", StatusCodes.Status400BadRequest);

        var report = await store.FindAsync(@ref, cancellationToken).ConfigureAwait(false);
        if (report is null)
            return Problem(StatusCodes.Status404NotFound, "Report not found.");
#pragma warning disable EARFUL001 // because: StatusChangeDetails is the experimental events API, which the triage API exists to feed
        var details = new StatusChangeDetails(actor, reason, links);
        var changed = await store.SetStatusAsync(report.Id, status!, resolution, details, cancellationToken).ConfigureAwait(false);
#pragma warning restore EARFUL001
        if (changed)
            CountDecision(status!, actor);
        return changed ? Results.NoContent() : Problem(StatusCodes.Status404NotFound, "Report not found.");
    }

    // Decisions on the "Earful" meter (docs/telemetry.md), like Earful.Core's own instruments: listeners
    // subscribe by name, so a Meter of that name here is the same signal without sharing internals.
    private static readonly Meter TriageMeter = new(EarfulTelemetry.MeterName);
    private static readonly Counter<long> Decisions = TriageMeter.CreateCounter<long>(
        "earful.decisions", unit: "{decision}", description: "Decisions recorded through the triage API, by the status they set and the kind of actor.");
    private static readonly HashSet<string> KnownStatuses = new(StringComparer.Ordinal) { "new", "in_progress", "addressed", "declined", "dismissed" };

    private static void CountDecision(string status, string? actor)
    {
        // The kind of actor, from names like agent:devbox or person:alex; fixed sets only, so a caller cannot mint series.
        var kind = actor is null ? "unknown" : ActorKind().Match(actor) is { Success: true } m ? m.Groups[1].Value : "other";
        Decisions.Add(1, new("earful.report.status", KnownStatuses.Contains(status) ? status : "other"), new("earful.actor.kind", kind));
    }

    [GeneratedRegex("^([a-z]{1,20}):", RegexOptions.CultureInvariant)]
    private static partial Regex ActorKind();

    /// <summary>An optional (or required) string property within length bounds; null when absent or JSON null.</summary>
    private static string? String(JsonElement body, string name, Dictionary<string, string[]> errors, bool required, int min, int max)
    {
        if (!body.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null)
        {
            if (required)
                errors[name] = [$"{name} is required."];
            return null;
        }
        if (value.ValueKind != JsonValueKind.String)
        {
            errors[name] = [$"{name} must be a string."];
            return null;
        }
        var text = value.GetString()!;
        if (text.Length < min || text.Length > max)
            errors[name] = [min > 0 ? $"{name} must be {min} to {max} characters." : $"{name} must be at most {max} characters."];
        return text;
    }

    private static bool TryParseLink(JsonElement link, out string? rel, out string? href)
    {
        rel = null; href = null;
        if (link.ValueKind != JsonValueKind.Object)
            return false;
        if (!link.TryGetProperty("rel", out var r) || r.ValueKind != JsonValueKind.String)
            return false;
        var relText = r.GetString()!;
        if (relText.Length < 1 || relText.Length > 50)
            return false;
        if (!link.TryGetProperty("href", out var h) || h.ValueKind != JsonValueKind.String)
            return false;
        var hrefText = h.GetString()!;
        if (hrefText.Length < 1 || hrefText.Length > 2000)
            return false;
        if (!Uri.TryCreate(hrefText, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https") || uri.Host.Length == 0)
            return false;
        rel = relText; href = hrefText;
        return true;
    }

#pragma warning disable EARFUL001 // because: EventLink is part of the experimental events API the decision is published on
    private static List<EventLink>? Links(JsonElement body, Dictionary<string, string[]> errors)
    {
        if (!body.TryGetProperty("links", out var value) || value.ValueKind == JsonValueKind.Null)
            return null;
        if (value.ValueKind != JsonValueKind.Array || value.GetArrayLength() > 10)
        {
            errors["links"] = ["links must be an array of at most 10 items."];
            return null;
        }
        var links = new List<EventLink>();
        var i = 0;
        foreach (var link in value.EnumerateArray())
        {
            if (!TryParseLink(link, out var rel, out var href))
                errors[$"links[{i}]"] = ["Each link needs a rel of 1 to 50 characters and an absolute http(s) href of up to 2000."];
            else if (rel is not null && href is not null)
                links.Add(new EventLink(rel, href));
            i++;
        }
        return links.Count > 0 ? links : null;
    }
#pragma warning restore EARFUL001

    /// <summary>
    /// Whether the request carries one of the tokens. Digests are compared in fixed time and every token is
    /// checked, so timing says nothing about how much matched or which one.
    /// </summary>
    private static bool Authenticated(HttpRequest request, byte[][] digests)
    {
        var match = BearerHeader().Match(request.Headers.Authorization.ToString());
        if (!match.Success)
            return false;
        var given = SHA256.HashData(Encoding.UTF8.GetBytes(match.Groups[1].Value));
        var found = false;
        foreach (var digest in digests)
            found |= CryptographicOperations.FixedTimeEquals(digest, given);
        return found;
    }

    /// <summary>A report as the API returns it: never the reply email, the reporter id or the file keys.</summary>
    private static TriageReportView View(FeedbackReport report) => new(
        report.Id.ToString("D"),
        report.Id.ToString("N")[..8],
        report.Category,
        report.Message,
        report.Page,
        report.Status,
        report.Resolution,
        report.CreatedAt,
        report.ResolvedAt,
        report.ContactEmail is not null,
        report.UserAgent,
        [.. report.Files.Select((f, i) => new TriageFileView(i + 1, f.ContentType, f.Size))]);

    private static IResult Invalid(string field, string message) =>
        Results.Json(ProblemBody(StatusCodes.Status400BadRequest, "One or more validation errors occurred.", new() { [field] = [message] }), Json, "application/problem+json", StatusCodes.Status400BadRequest);

    private static IResult Problem(int status, string title) =>
        Results.Json(ProblemBody(status, title, null), Json, "application/problem+json", status);

    private static Dictionary<string, object> ProblemBody(int status, string title, Dictionary<string, string[]>? errors)
    {
        var body = new Dictionary<string, object>(StringComparer.Ordinal)
        {
            ["type"] = status switch
            {
                400 => "https://tools.ietf.org/html/rfc9110#section-15.5.1",
                401 => "https://tools.ietf.org/html/rfc9110#section-15.5.2",
                404 => "https://tools.ietf.org/html/rfc9110#section-15.5.5",
                413 => "https://tools.ietf.org/html/rfc9110#section-15.5.14",
                _ => "https://tools.ietf.org/html/rfc9110#section-15.6.1",
            },
            ["title"] = title,
            ["status"] = status,
        };
        if (errors is not null)
            body["errors"] = errors;
        return body;
    }

    [GeneratedRegex(@"^Bearer\s+(\S+)\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex BearerHeader();

    [GeneratedRegex("^[0-9]{1,9}$", RegexOptions.CultureInvariant)]
    private static partial Regex Digits();

    [GeneratedRegex("[^A-Za-z0-9_.-]", RegexOptions.CultureInvariant)]
    private static partial Regex SafeName();
}

internal sealed record TriageReportView(
    string Id,
    string ShortRef,
    string Category,
    string Message,
    string? Page,
    string Status,
    string? Resolution,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ResolvedAt,
    bool ReplyPossible,
    string? UserAgent,
    IReadOnlyList<TriageFileView> Files);

internal sealed record TriageFileView(int Index, string ContentType, long Size);
