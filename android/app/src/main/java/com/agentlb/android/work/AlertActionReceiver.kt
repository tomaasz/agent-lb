package com.agentlb.android.work

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgentLbApiException
import com.agentlb.android.core.SecureCredentialStore
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.TestChatRequest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class AlertActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.getStringExtra("action") ?: return
        val kind = intent.getStringExtra("kind") ?: return
        val accountId = intent.getStringExtra("accountId") ?: return
        val alertKey = intent.getStringExtra("alertKey") ?: return
        val title = intent.getStringExtra("title").orEmpty()
        if (action !in setOf("disable", "pin", "test") || kind !in setOf("pool", "agy") || accountId.isBlank()) {
            return
        }
        val pending = goAsync()
        val appContext = context.applicationContext
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val store = SecureCredentialStore(appContext)
                val config = store.loadConfig()
                if (!config.isConfigured) return@launch
                val api = AgentLbApiClient()
                val role = api.fetchSessionRole(config)
                if (role != "admin" && role != "operator") return@launch
                when (kind) {
                    "pool" -> performPool(api, config, action, accountId)
                    "agy" -> performAgy(api, config, action, accountId)
                }
            } catch (e: Exception) {
                val status = (e as? AgentLbApiException)?.httpStatus
                Log.w(TAG, "alert action failed status=${status ?: "none"}")
                AlertNotifier.notifyActionFailed(appContext, alertKey, title)
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        private const val TAG = "AlertAction"

        internal suspend fun performPool(
            api: AgentLbApiClient,
            config: ServerConfig,
            action: String,
            accountId: String,
        ) {
            when (action) {
                "disable" -> api.togglePoolAccount(config, accountId, disabled = true)
                "pin" -> api.setPoolAccountPriority(config, accountId, 0)
                "test" -> {
                    val account = api.fetchStatus(config).accounts.firstOrNull { it.stableId == accountId }
                        ?: throw AgentLbApiException(404, "missing")
                    val model = when (account.provider) {
                        "codex" -> "gpt-5.6-sol"
                        "anthropic" -> "claude-haiku-4-5-20251001"
                        else -> null
                    }
                    val res = api.sendTestChat(
                        config,
                        TestChatRequest(
                            provider = account.provider,
                            account = account.name,
                            model = model,
                            message = "Reply with OK",
                        ),
                    )
                    if (!res.ok) {
                        throw AgentLbApiException(
                            res.status ?: 502,
                            res.error?.takeIf { it.isNotBlank() } ?: "test failed",
                        )
                    }
                }
            }
        }

        internal suspend fun performAgy(
            api: AgentLbApiClient,
            config: ServerConfig,
            action: String,
            accountId: String,
        ) {
            when (action) {
                "disable" -> api.agySetEnabled(config, accountId, enabled = false)
                "pin" -> {
                    val alreadyPinned = api.fetchAgyAccounts(config).accounts.any { it.id == accountId && it.pinned }
                    api.agyPin(config, if (alreadyPinned) null else accountId)
                }
                "test" -> {
                    val res = api.agyTestAccount(config, accountId)
                    if (!res.ok) {
                        throw AgentLbApiException(
                            502,
                            res.error?.takeIf { it.isNotBlank() } ?: "test failed",
                        )
                    }
                }
            }
        }
    }
}
