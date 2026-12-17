package com.agentlb.android.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.text.SpannableString
import android.text.style.ForegroundColorSpan
import android.view.View
import android.widget.RemoteViews
import com.agentlb.android.MainActivity
import com.agentlb.android.R
import com.agentlb.android.core.AgyAccountsResponse
import com.agentlb.android.core.AlertsResponse
import com.agentlb.android.core.CAPACITY_SEPARATOR_COLOR
import com.agentlb.android.core.FleetAlertEvaluator
import com.agentlb.android.core.FleetCapacity
import com.agentlb.android.core.MuseAccountsResponse
import com.agentlb.android.core.SecureCredentialStore
import com.agentlb.android.core.StatusResponse
import com.agentlb.android.core.WidgetSnapshot
import com.agentlb.android.core.capacityLine
import com.agentlb.android.work.FleetMonitorWorker
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class AgentLbWidgetRefreshReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        FleetMonitorWorker.enqueueWidgetRefresh(context)
    }
}

class AgentLbWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        val store = SecureCredentialStore(context)
        val cached = store.loadWidgetSnapshot()
        appWidgetIds.forEach { id ->
            appWidgetManager.updateAppWidget(id, buildRemoteViews(context, cached))
        }
        FleetMonitorWorker.enqueueWidgetRefresh(context)
    }

    companion object {
        fun buildSnapshot(
            serverName: String,
            status: StatusResponse?,
            agy: AgyAccountsResponse?,
            nowMs: Long = System.currentTimeMillis(),
            serverAlerts: AlertsResponse? = null,
            capacity: FleetCapacity? = null,
            previous: WidgetSnapshot? = null,
            muse: MuseAccountsResponse? = null,
        ): WidgetSnapshot {
            val alerts = FleetAlertEvaluator.evaluate(status, agy, nowMs, serverAlerts, muse)
            val agyActive = agy?.accounts
                ?.firstOrNull { it.enabled && !it.isRestricted && (it.pinned || it.usedBy.isNotEmpty()) }
                ?.displayName
                ?: agy?.accounts?.firstOrNull { it.enabled && !it.isRestricted }?.displayName
            val museSummary = buildMuseSummary(muse)
            val kept = if (capacity == null) previous else null
            return WidgetSnapshot(
                serverName = serverName.ifBlank { "Agent LB" },
                claudeActive = status?.currentByProvider?.anthropic,
                codexActive = status?.currentByProvider?.codex,
                agyActive = agyActive,
                museSummary = museSummary,
                alertCount = alerts.size,
                draining = status?.draining == true,
                updatedAtMs = nowMs,
                errorText = null,
                remaining5hPct = capacity?.remaining5hPct ?: kept?.remaining5hPct,
                remaining24hPct = capacity?.remaining24hPct ?: kept?.remaining24hPct,
                enabledAccounts = capacity?.enabledAccounts ?: kept?.enabledAccounts ?: 0,
            )
        }

        private fun buildMuseSummary(muse: MuseAccountsResponse?): String? {
            if (muse?.enabled != true) return null
            val accounts = muse.accounts
            if (accounts.isEmpty()) return null
            val enabled = accounts.filter { it.enabled }
            val healthy = enabled.count { it.state == "healthy" && it.hasSession && !it.awaitingApproval }
            return "$healthy/${enabled.size} OK"
        }

        fun formatAlertBadge(count: Int): String = when {
            count <= 0 -> "OK"
            count == 1 -> "1 alert"
            count % 10 in 2..4 && count % 100 !in 12..14 -> "$count alerty"
            else -> "$count alertów"
        }

        fun saveAndUpdate(
            context: Context,
            serverName: String,
            status: StatusResponse?,
            agy: AgyAccountsResponse?,
            serverAlerts: AlertsResponse? = null,
            capacity: FleetCapacity? = null,
            previous: WidgetSnapshot? = null,
            muse: MuseAccountsResponse? = null,
        ) {
            val snapshot = buildSnapshot(
                serverName,
                status,
                agy,
                serverAlerts = serverAlerts,
                capacity = capacity,
                previous = previous,
                muse = muse,
            )
            SecureCredentialStore(context).saveWidgetSnapshot(snapshot)
            updateAllWidgets(context, snapshot)
        }

        fun updateAllWidgets(context: Context, snapshot: WidgetSnapshot?) {
            val manager = AppWidgetManager.getInstance(context) ?: return
            val component = ComponentName(context, AgentLbWidgetProvider::class.java)
            val ids = manager.getAppWidgetIds(component)
            if (ids.isEmpty()) return
            val views = buildRemoteViews(context, snapshot)
            ids.forEach { manager.updateAppWidget(it, views) }
        }

        private fun buildRemoteViews(context: Context, snapshot: WidgetSnapshot?): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_agentlb)

            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val openPending = PendingIntent.getActivity(
                context,
                10,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            views.setOnClickPendingIntent(R.id.widget_root, openPending)

            val refreshIntent = Intent(context, AgentLbWidgetRefreshReceiver::class.java)
            val refreshPending = PendingIntent.getBroadcast(
                context,
                11,
                refreshIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            views.setOnClickPendingIntent(R.id.widget_refresh, refreshPending)

            if (snapshot == null) {
                views.setTextViewText(R.id.widget_title, "Agent LB")
                views.setTextViewText(R.id.widget_alerts, "—")
                views.setTextColor(R.id.widget_alerts, Color.parseColor("#8B949E"))
                views.setTextViewText(R.id.widget_updated, "Dotknij ↻ aby pobrać stan")
                views.setViewVisibility(R.id.widget_muse, View.GONE)
                views.setViewVisibility(R.id.widget_capacity, View.GONE)
                return views
            }

            val title = if (snapshot.draining) "${snapshot.serverName} · DRAIN" else snapshot.serverName
            views.setTextViewText(R.id.widget_title, title)

            when {
                snapshot.errorText != null && snapshot.updatedAtMs == 0L -> {
                    views.setTextViewText(R.id.widget_alerts, "!")
                    views.setTextColor(R.id.widget_alerts, Color.parseColor("#D29922"))
                }
                snapshot.alertCount > 0 -> {
                    views.setTextViewText(R.id.widget_alerts, formatAlertBadge(snapshot.alertCount))
                    views.setTextColor(R.id.widget_alerts, Color.parseColor("#F85149"))
                }
                else -> {
                    views.setTextViewText(R.id.widget_alerts, "OK")
                    views.setTextColor(R.id.widget_alerts, Color.parseColor("#3FB950"))
                }
            }

            views.setTextViewText(R.id.widget_claude, "Claude: ${snapshot.claudeActive ?: "brak"}")
            views.setTextViewText(R.id.widget_codex, "Codex: ${snapshot.codexActive ?: "brak"}")
            views.setTextViewText(R.id.widget_agy, "AGY: ${snapshot.agyActive ?: "brak"}")
            if (!snapshot.museSummary.isNullOrBlank()) {
                views.setViewVisibility(R.id.widget_muse, View.VISIBLE)
                views.setTextViewText(R.id.widget_muse, "Muse: ${snapshot.museSummary}")
            } else {
                views.setViewVisibility(R.id.widget_muse, View.GONE)
            }
            bindCapacityLine(context, views, snapshot)

            val footer = snapshot.errorText ?: if (snapshot.updatedAtMs > 0L) {
                val fmt = SimpleDateFormat("HH:mm:ss", Locale.getDefault())
                "Aktualizacja: ${fmt.format(Date(snapshot.updatedAtMs))}"
            } else {
                "Dotknij, aby otworzyć"
            }
            views.setTextViewText(R.id.widget_updated, footer)
            return views
        }

        internal fun capacityLineVisible(snapshot: WidgetSnapshot): Boolean {
            return !capacityLine(snapshot.remaining5hPct, snapshot.remaining24hPct, snapshot.enabledAccounts).hidden
        }

        private fun bindCapacityLine(context: Context, views: RemoteViews, snapshot: WidgetSnapshot) {
            if (!capacityLineVisible(snapshot)) {
                views.setViewVisibility(R.id.widget_capacity, View.GONE)
                return
            }
            val line = capacityLine(snapshot.remaining5hPct, snapshot.remaining24hPct, snapshot.enabledAccounts)
            val styled = SpannableString(line.text)
            styled.setSpan(
                ForegroundColorSpan(Color.parseColor(line.fiveHourColorHex)),
                line.fiveHourRange.first,
                line.fiveHourRange.last + 1,
                0,
            )
            styled.setSpan(
                ForegroundColorSpan(Color.parseColor(CAPACITY_SEPARATOR_COLOR)),
                line.separatorRange.first,
                line.separatorRange.last + 1,
                0,
            )
            styled.setSpan(
                ForegroundColorSpan(Color.parseColor(line.dayColorHex)),
                line.dayRange.first,
                line.dayRange.last + 1,
                0,
            )
            views.setViewVisibility(R.id.widget_capacity, View.VISIBLE)
            views.setTextViewText(R.id.widget_capacity, styled)
        }
    }
}
