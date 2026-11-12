package dev.earful.s3;

import dev.earful.AcceptedFile;
import dev.earful.FileStore;
import dev.earful.StoredFile;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.ServerSideEncryption;

/**
 * Screenshots and recordings in a private S3-compatible bucket, as {@code
 * {prefix}{reportId}/{n}.{ext}}: Earful's names, never the visitor's. Objects are written without
 * an ACL (as private as the bucket), as downloads ({@code Content-Disposition: attachment}) of
 * their own type, and encrypted with SSE-S3 unless told otherwise.
 */
public final class S3FileStore implements FileStore {
    /** The most keys one DeleteObjects request takes. */
    static final int DELETE_BATCH = 1000;

    private final S3Client s3;
    private final String bucket;
    private final String prefix;
    private final @Nullable ServerSideEncryption encryption;

    private S3FileStore(Builder builder) {
        this.s3 = builder.s3;
        this.bucket = builder.bucket;
        this.prefix = builder.prefix;
        this.encryption = builder.encryption;
    }

    /**
     * A builder for a store in {@code bucket}.
     *
     * @throws IllegalArgumentException for a blank bucket name
     */
    public static Builder builder(S3Client s3, String bucket) {
        if (bucket.isBlank()) {
            throw new IllegalArgumentException("S3FileStore needs a bucket.");
        }
        return new Builder(s3, bucket);
    }

    @Override
    public List<StoredFile> save(UUID reportId, List<AcceptedFile> files) {
        throw new UnsupportedOperationException(
                "not implemented yet (" + s3.serviceName() + bucket + prefix + encryption + ")");
    }

    /** The file's bytes, or empty when there is no such object. */
    @Override
    public Optional<byte[]> read(String key) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** Deletes the keys, in batches of 1000; keys that do not exist are ignored. */
    @Override
    public void delete(List<String> keys) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** Builds an {@link S3FileStore}. */
    public static final class Builder {
        private final S3Client s3;
        private final String bucket;
        private String prefix = "";
        private @Nullable ServerSideEncryption encryption = ServerSideEncryption.AES256;

        private Builder(S3Client s3, String bucket) {
            this.s3 = s3;
            this.bucket = bucket;
        }

        /** Put before every key, e.g. {@code feedback/}. */
        public Builder prefix(String prefix) {
            this.prefix = prefix;
            return this;
        }

        /**
         * Server-side encryption; AES256 (SSE-S3) by default, null for providers that refuse the
         * header.
         */
        public Builder serverSideEncryption(@Nullable ServerSideEncryption encryption) {
            this.encryption = encryption;
            return this;
        }

        /** The store. */
        public S3FileStore build() {
            return new S3FileStore(this);
        }
    }
}
