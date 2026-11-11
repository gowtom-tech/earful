package dev.earful;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.stream.Stream;
import org.junit.jupiter.params.provider.Arguments;

/** The sanitizer golden cases (contract/sanitize/cases.json) of some kinds. */
final class GoldenCases {
    private GoldenCases() {}

    static Stream<Arguments> of(FileKind... kinds) {
        Set<FileKind> wanted = Set.of(kinds);
        List<Arguments> out = new ArrayList<>();
        for (JsonNode c : Contract.json("sanitize/cases.json")) {
            if (!wanted.contains(Contract.kind(c.get("kind").asText()))) {
                continue;
            }
            out.add(
                    Arguments.of(
                            c.get("name").asText(),
                            c.get("kind").asText(),
                            c.get("expect").asText(),
                            c.get("skipDimensionLimits").asBoolean(),
                            c.get("allowMetadataTracks").asBoolean()));
        }
        if (out.isEmpty()) {
            throw new IllegalStateException("no golden cases for " + wanted);
        }
        return out.stream();
    }
}
