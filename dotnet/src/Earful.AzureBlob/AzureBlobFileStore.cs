using Azure;
using Azure.Storage.Blobs;
using Azure.Storage.Blobs.Models;
using Earful;
using Earful.AzureBlob;

namespace Earful.AzureBlob
{
    /// <summary>
    /// Screenshots and recordings in a private container (no public access, ever), named
    /// <c>{reportId}/{n}.{ext}</c>: our names, never the visitor's. The container is created on first use.
    /// </summary>
    public sealed class AzureBlobFileStore : IFileStore
    {
        /// <summary>The container name used when none is given.</summary>
        public const string DefaultContainerName = "feedback-files";

        private readonly BlobContainerClient _container;
        private int _containerReady;

        /// <summary>Creates the store over <paramref name="container"/>.</summary>
        public AzureBlobFileStore(BlobContainerClient container) =>
            _container = container ?? throw new ArgumentNullException(nameof(container));

        /// <inheritdoc />
        public async Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(files);
            if (Volatile.Read(ref _containerReady) == 0)
            {
                await _container.CreateIfNotExistsAsync(PublicAccessType.None, cancellationToken: cancellationToken).ConfigureAwait(false);
                Volatile.Write(ref _containerReady, 1);
            }

            var stored = new List<StoredFile>(files.Count);
            for (var i = 0; i < files.Count; i++)
            {
                var file = files[i];
                var key = $"{reportId:D}/{i + 1}.{file.Extension}";
                await _container.GetBlobClient(key).UploadAsync(
                    BinaryData.FromBytes(file.Bytes),
                    // Shown as a download, never rendered inline by a browser on the storage domain.
                    new BlobUploadOptions { HttpHeaders = new BlobHttpHeaders { ContentType = file.ContentType, ContentDisposition = "attachment" } },
                    cancellationToken).ConfigureAwait(false);
                stored.Add(new StoredFile(key, file.ContentType, file.Bytes.Length));
            }

            return stored;
        }

        /// <inheritdoc />
        public async Task<byte[]?> ReadAsync(string key, CancellationToken cancellationToken = default)
        {
            try
            {
                var result = await _container.GetBlobClient(key).DownloadContentAsync(cancellationToken).ConfigureAwait(false);
                return result.Value.Content.ToArray();
            }
            catch (RequestFailedException ex) when (ex.Status == 404)
            {
                return null;
            }
        }

        /// <inheritdoc />
        public async Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(keys);
            foreach (var key in keys)
                await _container.GetBlobClient(key).DeleteIfExistsAsync(cancellationToken: cancellationToken).ConfigureAwait(false);
        }
    }
}

namespace Microsoft.Extensions.DependencyInjection
{
    /// <summary>Registers the Azure Blob file store.</summary>
    public static class AzureBlobEarfulBuilderExtensions
    {
        /// <summary>Keeps files in a private Azure Blob container (created on first use).</summary>
        public static EarfulBuilder AddAzureBlobFileStore(this EarfulBuilder builder, Func<IServiceProvider, BlobContainerClient> container)
        {
            ArgumentNullException.ThrowIfNull(builder);
            ArgumentNullException.ThrowIfNull(container);
            return builder.AddFileStore(sp => new AzureBlobFileStore(container(sp)));
        }
    }
}
