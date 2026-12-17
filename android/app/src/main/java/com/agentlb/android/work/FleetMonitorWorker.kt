package com.agentlb.android.work

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.FleetAlertEvaluator
import com.agentlb.android.core.SecureCredentialStore
import com.agentlb.android.core.WidgetSnapshot
import com.agentlb.android.widget.AgentLbWidgetProvider
import kotlinx.coroutines.CancellationException
import java.util.concurrent.TimeUnit

class FleetMonitorWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val store = SecureCredentialStore(applicationContext)
        val config = store.loadConfig()
        val widgetOnly = inputData.getBoolean(KEY_WIDGET_ONLY, false)
        if (!config.isConfigured) {
            if (widgetOnly) {
                AgentLbWidgetProvider.updateAllWidgets(
                    applicationContext,
                    WidgetSnapshot(serverName = "Agent LB", errorText = "Skonfiguruj serwer w aplikacji"),
                )
            }
            return Result.success()
        }
        if (!widgetOnly && !config.backgroundAlertsEnabled) {
            return Result.success()
        }

        val api = AgentLbApiClient()
        return try {
            val status = api.fetchStatus(config)
            val agy = try {
                api.fetchAgyAccounts(config)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            val muse = try {
                api.fetchMuseAccounts(config)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            val serverAlerts = try {
                api.fetchAlerts(config)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            val capacity = try {
                api.fetchFleetCapacity(config)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            val alerts = FleetAlertEvaluator.evaluate(status, agy, serverAlerts = serverAlerts, muse = muse)
            val profileId = config.activeProfileId
            if (!widgetOnly && config.backgroundAlertsEnabled) {
                val previousKeys = store.loadAlertSnapshot(profileId)
                val newAlerts = FleetAlertEvaluator.diffNewAlerts(alerts, previousKeys)
                val role = if (newAlerts.size == 1 && (newAlerts[0].key.startsWith("pool:") || newAlerts[0].key.startsWith("agy:"))) {
                    try {
                        api.fetchSessionRole(config)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    }
                } else {
                    null
                }
                AlertNotifier.notifyNewAlerts(applicationContext, newAlerts, role)
                val nextKeys = alerts.mapTo(mutableSetOf()) { it.key }
                if (serverAlerts == null) {
                    previousKeys.filterTo(nextKeys) { it.startsWith("server:") }
                }
                store.saveAlertSnapshot(nextKeys, profileId)
            }
            val previous = if (capacity == null) store.loadWidgetSnapshot() else null
            val built = AgentLbWidgetProvider.buildSnapshot(
                config.serverName,
                status,
                agy,
                serverAlerts = serverAlerts,
                capacity = capacity,
                previous = previous,
                muse = muse,
            ).let { snapshot ->
                if (capacity == null && previous != null) snapshot.copy(updatedAtMs = previous.updatedAtMs) else snapshot
            }
            SecureCredentialStore(applicationContext).saveWidgetSnapshot(built)
            AgentLbWidgetProvider.updateAllWidgets(applicationContext, built)
            Result.success()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (widgetOnly) {
                val prev = store.loadWidgetSnapshot() ?: WidgetSnapshot(serverName = config.serverName)
                AgentLbWidgetProvider.updateAllWidgets(
                    applicationContext,
                    prev.copy(errorText = e.message?.take(80) ?: "Błąd połączenia"),
                )
                Result.failure()
            } else {
                Result.retry()
            }
        }
    }

    companion object {
        private const val WORK_NAME = "agentlb_fleet_monitor"
        private const val WIDGET_REFRESH_WORK_NAME = "agentlb_widget_refresh"
        private const val KEY_WIDGET_ONLY = "widget_only"

        fun enqueueWidgetRefresh(context: Context) {
            val request = OneTimeWorkRequestBuilder<FleetMonitorWorker>()
                .setInputData(androidx.work.workDataOf(KEY_WIDGET_ONLY to true))
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                WIDGET_REFRESH_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request,
            )
        }

        fun syncSchedule(context: Context, enabled: Boolean) {
            val wm = WorkManager.getInstance(context.applicationContext)
            if (!enabled) {
                wm.cancelUniqueWork(WORK_NAME)
                return
            }
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val request = PeriodicWorkRequestBuilder<FleetMonitorWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            wm.enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                request,
            )
        }
    }
}
