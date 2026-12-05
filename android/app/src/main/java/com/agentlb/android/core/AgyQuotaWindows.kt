package com.agentlb.android.core

internal data class AgyQuotaWindow(
    val label: String,
    val remaining: Double,
    val resetAt: Long?,
    val observedAt: Long?,
    val stale: Boolean,
)

private const val STALE_MS = 30 * 60_000L
private const val SIX_HOURS_MS = 6 * 60 * 60_000L
private val claudeGroupName = Regex("claude|gpt|3p|third|anthropic|openai|oss", RegexOption.IGNORE_CASE)
private val weeklyName = Regex("week|7d|7-d|168", RegexOption.IGNORE_CASE)
private val fiveHourName = Regex("5h|5-h|five|hour", RegexOption.IGNORE_CASE)
private val legacyGemini = Regex("""^gemini[-\s](?:1\.|2\.|3\.[0-7](?:[-\s]|$))""", RegexOption.IGNORE_CASE)

private enum class QuotaGroup(val label: String) {
    GEMINI("Gemini"),
    CLAUDE("Claude/GPT"),
}

private enum class QuotaPeriod(val label: String) {
    FIVE_HOUR("5h"),
    WEEKLY("7d"),
}

private data class SummaryReading(
    val group: QuotaGroup,
    val period: QuotaPeriod,
    val explicitPeriod: Boolean,
    val window: AgyQuotaWindow,
)

internal fun agyQuotaWindows(account: AgyAccount, now: Long): List<AgyQuotaWindow> {
    val telemetry = account.diagnostics?.telemetry
    val summaries = telemetry?.quotaSummary?.let { summary ->
        summary.data.mapNotNull { entry ->
            val name = listOfNotNull(entry.id, entry.groupId, entry.groupName, entry.displayName).joinToString(" ")
            val group = if (claudeGroupName.containsMatchIn(name)) QuotaGroup.CLAUDE else QuotaGroup.GEMINI
            val namedPeriod = when {
                weeklyName.containsMatchIn(name) -> QuotaPeriod.WEEKLY
                fiveHourName.containsMatchIn(name) -> QuotaPeriod.FIVE_HOUR
                else -> null
            }
            val period = namedPeriod ?: if (entry.resetAt != null && entry.resetAt > now + SIX_HOURS_MS) {
                QuotaPeriod.WEEKLY
            } else {
                QuotaPeriod.FIVE_HOUR
            }
            val explicitPeriod = namedPeriod != null || entry.source == "cli"
            val observedAt = entry.observedAt ?: summary.observedAt
            val stale = (entry.stale ?: summary.stale) || (observedAt != null && observedAt < now - STALE_MS)
            quotaReading(group.label, entry.remainingFraction, entry.resetAt, observedAt, stale)?.let {
                SummaryReading(group, period, explicitPeriod, it)
            }
        }.groupBy { it.group }
    }.orEmpty()

    val modelReadings = if (QuotaGroup.entries.any { it !in summaries }) {
        modelQuotaReadings(telemetry?.models, account.usage, now)
    } else {
        emptyList()
    }

    return QuotaGroup.entries.flatMap { group ->
        val groupSummary = summaries[group].orEmpty()
        if (groupSummary.isEmpty()) {
            listOfNotNull(representativeModel(group, modelReadings, now))
        } else {
            val slots = groupSummary.groupBy { it.period }.values.map { readings ->
                readings.minWith(compareBy({ !it.explicitPeriod }, { it.window.remaining }))
            }.sortedBy { it.period }
            val distinct = slots.map { it.window.remaining to it.window.resetAt }.distinct().size > 1
            val labeledSlots = if (distinct) slots else slots.filter {
                group == QuotaGroup.GEMINI && it.explicitPeriod
            }
            labeledSlots.map { it.window.copy(label = "${group.label} ${it.period.label}") }
                .ifEmpty { listOf(slots.last().window) }
        }
    }
}

private fun quotaReading(
    label: String,
    remaining: Double?,
    resetAt: Long?,
    observedAt: Long?,
    stale: Boolean,
): AgyQuotaWindow? {
    if (remaining == null || !remaining.isFinite()) return null
    return AgyQuotaWindow(
        label = label,
        remaining = remaining.coerceIn(0.0, 1.0),
        resetAt = resetAt?.takeIf { it > 0 },
        observedAt = observedAt?.takeIf { it > 0 },
        stale = stale,
    )
}

private fun modelQuotaReadings(
    telemetry: AgyModelTelemetry?,
    usage: AgyUsage?,
    now: Long,
): List<AgyQuotaWindow> {
    val byModel = mutableMapOf<String, AgyQuotaWindow>()
    fun addModel(id: String?, remaining: Double?, resetAt: Long?, observedAt: Long?, stale: Boolean) {
        val name = id?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val reading = quotaReading(name, remaining, resetAt, observedAt, stale || (observedAt ?: 0) < now - STALE_MS)
            ?: return
        val key = name.lowercase()
        val previous = byModel[key]
        if (previous == null || (reading.observedAt ?: 0) > (previous.observedAt ?: 0)) byModel[key] = reading
    }
    telemetry?.data?.forEach { model ->
        addModel(
            model.id.ifBlank { model.displayName.orEmpty() },
            model.remainingFraction,
            model.resetAt,
            model.observedAt ?: telemetry.observedAt,
            model.stale ?: telemetry.stale,
        )
    }
    usage?.models?.forEach { model ->
        addModel(model.label?.takeIf { it.isNotBlank() } ?: model.id, model.remaining, model.resetAt, usage.updatedAt, false)
    }
    return byModel.values.toList()
}

private fun representativeModel(group: QuotaGroup, models: List<AgyQuotaWindow>, now: Long): AgyQuotaWindow? {
    val candidates = when (group) {
        QuotaGroup.GEMINI -> {
            val gemini = models.filter { it.label.startsWith("gemini", ignoreCase = true) }
            gemini.filterNot { legacyGemini.containsMatchIn(it.label) }.ifEmpty { gemini }
        }
        QuotaGroup.CLAUDE -> models.filter {
            !it.label.startsWith("gemini", ignoreCase = true) && claudeGroupName.containsMatchIn(it.label)
        }
    }
    return candidates.minWithOrNull(
        compareBy<AgyQuotaWindow>({ it.remaining }, { it.resetAt?.takeIf { reset -> reset > now } ?: Long.MAX_VALUE })
            .thenByDescending { it.observedAt },
    )?.copy(label = group.label)
}
