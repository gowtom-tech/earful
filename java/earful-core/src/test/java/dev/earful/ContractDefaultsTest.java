package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/** The defaults equal contract/limits.json and contract/messages.json. */
class ContractDefaultsTest {
    @Test
    void limits_equal_contract_limits_json() {
        JsonNode json = Contract.json("limits.json");
        FeedbackLimits limits = FeedbackLimits.DEFAULT;
        assertThat(limits.maxMessageLength()).isEqualTo(json.get("maxMessageLength").asInt());
        assertThat(limits.maxEmailLength()).isEqualTo(json.get("maxEmailLength").asInt());
        assertThat(limits.maxPageLength()).isEqualTo(json.get("maxPageLength").asInt());
        assertThat(limits.maxFiles()).isEqualTo(json.get("maxFiles").asInt());
        assertThat(limits.maxImageBytes()).isEqualTo(json.get("maxImageBytes").asLong());
        assertThat(limits.maxVideoBytes()).isEqualTo(json.get("maxVideoBytes").asLong());
        assertThat(limits.maxTotalFileBytes()).isEqualTo(json.get("maxTotalFileBytes").asLong());
        assertThat(limits.maxRequestBytes()).isEqualTo(json.get("maxRequestBytes").asLong());
        assertThat(limits.maxDimension()).isEqualTo(json.get("maxDimension").asInt());
        assertThat(limits.maxPixels()).isEqualTo(json.get("maxPixels").asLong());
        assertThat(limits.maxFrames()).isEqualTo(json.get("maxFrames").asInt());
        assertThat(limits.maxAnimationPixels()).isEqualTo(json.get("maxAnimationPixels").asLong());
        assertThat(limits.maxVideoSamples()).isEqualTo(json.get("maxVideoSamples").asLong());
        List<String> categories = new ArrayList<>();
        json.get("categories").forEach(c -> categories.add(c.asText()));
        assertThat(limits.categories()).isEqualTo(categories);
        List<String> names = new ArrayList<>();
        json.fieldNames().forEachRemaining(names::add);
        assertThat(names)
                .as("a limit this implementation does not know")
                .containsExactlyInAnyOrder(
                        "$comment",
                        "maxMessageLength",
                        "maxEmailLength",
                        "maxPageLength",
                        "maxFiles",
                        "maxImageBytes",
                        "maxVideoBytes",
                        "maxTotalFileBytes",
                        "maxRequestBytes",
                        "maxDimension",
                        "maxPixels",
                        "maxFrames",
                        "maxAnimationPixels",
                        "maxVideoSamples",
                        "categories");
    }

    @Test
    void messages_equal_contract_messages_json() {
        Map<String, String> json = new TreeMap<>();
        Contract.json("messages.json")
                .properties()
                .forEach(
                        e -> {
                            if (!e.getKey().equals("$comment")) {
                                json.put(e.getKey(), e.getValue().asText());
                            }
                        });
        assertThat(new TreeMap<>(FeedbackMessages.DEFAULTS)).isEqualTo(json);
    }

    @ParameterizedTest
    @CsvSource({"3145728, 3", "9961472, 9.5", "1500000, 1.4", "0, 0", "104857, 0.1"})
    void format_mb_rounds_to_one_decimal(long bytes, String expected) {
        assertThat(FeedbackMessages.formatMB(bytes)).isEqualTo(expected);
    }

    @ParameterizedTest
    @CsvSource({"40000000, 40", "12500000, 12.5", "200000000, 200", "1250000, 1.3"})
    void format_megapixels_rounds_to_one_decimal_halves_up(long pixels, String expected) {
        assertThat(FeedbackMessages.formatMegapixels(pixels)).isEqualTo(expected);
    }

    @Test
    void format_fills_placeholders_and_leaves_unknown_ones() {
        assertThat(
                        FeedbackMessages.format(
                                FeedbackMessages.DEFAULTS.get(MessageKeys.FILE_IMAGE_TOO_LARGE),
                                FeedbackLimits.DEFAULT))
                .isEqualTo("Pictures can be up to 3 MB.");
        assertThat(
                        FeedbackMessages.format(
                                FeedbackMessages.DEFAULTS.get(
                                        MessageKeys.FILE_DIMENSIONS_TOO_LARGE),
                                FeedbackLimits.DEFAULT))
                .isEqualTo(
                        "Pictures and videos can be up to 10000 pixels on a side and 40 megapixels.");
        assertThat(
                        FeedbackMessages.format(
                                FeedbackMessages.DEFAULTS.get(
                                        MessageKeys.FILE_DIMENSIONS_TOO_LARGE),
                                FeedbackLimits.DEFAULT.toBuilder().maxPixels(12_500_000).build()))
                .contains("12.5 megapixels");
        assertThat(FeedbackMessages.format("{nope} and {maxFiles}", FeedbackLimits.DEFAULT))
                .isEqualTo("{nope} and 3");
    }

    @Test
    void say_prefers_an_override_and_fills_it() {
        assertThat(
                        FeedbackMessages.say(
                                MessageKeys.MESSAGE_TOO_LONG,
                                FeedbackLimits.DEFAULT,
                                Map.of(
                                        MessageKeys.MESSAGE_TOO_LONG,
                                        "Max {maxMessageLength}, bitte.")))
                .isEqualTo("Max 2000, bitte.");
        assertThat(
                        FeedbackMessages.say(
                                MessageKeys.FILES_TOO_MANY, FeedbackLimits.DEFAULT, Map.of()))
                .isEqualTo("Please attach at most 3 files.");
    }
}
