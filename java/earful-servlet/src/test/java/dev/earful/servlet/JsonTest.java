package dev.earful.servlet;

import static org.assertj.core.api.Assertions.assertThat;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class JsonTest {
    private static Object parsed(String text) {
        return Json.parse(text).orElseThrow(() -> new AssertionError("not JSON: " + text));
    }

    @Test
    void reads_every_kind_of_value() {
        assertThat(parsed(" {\"a\": [1, -2.5e3, true, false, null, \"x\", {}, []]} "))
                .isEqualTo(
                        Map.of(
                                "a",
                                List.of(
                                        new BigDecimal("1"),
                                        new BigDecimal("-2.5e3"),
                                        true,
                                        false,
                                        Json.NULL,
                                        "x",
                                        Map.of(),
                                        List.of())));
        assertThat(parsed("\"top\"")).isEqualTo("top");
        assertThat(parsed("0")).isEqualTo(BigDecimal.ZERO);
    }

    @Test
    void reads_every_escape() {
        assertThat(parsed("\"\\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u00e9 \\ud83d\\udc1b\""))
                .isEqualTo("\" \\ / \b \f \n \r \t é 🐛");
    }

    @Test
    void keeps_key_order_and_the_last_of_duplicate_keys() {
        Object value = parsed("{\"b\":1,\"a\":2,\"b\":3}");
        assertThat(value).isInstanceOf(LinkedHashMap.class);
        assertThat(new ArrayList<Object>(((Map<?, ?>) value).keySet())).containsExactly("b", "a");
        assertThat(((Map<?, ?>) value).get("b")).isEqualTo(new BigDecimal("3"));
    }

    @Test
    void refuses_what_is_not_exactly_one_json_value() {
        for (String bad :
                Arrays.asList(
                        "",
                        " ",
                        "{",
                        "{\"a\":1",
                        "{\"a\" 1}",
                        "{a:1}",
                        "{\"a\":1,}",
                        "[1,]",
                        "[1 2]",
                        "{} {}",
                        "01",
                        "-",
                        "1.",
                        ".5",
                        "+1",
                        "1e",
                        "1e99999999999",
                        "tru",
                        "nul",
                        "True",
                        "'a'",
                        "\"unterminated",
                        "\"bad \\x escape\"",
                        "\"short \\u12\"",
                        "\"raw\nnewline\"",
                        "NaN")) {
            assertThat(Json.parse(bad)).as(bad).isEmpty();
        }
    }

    @Test
    void refuses_nesting_deeper_than_the_limit_without_overflowing_the_stack() {
        assertThat(Json.parse("[".repeat(Json.MAX_DEPTH + 1) + "]".repeat(Json.MAX_DEPTH + 1)))
                .isPresent();
        assertThat(Json.parse("[".repeat(Json.MAX_DEPTH + 2) + "]".repeat(Json.MAX_DEPTH + 2)))
                .isEmpty();
        assertThat(Json.parse("[".repeat(100_000))).isEmpty();
    }

    @Test
    void writes_what_it_reads() {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("text", "quote \" backslash \\ newline \n nul \u0000 é 🐛 \u2028");
        value.put("n", 42);
        value.put("ok", true);
        value.put("none", null);
        value.put("list", List.of(1L, "two"));
        String json = Json.write(value);
        assertThat(json)
                .isEqualTo(
                        "{\"text\":\"quote \\\" backslash \\\\ newline \\n nul \\u0000 é 🐛"
                                + " \\u2028\",\"n\":42,\"ok\":true,\"none\":null,\"list\":[1,\"two\"]}");
        assertThat(((Map<?, ?>) parsed(json)).get("text")).isEqualTo(value.get("text"));
    }
}
