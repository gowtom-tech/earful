package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.HashSet;
import java.util.Set;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/** The vectors of packages/core/test/rate-limit-key.test.ts and .NET's RateLimitKeyTests. */
class RateLimitKeysTest {
    static Stream<Arguments> vectors() {
        return Stream.of(
                Arguments.of("203.0.113.7", "203.0.113.7"),
                Arguments.of(" 203.0.113.7 ", "203.0.113.7"),
                Arguments.of("::ffff:203.0.113.7", "203.0.113.7"),
                Arguments.of("::FFFF:CB00:7107", "203.0.113.7"),
                Arguments.of("2001:db8:0:1:abcd::1", "2001:db8:0:1::/64"),
                Arguments.of("2001:DB8:0000:0001:FFFF:FFFF:FFFF:FFFF", "2001:db8:0:1::/64"),
                Arguments.of("2001:db8::", "2001:db8:0:0::/64"),
                Arguments.of("::1", "0:0:0:0::/64"),
                Arguments.of("[2001:db8:0:1::5]", "2001:db8:0:1::/64"),
                Arguments.of("fe80::1%eth0", "fe80:0:0:0::/64"),
                Arguments.of(null, "unknown"),
                Arguments.of("", "unknown"),
                Arguments.of("not an ip", "unknown"),
                Arguments.of("203.0.113.7, 10.0.0.1", "unknown"),
                Arguments.of("1.2.3.256", "unknown"),
                Arguments.of("2001:db8::1::2", "unknown"),
                Arguments.of("2001:db8:0:1:2:3:4:5:6", "unknown"),
                Arguments.of("1g::1", "unknown"),
                Arguments.of(":1::2", "unknown"),
                Arguments.of("1::2:", "unknown"),
                Arguments.of(":::1", "unknown"),
                Arguments.of("١.٢.٣.٤", "unknown"));
    }

    @ParameterizedTest
    @MethodSource("vectors")
    void keys_an_address_as_typescript_and_dotnet_do(@Nullable String input, String key) {
        assertThat(RateLimitKeys.forIp(input)).isEqualTo(key);
    }

    @Test
    void puts_every_address_of_one_slash_64_in_one_bucket() {
        Set<String> keys = new HashSet<>();
        for (int i = 1; i <= 50; i++) {
            keys.add(RateLimitKeys.forIp("2001:db8:0:1::" + Integer.toHexString(i)));
        }
        assertThat(keys).containsExactly("2001:db8:0:1::/64");
    }
}
