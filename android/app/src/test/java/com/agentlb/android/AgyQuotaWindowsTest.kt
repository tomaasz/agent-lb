package com.agentlb.android

import com.agentlb.android.core.AgyAccount
import com.agentlb.android.core.AgyDiagnostics
import com.agentlb.android.core.AgyModelTelemetry
import com.agentlb.android.core.AgyQuotaEntry
import com.agentlb.android.core.AgyQuotaTelemetry
import com.agentlb.android.core.AgyTelemetry
import com.agentlb.android.core.AgyUsage
import com.agentlb.android.core.AgyModelUsage
import com.agentlb.android.core.agyQuotaWindows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AgyQuotaWindowsTest {
    private val now = 1_800_000_000_000L
    private val resetAt = now + 60_000

    @Test
    fun keepsBothExplicitGeminiWindowsEvenWithEqualValues() {
        val account = accountWithSummary(
            AgyQuotaEntry(id = "gemini-weekly", remainingFraction = 0.75, resetAt = resetAt),
            AgyQuotaEntry(id = "gemini-5h", remainingFraction = 0.75, resetAt = resetAt),
        )

        assertEquals(listOf("Gemini 5h", "Gemini 7d"), agyQuotaWindows(account, now).map { it.label })
    }

    @Test
    fun singleExplicitWindowKeepsItsLabelAndDoesNotInventAnotherFromModels() {
        val account = AgyAccount(
            diagnostics = AgyDiagnostics(
                telemetry = AgyTelemetry(
                    quotaSummary = AgyQuotaTelemetry(
                        data = listOf(AgyQuotaEntry(id = "gemini-weekly", remainingFraction = 0.5)),
                    ),
                    models = AgyModelTelemetry(
                        data = listOf(AgyQuotaEntry(id = "gemini-4-argon", remainingFraction = 0.2)),
                    ),
                ),
            ),
        )

        assertEquals("Gemini 7d", agyQuotaWindows(account, now).single().label)
    }

    @Test
    fun combinesEqualClaudeGptWindowsLikeTheDashboard() {
        val account = accountWithSummary(
            AgyQuotaEntry(id = "3p-weekly", remainingFraction = 0.75, resetAt = resetAt),
            AgyQuotaEntry(id = "3p-5h", remainingFraction = 0.75, resetAt = resetAt),
        )

        assertEquals("Claude/GPT", agyQuotaWindows(account, now).single().label)
    }

    @Test
    fun keepsSeparateGroupsAndUsesPerReadingFreshness() {
        val account = AgyAccount(
            diagnostics = AgyDiagnostics(
                telemetry = AgyTelemetry(
                    quotaSummary = AgyQuotaTelemetry(
                        observedAt = now - 60 * 60_000,
                        stale = true,
                        data = listOf(
                            AgyQuotaEntry(
                                id = "gemini-5h", source = "cli", stale = false,
                                observedAt = now - 10_000, remainingFraction = 0.0, resetAt = resetAt,
                            ),
                            AgyQuotaEntry(
                                id = "opaque", groupId = "3p", displayName = "Weekly Limit Remaining",
                                remainingFraction = 0.6, resetAt = resetAt,
                            ),
                            AgyQuotaEntry(id = "3p-5h", remainingFraction = 0.8, resetAt = resetAt),
                        ),
                    ),
                ),
            ),
        )

        val windows = agyQuotaWindows(account, now)
        assertEquals(listOf("Gemini 5h", "Claude/GPT 5h", "Claude/GPT 7d"), windows.map { it.label })
        assertEquals(0.0, windows.first().remaining, 0.0)
        assertEquals(resetAt, windows.first().resetAt)
        assertEquals(now - 10_000, windows.first().observedAt)
        assertFalse(windows.first().stale)
        assertTrue(windows.last().stale)
    }

    @Test
    fun newerUsageReplacesSameModelAndModernGeminiBeatsLegacyFallback() {
        val account = AgyAccount(
            diagnostics = AgyDiagnostics(
                telemetry = AgyTelemetry(
                    models = AgyModelTelemetry(
                        observedAt = now - 20_000,
                        data = listOf(
                            AgyQuotaEntry(id = "gemini-2.5-flash", remainingFraction = 0.0),
                            AgyQuotaEntry(id = "gemini-4-argon", remainingFraction = 0.1),
                            AgyQuotaEntry(id = "claude-sonnet", remainingFraction = 0.3),
                        ),
                    ),
                ),
            ),
            usage = AgyUsage(
                updatedAt = now - 5_000,
                models = listOf(AgyModelUsage(label = "gemini-4-argon", remaining = 0.8, resetAt = resetAt)),
            ),
        )

        val windows = agyQuotaWindows(account, now)
        assertEquals(listOf("Gemini", "Claude/GPT"), windows.map { it.label })
        assertEquals(0.8, windows.first().remaining, 0.0)
        assertEquals(resetAt, windows.first().resetAt)
    }

    @Test
    fun fallsBackToOldGeminiTelemetryAndIgnoresInvalidReadings() {
        val account = AgyAccount(
            diagnostics = AgyDiagnostics(
                telemetry = AgyTelemetry(
                    quotaSummary = AgyQuotaTelemetry(
                        data = listOf(AgyQuotaEntry(id = "gemini-5h", remainingFraction = Double.NaN)),
                    ),
                    models = AgyModelTelemetry(
                        data = listOf(
                            AgyQuotaEntry(id = "gemini-2.5-flash", remainingFraction = 0.4),
                            AgyQuotaEntry(id = "gemini-3.8-flash", remainingFraction = null),
                        ),
                    ),
                ),
            ),
        )

        val fallback = agyQuotaWindows(account, now).single()
        assertEquals("Gemini", fallback.label)
        assertEquals(0.4, fallback.remaining, 0.0)
        assertTrue(fallback.stale)
        assertTrue(agyQuotaWindows(AgyAccount(), now).isEmpty())
    }

    private fun accountWithSummary(vararg entries: AgyQuotaEntry) = AgyAccount(
        diagnostics = AgyDiagnostics(
            telemetry = AgyTelemetry(
                quotaSummary = AgyQuotaTelemetry(observedAt = now, data = entries.toList()),
            ),
        ),
    )
}
