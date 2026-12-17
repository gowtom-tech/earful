package dev.earful.s3;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.AcceptedFile;
import dev.earful.FileKind;
import dev.earful.StoredFile;
import java.net.URI;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.core.checksums.RequestChecksumCalculation;
import software.amazon.awssdk.core.checksums.ResponseChecksumValidation;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.HeadObjectResponse;
import software.amazon.awssdk.services.s3.model.ServerSideEncryption;

/**
 * Against the S3 emulator of ../docker-compose.test.yml (port 9200), the same cases as .NET's
 * S3FileStoreTests and @earful-dev/s3's integration test. Fails, never skips, without the emulator.
 */
class S3FileStoreTest {
    private final S3Client s3 =
            S3Client.builder()
                    .endpointOverride(
                            URI.create(
                                    System.getenv()
                                            .getOrDefault("EARFUL_S3", "http://127.0.0.1:9200")))
                    .region(Region.US_EAST_1)
                    .credentialsProvider(
                            StaticCredentialsProvider.create(
                                    AwsBasicCredentials.create("test", "test")))
                    .forcePathStyle(true)
                    .requestChecksumCalculation(RequestChecksumCalculation.WHEN_REQUIRED)
                    .responseChecksumValidation(ResponseChecksumValidation.WHEN_REQUIRED)
                    .build();
    private final String bucket = "earful-test-" + UUID.randomUUID().toString().substring(0, 12);

    private static AcceptedFile file(FileKind kind, int index) {
        byte[] bytes = new byte[300];
        Arrays.fill(bytes, (byte) (index + 1));
        return new AcceptedFile(index, kind, bytes);
    }

    private S3FileStore store(String prefix) {
        return S3FileStore.builder(s3, bucket).prefix(prefix).serverSideEncryption(null).build();
    }

    @BeforeEach
    void createBucket() {
        s3.createBucket(b -> b.bucket(bucket));
    }

    @AfterEach
    void removeBucket() {
        List<String> keys = new ArrayList<>();
        s3.listObjectsV2Paginator(b -> b.bucket(bucket)).contents().forEach(o -> keys.add(o.key()));
        keys.forEach(k -> s3.deleteObject(b -> b.bucket(bucket).key(k)));
        s3.deleteBucket(b -> b.bucket(bucket));
        s3.close();
    }

    @Test
    void stores_files_under_server_names_and_reads_and_deletes_them() {
        S3FileStore store = store("");
        UUID id = UUID.randomUUID();
        List<StoredFile> stored =
                store.save(id, List.of(file(FileKind.PNG, 0), file(FileKind.WEBM, 1)));
        assertThat(stored)
                .containsExactly(
                        new StoredFile(id + "/1.png", "image/png", 300),
                        new StoredFile(id + "/2.webm", "video/webm", 300));
        assertThat(store.read(id + "/1.png"))
                .hasValueSatisfying(b -> assertThat(b).isEqualTo(file(FileKind.PNG, 0).bytes()));
        assertThat(store.read(id + "/3.png")).isEmpty();
        store.delete(List.of(id + "/1.png", UUID.randomUUID() + "/1.png"));
        assertThat(store.read(id + "/1.png")).isEmpty();
        assertThat(store.read(id + "/2.webm")).isPresent();
        store.delete(List.of());
    }

    @Test
    void applies_the_prefix_and_stores_the_content_type_as_a_download() {
        List<StoredFile> stored =
                store("feedback/")
                        .save(
                                UUID.fromString("00000000-0000-4000-8000-000000000001"),
                                List.of(file(FileKind.PNG, 0)));
        String key = "feedback/00000000-0000-4000-8000-000000000001/1.png";
        assertThat(stored).singleElement().extracting(StoredFile::key).isEqualTo(key);
        HeadObjectResponse head = s3.headObject(b -> b.bucket(bucket).key(key));
        assertThat(head.contentType()).isEqualTo("image/png");
        assertThat(head.contentDisposition()).isEqualTo("attachment");
    }

    @Test
    void deletes_more_keys_than_one_request_takes() {
        S3FileStore store = store("");
        UUID id = UUID.randomUUID();
        store.save(id, List.of(file(FileKind.PNG, 0)));
        List<String> keys =
                new ArrayList<>(
                        IntStream.rangeClosed(2, 1501)
                                .mapToObj(n -> id + "/" + n + ".png")
                                .toList());
        keys.add(id + "/1.png");
        store.delete(keys);
        assertThat(store.read(id + "/1.png")).isEmpty();
    }

    @Test
    void encrypts_with_sse_s3_by_default_and_needs_a_bucket() {
        S3FileStore.Builder builder = S3FileStore.builder(s3, "b");
        assertThat(builder).extracting("encryption").isEqualTo(ServerSideEncryption.AES256);
        assertThatThrownBy(() -> S3FileStore.builder(s3, " "))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
