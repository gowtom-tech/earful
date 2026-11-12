package dev.earful.servlet;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;

/** RFC 7578 as far as the feedback endpoint needs it, and every way a body can be malformed. */
class MultipartFormTest {
    private static final String B = "----earful0123";

    private static byte[] ascii(String s) {
        return s.getBytes(StandardCharsets.ISO_8859_1);
    }

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] p : parts) {
            out.writeBytes(p);
        }
        return out.toByteArray();
    }

    private static byte[] field(String name, String value) {
        return concat(
                ascii(
                        "--"
                                + B
                                + "\r\nContent-Disposition: form-data; name=\""
                                + name
                                + "\"\r\n\r\n"),
                value.getBytes(StandardCharsets.UTF_8),
                ascii("\r\n"));
    }

    private static byte[] file(String name, String filename, String type, byte[] data) {
        return concat(
                ascii(
                        "--"
                                + B
                                + "\r\nContent-Disposition: form-data; name=\""
                                + name
                                + "\"; filename=\""
                                + filename
                                + "\"\r\nContent-Type: "
                                + type
                                + "\r\n\r\n"),
                data,
                ascii("\r\n"));
    }

    private static byte[] end() {
        return ascii("--" + B + "--\r\n");
    }

    @ParameterizedTest
    @CsvSource(
            delimiter = '|',
            value = {
                "multipart/form-data; boundary=abc|abc",
                "multipart/form-data; boundary=\"a b;c\"|a b;c",
                "Multipart/Form-Data; charset=utf-8; BOUNDARY=xyz|xyz",
                "multipart/form-data; xboundary=no; boundary=yes|yes",
                "multipart/form-data;boundary=tight|tight",
                "multipart/form-data; boundary=----WebKitFormBoundary7MA4YWxkTrZu0gW|----WebKitFormBoundary7MA4YWxkTrZu0gW",
            })
    void reads_the_boundary(String contentType, String expected) {
        assertThat(MultipartForm.boundary(contentType)).isEqualTo(expected);
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(
            strings = {
                "multipart/form-data",
                "multipart/form-data; boundary=",
                "multipart/form-data; boundary=\"\"",
                "multipart/form-data; boundary=\"unterminated",
                "multipart/form-data; xboundary=abc",
                "multipart/form-data; boundary=12345678901234567890123456789012345678901234567890123456789012345678901",
            })
    void refuses_a_missing_or_unusable_boundary(@Nullable String contentType) {
        assertThat(MultipartForm.boundary(contentType)).isNull();
    }

    private static byte[] part(String disposition, String data) {
        return concat(
                ascii("--" + B + "\r\nContent-Disposition: " + disposition + "\r\n\r\n"),
                ascii(data),
                ascii("\r\n"));
    }

    private static MultipartForm.Part only(String disposition) {
        List<MultipartForm.Part> parts =
                MultipartForm.parse(concat(part(disposition, "x"), end()), B);
        assertThat(parts).hasSize(1);
        return parts.get(0);
    }

    @Test
    void counts_nameless_parts_against_the_limit() {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        for (int i = 0; i <= MultipartForm.MAX_PARTS; i++) {
            body.writeBytes(ascii("--" + B + "\r\nX-Nothing: here\r\n\r\nx\r\n"));
        }
        body.writeBytes(end());
        assertThatThrownBy(() -> MultipartForm.parse(body.toByteArray(), B))
                .isInstanceOf(MalformedRequestException.class);
    }

    @Test
    void reads_parameters_by_their_exact_name_in_any_order() {
        // The review's cases: name= inside filename= or xname= is not the name.
        MultipartForm.Part file = only("form-data; filename=\"s.png\"; name=\"files\"");
        assertThat(file.name()).isEqualTo("files");
        assertThat(file.filename()).isEqualTo("s.png");
        MultipartForm.Part note = only("form-data; xname=\"message\"; name=\"note\"");
        assertThat(note.name()).isEqualTo("note");
        assertThat(note.isFile()).isFalse();
        assertThat(only("form-data; NAME=\"files\"; FileName=\"a.png\"").isFile()).isTrue();
        assertThat(only("form-data; name=files; filename=a.png").filename()).isEqualTo("a.png");
    }

    @Test
    void reads_quoted_values_with_semicolons_and_escapes() {
        MultipartForm.Part p = only("form-data; name=\"a;b\"; filename=\"q\\\"x.png\"");
        assertThat(p.name()).isEqualTo("a;b");
        assertThat(p.filename()).isEqualTo("q\"x.png");
        assertThat(only("form-data; name=\"files\"; filename*=UTF-8''%C3%A9.png").isFile())
                .isTrue();
    }

    @Test
    void reads_text_fields_and_files_in_order() {
        byte[] png = {(byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n', 0, 1, 2};
        byte[] body =
                concat(
                        field("message", "Le café ☕ est fermé"),
                        file("files", "a.png", "image/png", png),
                        field("page", "/x"),
                        end());
        List<MultipartForm.Part> parts = MultipartForm.parse(body, B);
        assertThat(parts)
                .extracting(MultipartForm.Part::name)
                .containsExactly("message", "files", "page");
        assertThat(parts.get(0).text()).isEqualTo("Le café ☕ est fermé");
        assertThat(parts.get(0).isFile()).isFalse();
        assertThat(parts.get(1).isFile()).isTrue();
        assertThat(parts.get(1).filename()).isEqualTo("a.png");
        assertThat(parts.get(1).contentType()).isEqualTo("image/png");
        assertThat(parts.get(1).data()).isEqualTo(png);
        assertThat(parts.get(2).text()).isEqualTo("/x");
    }

    @Test
    void keeps_data_that_looks_like_a_boundary_but_is_not_one() {
        // "--" + boundary inside the data, but not after CRLF; and CRLF-- followed by something
        // else.
        byte[] data = ascii("abc--" + B + "def\r\n--" + B + "x but longer\r\n-- not it");
        byte[] body = concat(file("files", "f.bin", "application/octet-stream", data), end());
        assertThat(MultipartForm.parse(body, B).get(0).data()).isEqualTo(data);
    }

    @Test
    void ignores_the_preamble_and_epilogue() {
        byte[] body =
                concat(
                        ascii("This is the preamble.\r\n"),
                        field("message", "hi"),
                        end(),
                        ascii("epilogue, ignored"));
        assertThat(MultipartForm.parse(body, B))
                .singleElement()
                .extracting(MultipartForm.Part::text)
                .isEqualTo("hi");
    }

    @Test
    void reads_header_names_in_any_case_and_an_empty_filename_as_a_file() {
        byte[] body =
                concat(
                        ascii(
                                "--"
                                        + B
                                        + "\r\ncontent-disposition: FORM-DATA; NAME=\"files\"; FILENAME=\"\"\r\ncontent-type: image/png\r\n\r\n"),
                        ascii("x\r\n"),
                        end());
        MultipartForm.Part part = MultipartForm.parse(body, B).get(0);
        assertThat(part.name()).isEqualTo("files");
        assertThat(part.filename()).isEmpty();
        assertThat(part.isFile()).isTrue();
        assertThat(part.contentType()).isEqualTo("image/png");
    }

    @Test
    void reads_unquoted_parameters_and_quoted_ones_with_semicolons() {
        byte[] body =
                concat(
                        ascii(
                                "--"
                                        + B
                                        + "\r\nContent-Disposition: form-data; name=message\r\n\r\nplain\r\n"),
                        ascii(
                                "--"
                                        + B
                                        + "\r\nContent-Disposition: form-data; name=\"files\"; filename=\"a;b.png\"\r\n\r\nd\r\n"),
                        end());
        List<MultipartForm.Part> parts = MultipartForm.parse(body, B);
        assertThat(parts.get(0).name()).isEqualTo("message");
        assertThat(parts.get(1).filename()).isEqualTo("a;b.png");
    }

    @Test
    void skips_parts_without_a_form_data_name() {
        byte[] body =
                concat(
                        ascii("--" + B + "\r\nContent-Type: text/plain\r\n\r\nno disposition\r\n"),
                        ascii(
                                "--"
                                        + B
                                        + "\r\nContent-Disposition: attachment; filename=\"x\"\r\n\r\nnot form-data\r\n"),
                        field("message", "kept"),
                        end());
        assertThat(MultipartForm.parse(body, B))
                .extracting(MultipartForm.Part::name)
                .containsExactly("message");
    }

    @Test
    void reads_an_empty_body_part_and_a_body_ending_without_crlf() {
        byte[] body = concat(field("message", ""), ascii("--" + B + "--"));
        assertThat(MultipartForm.parse(body, B))
                .singleElement()
                .extracting(MultipartForm.Part::text)
                .isEqualTo("");
    }

    @Test
    void reads_a_body_with_no_parts() {
        assertThat(MultipartForm.parse(ascii("--" + B + "--\r\n"), B)).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "", // nothing at all
                "no delimiter at all",
                "--other\r\nContent-Disposition: form-data; name=\"m\"\r\n\r\nx\r\n--other--", // another boundary
                "--" + B + "\r\nContent-Disposition: form-data; name=\"m\"\r\n\r\nx", // no closing
                // delimiter
                "--"
                        + B
                        + "\r\nContent-Disposition: form-data; name=\"m\"\r\nno blank line--"
                        + B
                        + "--", // headers never end
                "--"
                        + B
                        + "\r\nContent-Disposition: form-data; name=\"m\r\n\r\nx\r\n--"
                        + B
                        + "--", // unterminated quote
            })
    void refuses_a_malformed_body(String text) {
        assertThatThrownBy(() -> MultipartForm.parse(ascii(text), B))
                .isInstanceOf(MalformedRequestException.class);
    }

    @Test
    void refuses_more_than_the_part_limit() {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (int i = 0; i <= MultipartForm.MAX_PARTS; i++) {
            out.writeBytes(field("f" + i, "x"));
        }
        out.writeBytes(end());
        assertThatThrownBy(() -> MultipartForm.parse(out.toByteArray(), B))
                .isInstanceOf(MalformedRequestException.class);
        ByteArrayOutputStream ok = new ByteArrayOutputStream();
        for (int i = 0; i < MultipartForm.MAX_PARTS; i++) {
            ok.writeBytes(field("f" + i, "x"));
        }
        ok.writeBytes(end());
        assertThat(MultipartForm.parse(ok.toByteArray(), B)).hasSize(MultipartForm.MAX_PARTS);
    }

    @Test
    void refuses_headers_over_the_limit() {
        String longHeader =
                "X-Padding: " + "a".repeat(MultipartForm.MAX_PART_HEADER_BYTES) + "\r\n";
        byte[] body =
                concat(
                        ascii(
                                "--"
                                        + B
                                        + "\r\nContent-Disposition: form-data; name=\"m\"\r\n"
                                        + longHeader
                                        + "\r\nx\r\n"),
                        end());
        assertThatThrownBy(() -> MultipartForm.parse(body, B))
                .isInstanceOf(MalformedRequestException.class);
    }

    @Test
    void parses_a_large_file_quickly_and_without_copies_proportional_to_parts() {
        byte[] big = new byte[9 * 1024 * 1024];
        java.util.Arrays.fill(big, (byte) '-');
        byte[] body = concat(file("files", "big.bin", "application/octet-stream", big), end());
        long start = System.nanoTime();
        assertThat(MultipartForm.parse(body, B).get(0).data()).hasSize(big.length);
        assertThat((System.nanoTime() - start) / 1_000_000).as("milliseconds").isLessThan(1000);
    }
}
