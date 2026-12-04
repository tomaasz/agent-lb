package com.agentlb.android

import android.app.Application
import com.agentlb.android.core.SecureCredentialStore
import com.agentlb.android.work.AlertNotifier
import com.agentlb.android.work.FleetMonitorWorker

class AgentLbApp : Application() {
    override fun onCreate() {
        super.onCreate()
        runCatching { AlertNotifier.ensureChannel(this) }
        runCatching {
            val config = SecureCredentialStore(this).loadConfig()
            FleetMonitorWorker.syncSchedule(this, config.isConfigured && config.backgroundAlertsEnabled)
        }
    }
}
