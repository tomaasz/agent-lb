package com.agentlb.android.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.Locale

internal enum class CapacitySeverity(val colorHex: String) {
    OK("#3FB950"),
    WARN("#D29922"),
    BAD("#F85149"),
}

internal data class CapacityTier(
    val key: String,
    val label: String,
    val enabled: Int,
    val healthy: Int,
    val remaining5hPct: Int?,
)

internal data class PromptCacheSummary(
    val cacheHitPct: Double?,
    val estimatedSavingsUsd: Double?,
    val cacheBreaks: Int?,
)

internal data class FleetCapacity(
    val remaining5hPct: Int?,
    val remaining24hPct: Int?,
    val enabledAccounts: Int,
    val tiers: List<CapacityTier>,
    val ignoredStatus: String?,
)

internal data class CapacityLine(
    val text: String,
    val fiveHourRange: IntRange,
    val separatorRange: IntRange,
    val dayRange: IntRange,
    val hidden: Boolean,
    val fiveHourColorHex: String,
    val dayColorHex: String,
)

private val capacityJson = Json { ignoreUnknownKeys = true; isLenient = true }

private val tierOrder = listOf("claude", "codex", "agy_ultra", "agy_plus", "byok")

private val tierFallbackLabels = mapOf(
    "claude" to "Claude",
    "codex" to "Codex",
    "agy_ultra" to "AGY Ultra",
    "agy_plus" to "AGY Plus",
    "byok" to "BYOK",
)

internal const val CAPACITY_SEPARATOR_COLOR = "#E6EDF3"
internal const val CACHE_ERROR_PL = "Cache 24h: brak danych — odśwież flotę"
internal const val CACHE_ERROR_EN = "Cache 24h: no data — refresh fleet"
internal const val ACTION_ERROR_PL = "Nie udało się wykonać akcji — stuknij ponownie"
internal const val ACTION_ERROR_EN = "Action failed — tap again"

internal fun capacitySeverity(pct: Number?): CapacitySeverity {
    val value = pct?.toDouble()
    if (value == null || !value.isFinite()) return CapacitySeverity.BAD
    return when {
        value >= 40.0 -> CapacitySeverity.OK
        value >= 15.0 -> CapacitySeverity.WARN
        else -> CapacitySeverity.BAD
    }
}

internal fun parsePromptCacheSummary(body: String): PromptCacheSummary {
    val root = runCatching { capacityJson.parseToJsonElement(body).jsonObject }.getOrNull()
    val cache = root?.get("promptCache")?.let { runCatching { it.jsonObject }.getOrNull() }
        ?: return PromptCacheSummary(null, null, null)
    return PromptCacheSummary(
        cacheHitPct = cache.doubleField("cacheHitPct"),
        estimatedSavingsUsd = cache.doubleField("estimatedSavingsUsd"),
        cacheBreaks = cache.intField("cacheBreaks"),
    )
}

internal fun parseFleetCapacity(body: String): FleetCapacity {
    val root = runCatching { capacityJson.parseToJsonElement(body).jsonObject }.getOrNull()
        ?: return FleetCapacity(null, null, 0, emptyList(), null)
    val overall = root["overall"]?.let { runCatching { it.jsonObject }.getOrNull() }
    val tiersObject = root["tiers"]?.let { runCatching { it.jsonObject }.getOrNull() }
    val tiers = tierOrder.mapNotNull { key ->
        val info = tiersObject?.get(key)?.let { runCatching { it.jsonObject }.getOrNull() } ?: return@mapNotNull null
        val enabled = info.intField("enabled") ?: 0
        if (enabled <= 0) return@mapNotNull null
        val serverLabel = info.stringField("label")?.takeIf { it.isNotBlank() }
        CapacityTier(
            key = key,
            label = serverLabel ?: tierFallbackLabels.getValue(key),
            enabled = enabled,
            healthy = info.intField("healthy") ?: 0,
            remaining5hPct = info.intField("remaining5hPct"),
        )
    }
    return FleetCapacity(
        remaining5hPct = overall?.intField("remaining5hPct"),
        remaining24hPct = overall?.intField("remaining24hPct"),
        enabledAccounts = overall?.intField("enabledAccounts") ?: 0,
        tiers = tiers,
        ignoredStatus = overall?.stringField("status"),
    )
}

internal fun capacityLine(remaining5hPct: Int?, remaining24hPct: Int?, enabledAccounts: Int = 1): CapacityLine {
    val five = "5h ${remaining5hPct ?: 0}%"
    val separator = " · "
    val day = "24h ${remaining24hPct ?: 0}%"
    val text = five + separator + day
    val fiveEnd = five.lastIndex
    val separatorStart = five.length
    val separatorEnd = separatorStart + separator.lastIndex
    val dayStart = five.length + separator.length
    return CapacityLine(
        text = text,
        fiveHourRange = 0..fiveEnd,
        separatorRange = separatorStart..separatorEnd,
        dayRange = dayStart..text.lastIndex,
        hidden = enabledAccounts <= 0 || (remaining5hPct == null && remaining24hPct == null),
        fiveHourColorHex = capacitySeverity(remaining5hPct).colorHex,
        dayColorHex = capacitySeverity(remaining24hPct).colorHex,
    )
}

internal fun capacityPillText(window: String, pct: Int?): String = "$window: ${pct ?: 0}%"

internal fun capacityPills(capacity: FleetCapacity): List<String> = buildList {
    add(capacityPillText("5h", capacity.remaining5hPct))
    add(capacityPillText("24h", capacity.remaining24hPct))
    capacity.tiers.forEach { add(tierPillText(it)) }
}

internal fun tierPillText(tier: CapacityTier): String {
    val pct = tier.remaining5hPct ?: 0
    val label = if (tier.label.length > 24) tier.label.take(23) + "…" else tier.label
    return "$label $pct% (${tier.healthy}/${tier.enabled})"
}

internal fun promptCacheLine(
    cacheHitPct: Double? = null,
    estimatedSavingsUsd: Double? = null,
    cacheBreaks: Int? = null,
    missing: Boolean = false,
    english: Boolean = Locale.getDefault().language == "en",
): String {
    val error = if (english) CACHE_ERROR_EN else CACHE_ERROR_PL
    if (missing || cacheHitPct == null || !cacheHitPct.isFinite()) return error
    val hit = if (cacheHitPct % 1.0 == 0.0) {
        "${cacheHitPct.toInt()}%"
    } else {
        String.format(Locale.US, "%.1f%%", cacheHitPct)
    }
    val dollars = if (estimatedSavingsUsd != null && estimatedSavingsUsd.isFinite()) {
        String.format(Locale.US, "$%.2f", estimatedSavingsUsd)
    } else {
        "$0.00"
    }
    val breaks = cacheBreaks ?: 0
    val breaksWord = if (english) "breaks" else "zerwania"
    return "Cache 24h: $hit · $dollars · $breaks $breaksWord"
}

internal fun mergeCapacity(previous: WidgetSnapshot, next: FleetCapacity?): WidgetSnapshot {
    if (next == null) return previous
    return previous.copy(
        remaining5hPct = next.remaining5hPct,
        remaining24hPct = next.remaining24hPct,
        enabledAccounts = next.enabledAccounts,
    )
}

private fun JsonObject.intField(name: String): Int? {
    val primitive = this[name]?.let { runCatching { it.jsonPrimitive }.getOrNull() } ?: return null
    if (primitive.isString) return null
    val asDouble = primitive.doubleOrNull
    if (asDouble != null && !asDouble.isFinite()) return null
    return primitive.intOrNull ?: asDouble?.toInt()
}

private fun JsonObject.doubleField(name: String): Double? {
    val primitive = this[name]?.let { runCatching { it.jsonPrimitive }.getOrNull() } ?: return null
    val value = primitive.doubleOrNull ?: return null
    return value.takeIf { it.isFinite() }
}

private fun JsonObject.stringField(name: String): String? =
    this[name]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }
