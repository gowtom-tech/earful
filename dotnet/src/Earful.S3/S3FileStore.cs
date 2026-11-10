using System.Net;
using Amazon.S3;
using Amazon.S3.Model;

namespace Earful.S3;

/// <summary>Where <see cref="S3FileStore"/> keeps files.</summary>
public sealed class S3FileStoreOptions
{
    /// <summary>The bucket. Required.</summary>
    public string Bucket { get; set; } = "";

    /// <summary>Put before every key, for example <c>feedback/</c>. Empty by default.</summary>
    public string Prefix { get; set; } = "";

    /// <summary>
    /// The server-side encryption to ask for: <c>AES256</c> (SSE-S3) by default. Null sends no encryption
    /// header, for providers that refuse it.
    /// </summary>
    public string? ServerSideEncryption { get; set; } = "AES256";
}

/// <summary>
/// Screenshots and recordings in an S3-compatible bucket, as {prefix}{reportId}/{n}.{ext}: our names, never the
/// visitor's. Objects are written without any ACL, so they stay as private as the bucket.
/// </summary>
public sealed class S3FileStore : IFileStore
{
    // S3's DeleteObjects takes at most this many keys a request.
    private const int DeleteBatch = 1000;

    private readonly IAmazonS3 _s3;
    private readonly S3FileStoreOptions _options;

    /// <summary>Uses <paramref name="s3"/> for the bucket in <paramref name="options"/>.</summary>
    /// <exception cref="ArgumentException">When <see cref="S3FileStoreOptions.Bucket"/> is empty.</exception>
    public S3FileStore(IAmazonS3 s3, S3FileStoreOptions options)
    {
        ArgumentNullException.ThrowIfNull(s3);
        ArgumentNullException.ThrowIfNull(options);
        if (string.IsNullOrWhiteSpace(options.Bucket))
            throw new ArgumentException("S3FileStore needs a bucket.", nameof(options));
        _s3 = s3;
        _options = options;
    }

    /// <inheritdoc />
    public async Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(files);
        var stored = new List<StoredFile>(files.Count);
        for (var i = 0; i < files.Count; i++)
        {
            var file = files[i];
            var key = $"{_options.Prefix}{reportId}/{i + 1}.{file.Extension}";
            using var body = new MemoryStream(file.Bytes, writable: false);
            var request = new PutObjectRequest
            {
                BucketName = _options.Bucket,
                Key = key,
                InputStream = body,
                ContentType = file.ContentType,
            };
            request.Headers.ContentDisposition = "attachment";
            if (_options.ServerSideEncryption is { } sse)
                request.ServerSideEncryptionMethod = new ServerSideEncryptionMethod(sse);
            await _s3.PutObjectAsync(request, cancellationToken).ConfigureAwait(false);
            stored.Add(new StoredFile(key, file.ContentType, file.Bytes.Length));
        }
        return stored;
    }

    /// <inheritdoc />
    public async Task<byte[]?> ReadAsync(string key, CancellationToken cancellationToken = default)
    {
        try
        {
            using var response = await _s3.GetObjectAsync(_options.Bucket, key, cancellationToken).ConfigureAwait(false);
            using var bytes = new MemoryStream();
            await response.ResponseStream.CopyToAsync(bytes, cancellationToken).ConfigureAwait(false);
            return bytes.ToArray();
        }
        catch (AmazonS3Exception e) when (e.ErrorCode == "NoSuchKey" || e.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }
    }

    /// <inheritdoc />
    public async Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(keys);
        foreach (var batch in keys.Chunk(DeleteBatch))
        {
            var request = new DeleteObjectsRequest
            {
                BucketName = _options.Bucket,
                Quiet = true,
                Objects = [.. batch.Select(k => new KeyVersion { Key = k })],
            };
            await _s3.DeleteObjectsAsync(request, cancellationToken).ConfigureAwait(false);
        }
    }
}
