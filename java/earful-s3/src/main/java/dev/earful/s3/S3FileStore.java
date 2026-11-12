package dev.earful.s3;

import dev.earful.AcceptedFile;
import dev.earful.FileStore;
import dev.earful.StoredFile;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.NoSuchKeyException;
import software.amazon.awssdk.services.s3.model.ObjectIdentifier;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;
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
        List<StoredFile> stored = new ArrayList<>(files.size());
        for (int i = 0; i < files.size(); i++) {
            AcceptedFile file = files.get(i);
            String key = prefix + reportId + "/" + (i + 1) + "." + file.extension();
            PutObjectRequest.Builder put =
                    PutObjectRequest.builder()
                            .bucket(bucket)
                            .key(key)
                            .contentType(file.contentType())
                            // Served as a download of its own type, never rendered by a browser.
                            .contentDisposition("attachment");
            if (encryption != null) {
                put.serverSideEncryption(encryption);
            }
            s3.putObject(put.build(), RequestBody.fromBytes(file.bytes()));
            stored.add(new StoredFile(key, file.contentType(), file.bytes().length));
        }
        return List.copyOf(stored);
    }

    /** The file's bytes, or empty when there is no such object. */
    @Override
    public Optional<byte[]> read(String key) {
        try {
            return Optional.of(s3.getObjectAsBytes(b -> b.bucket(bucket).key(key)).asByteArray());
        } catch (NoSuchKeyException e) {
            return Optional.empty();
        }
    }

    /** Deletes the keys, in batches of 1000; keys that do not exist are ignored. */
    @Override
    public void delete(List<String> keys) {
        for (int start = 0; start < keys.size(); start += DELETE_BATCH) {
            List<ObjectIdentifier> batch =
                    keys.subList(start, Math.min(keys.size(), start + DELETE_BATCH)).stream()
                            .map(k -> ObjectIdentifier.builder().key(k).build())
                            .toList();
            s3.deleteObjects(b -> b.bucket(bucket).delete(d -> d.objects(batch).quiet(true)));
        }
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
