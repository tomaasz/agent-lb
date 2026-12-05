package com.agentlb.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.agentlb.android.core.AccountAttributionStats
import com.agentlb.android.core.AccountBurnRate
import com.agentlb.android.core.AccountSourceStats
import com.agentlb.android.core.AgyLease
import com.agentlb.android.ui.theme.AgentLbColors
import java.text.DateFormat
import java.text.NumberFormat
import java.util.Date

private const val VISIBLE_ATTRIBUTION_ROWS = 6

@Composable
internal fun AccountAttribution(
    byClient: Map<String, AccountAttributionStats>,
    byModel: Map<String, AccountAttributionStats> = emptyMap(),
    burnRate: Map<String, AccountBurnRate> = emptyMap(),
    activeLeases: List<AgyLease> = emptyList(),
) {
    if (byClient.isEmpty() && byModel.isEmpty() && burnRate.isEmpty() && activeLeases.isEmpty()) return

    var expanded by rememberSaveable { mutableStateOf(false) }
    Column {
        TextButton(
            onClick = { expanded = !expanded },
            modifier = Modifier.semantics { stateDescription = if (expanded) "Rozwinięte" else "Zwinięte" },
        ) {
            Text(if (expanded) "Zwiń użycie konta" else "Pokaż użycie konta")
        }
        if (expanded) {
            val number = NumberFormat.getNumberInstance()
            val clients = (byClient.keys + burnRate.keys).sortedWith(
                compareByDescending<String> { byClient[it]?.tokenCount ?: 0L }
                    .thenByDescending { byClient[it]?.requests ?: 0L }
                    .thenBy { it },
            )
            val models = byModel.entries.sortedWith(
                compareByDescending<Map.Entry<String, AccountAttributionStats>> { it.value.tokenCount }
                    .thenByDescending { it.value.requests }
                    .thenBy { it.key },
            )
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (clients.isNotEmpty()) {
                    AttributionHeading("Użycie według klienta")
                    AttributionRows(clients, "klientów") { client ->
                        key(client) {
                            val stats = byClient[client]
                            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                AttributionLabel(client)
                                if (stats != null) {
                                    AttributionDetail(usageLabel(stats.requests, stats.tokenCount, number))
                                    originLabel(stats.host, stats.lastIp, stats.processName, stats.pid, stats.userAgent)
                                        ?.let { AttributionDetail(it) }
                                }
                                burnRate[client]?.let { rate ->
                                    val recent = buildList {
                                        if (rate.tokensPerMin > 0) add("${number.format(rate.tokensPerMin)} tok./min")
                                        if (rate.requestsPerMin > 0) add("${number.format(rate.requestsPerMin)} zap./min")
                                    }
                                    if (recent.isNotEmpty()) {
                                        AttributionDetail("Tempo z ostatnich 5 min · ${recent.joinToString(" · ")}")
                                    }
                                }
                                val sources = stats?.sources.orEmpty().values.sortedWith(
                                    compareByDescending<AccountSourceStats> { it.tokens }
                                        .thenByDescending { it.requests },
                                )
                                if (sources.isNotEmpty()) {
                                    Column(modifier = Modifier.padding(start = 12.dp, top = 4.dp)) {
                                        AttributionHeading("Źródła ruchu")
                                        AttributionRows(sources, "źródeł") { source ->
                                            Column {
                                                AttributionLabel(
                                                    originLabel(source.host, source.ip, source.processName, source.pid, source.userAgent)
                                                        ?: "Nieznane źródło",
                                                )
                                                AttributionDetail(usageLabel(source.requests, source.tokens, number))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if (models.isNotEmpty()) {
                    AttributionHeading("Użycie według modelu")
                    AttributionRows(models, "modeli") { (model, stats) ->
                        Column {
                            AttributionLabel(model)
                            AttributionDetail(usageLabel(stats.requests, stats.tokenCount, number))
                        }
                    }
                }
                if (activeLeases.isNotEmpty()) {
                    AttributionHeading("Aktywne dzierżawy (${activeLeases.size})")
                    AttributionRows(activeLeases.sortedByDescending { it.at }, "dzierżaw") { lease ->
                        Column {
                            AttributionLabel(lease.client.ifBlank { "Nieznany klient" })
                            originLabel(lease.host, lease.ip, lease.processName, lease.pid, lease.userAgent)
                                ?.let { AttributionDetail(it) }
                            lease.at?.takeIf { it > 0 }?.let {
                                val time = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(it))
                                AttributionDetail("Od $time")
                            }
                        }
                    }
                    AttributionDetail("Te stacje łączą się z Google bezpośrednio. AgentLB widzi dzierżawy, a tokeny zlicza tylko dla zapytań, które przez niego przechodzą.")
                }
            }
        }
    }
}

@Composable
private fun <T> AttributionRows(rows: List<T>, label: String, content: @Composable (T) -> Unit) {
    var showAll by rememberSaveable { mutableStateOf(false) }
    val hiddenCount = rows.size - VISIBLE_ATTRIBUTION_ROWS
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (row in if (showAll) rows else rows.take(VISIBLE_ATTRIBUTION_ROWS)) {
            content(row)
        }
        if (hiddenCount > 0) {
            TextButton(onClick = { showAll = !showAll }) {
                Text(if (showAll) "Mniej $label" else "Więcej $label ($hiddenCount)")
            }
        }
    }
}

@Composable
private fun AttributionHeading(text: String) {
    Text(
        text,
        modifier = Modifier.semantics { heading() },
        style = MaterialTheme.typography.labelLarge,
        fontWeight = FontWeight.SemiBold,
    )
}

@Composable
private fun AttributionLabel(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium)
}

@Composable
private fun AttributionDetail(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = AgentLbColors.TextMuted)
}

private val AccountAttributionStats.tokenCount: Long
    get() = totalTokens.takeIf { it > 0 } ?: (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens)

private fun usageLabel(requests: Long, tokens: Long, number: NumberFormat): String =
    "${number.format(requests)} zap. · ${number.format(tokens)} tok."

private fun originLabel(host: String?, ip: String?, processName: String?, pid: Int?, userAgent: String?): String? {
    val hostName = host?.trim()?.takeIf { it.isNotEmpty() }
    val address = ip?.trim()?.takeIf { it.isNotEmpty() }
    val process = processName?.trim()?.takeIf { it.isNotEmpty() }
    val processId = pid?.takeIf { it > 0 }
    val agent = userAgent?.trim()?.takeIf { it.isNotEmpty() }
    return listOfNotNull(
        when {
            hostName != null && address != null && hostName != address -> "$hostName ($address)"
            else -> hostName ?: address
        },
        when {
            process != null && processId != null -> "$process (PID $processId)"
            process != null -> process
            processId != null -> "PID $processId"
            else -> null
        },
        agent?.takeUnless { process != null && it.startsWith(process, ignoreCase = true) },
    ).joinToString(" · ").ifEmpty { null }
}
