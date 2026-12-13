package com.agentlb.android

import com.agentlb.android.core.CapacitySeverity
import com.agentlb.android.core.WidgetSnapshot
import com.agentlb.android.core.capacityLine
import com.agentlb.android.core.capacityPills
import com.agentlb.android.core.capacitySeverity
import com.agentlb.android.core.mergeCapacity
import com.agentlb.android.core.parseFleetCapacity
import com.agentlb.android.core.promptCacheLine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FleetCapacityTest {
    @Test
    fun parsesOverallAndVisibleTiersAndIgnoresStatusForColor() {
        val parsed = parseFleetCapacity(
            """
            {
              "ok": true,
              "overall": {
                "status": "critical",
                "remaining5hPct": 72,
                "remaining24hPct": 61,
                "enabledAccounts": 3
              },
              "tiers": {
                "claude": {"label": "Claude", "enabled": 2, "healthy": 2, "remaining5hPct": 80},
                "codex": {"label": "Codex", "enabled": 1, "healthy": 1, "remaining5hPct": 40},
                "agy_ultra": {"label": "AGY Ultra", "enabled": 0, "healthy": 0, "remaining5hPct": 10},
                "agy_plus": {"enabled": 1, "healthy": 1, "remaining5hPct": 15},
                "byok": {"label": "BYOK", "enabled": 1, "healthy": 0, "remaining5hPct": 5}
              }
            }
            """.trimIndent(),
        )

        assertEquals(72, parsed.remaining5hPct)
        assertEquals(61, parsed.remaining24hPct)
        assertEquals(3, parsed.enabledAccounts)
        assertEquals(listOf("claude", "codex", "agy_plus", "byok"), parsed.tiers.map { it.key })
        assertEquals(CapacitySeverity.OK, capacitySeverity(parsed.remaining5hPct))
        assertEquals("critical", parsed.ignoredStatus)
    }

    @Test
    fun severityFollowsWindowPercentNotOverallStatus() {
        assertEquals(CapacitySeverity.OK, capacitySeverity(40))
        assertEquals(CapacitySeverity.WARN, capacitySeverity(39))
        assertEquals(CapacitySeverity.WARN, capacitySeverity(15))
        assertEquals(CapacitySeverity.BAD, capacitySeverity(14))
        assertEquals(CapacitySeverity.BAD, capacitySeverity(null))
        assertEquals(CapacitySeverity.BAD, capacitySeverity(Double.NaN))
        assertEquals(CapacitySeverity.BAD, capacitySeverity(Double.POSITIVE_INFINITY))
    }

    @Test
    fun lineTextKeepsSeparateSpansAndANullPayloadKeepsPreviousPercents() {
        val line = capacityLine(72, 61)
        assertEquals("5h 72% · 24h 61%", line.text)
        assertEquals("5h 72%", line.text.substring(line.fiveHourRange.first, line.fiveHourRange.last + 1))
        assertEquals(" · ", line.text.substring(line.separatorRange.first, line.separatorRange.last + 1))
        assertEquals("24h 61%", line.text.substring(line.dayRange.first, line.dayRange.last + 1))
        assertFalse(line.hidden)

        assertTrue(capacityLine(null, null).hidden)
        assertTrue(capacityLine(72, 61, enabledAccounts = 0).hidden)

        val previous = WidgetSnapshot(
            remaining5hPct = 72,
            remaining24hPct = 61,
            enabledAccounts = 3,
            updatedAtMs = 1_700_000_000_000L,
        )
        val kept = mergeCapacity(previous, null)
        assertEquals(72, kept.remaining5hPct)
        assertEquals(61, kept.remaining24hPct)
        assertEquals(3, kept.enabledAccounts)
        assertEquals(previous.updatedAtMs, kept.updatedAtMs)
    }

    @Test
    fun cacheCopyFormatsHitDollarsAndBreaksOrTheErrorSentence() {
        assertEquals(
            "Cache 24h: 90% · \$1.20 · 3 zerwania",
            promptCacheLine(cacheHitPct = 90.0, estimatedSavingsUsd = 1.2, cacheBreaks = 3),
        )
        assertEquals(
            "Cache 24h: 90.5% · \$1.20 · 3 zerwania",
            promptCacheLine(cacheHitPct = 90.5, estimatedSavingsUsd = 1.2, cacheBreaks = 3),
        )
        assertEquals(
            "Cache 24h: brak danych — odśwież flotę",
            promptCacheLine(cacheHitPct = null, estimatedSavingsUsd = null, cacheBreaks = null),
        )
        assertEquals(
            "Cache 24h: brak danych — odśwież flotę",
            promptCacheLine(cacheHitPct = Double.NaN, estimatedSavingsUsd = 1.2, cacheBreaks = 3),
        )
    }

    @Test
    fun pillOrderIsOverallThenVisibleTiersAndLongLabelsEllipsize() {
        val longLabel = "A".repeat(25)
        val parsed = parseFleetCapacity(
            """
            {
              "overall": {"remaining5hPct": 72, "remaining24hPct": 61, "enabledAccounts": 4},
              "tiers": {
                "byok": {"label": "BYOK", "enabled": 1, "healthy": 0, "remaining5hPct": 5},
                "agy_plus": {"enabled": 1, "healthy": 1, "remaining5hPct": 15},
                "agy_ultra": {"label": "AGY Ultra", "enabled": 0, "healthy": 0, "remaining5hPct": 10},
                "codex": {"label": "Codex", "enabled": 1, "healthy": 1, "remaining5hPct": 40},
                "claude": {"label": "$longLabel", "enabled": 2, "healthy": 2, "remaining5hPct": 80}
              }
            }
            """.trimIndent(),
        )

        assertEquals(
            listOf(
                "5h: 72%",
                "24h: 61%",
                "${"A".repeat(23)}… 80% (2/2)",
                "Codex 40% (1/1)",
                "AGY Plus 15% (1/1)",
                "BYOK 5% (0/1)",
            ),
            capacityPills(parsed),
        )
        assertFalse(parsed.tiers.any { it.key == "agy_ultra" })
    }

    @Test
    fun missingPromptCacheReturnsThePolishErrorSentence() {
        assertNull(parseFleetCapacity("{}").remaining5hPct)
        assertEquals(
            "Cache 24h: brak danych — odśwież flotę",
            promptCacheLine(missing = true),
        )
    }
}
