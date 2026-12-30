package com.agentlb.android

import com.agentlb.android.core.AccountError
import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.FleetAlertEvaluator
import com.agentlb.android.core.PoolAccount
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.StatusResponse
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProfileAccessAndApiKeyTest {

    @Test
    fun parsesMiraiApiBackendQuotaAndAccountHelperFlags() {
        val json = AgentLbApiClient().json
        val payload = """
            {
              "accounts": [
                {
                  "id": "acc-mirai",
                  "name": "mirai-1",
                  "type": "apikey",
                  "provider": "anthropic",
                  "preset": "miraiapi",
                  "upstream": "https://api.miraiapi.com",
                  "upstreamLabel": "MiraiAPI",
                  "authMode": "bearer",
                  "defaultModel": "deepseek-v4.1-flash-1214",
                  "modelMap": {"*": "deepseek-v4.1-flash-1214"},
                  "quotaUrl": "https://miraiapi.com/usage/",
                  "restrictedAccess": true,
                  "hasBackendQuota": true,
                  "quota": {
                    "backend": {
                      "label": "Balance",
                      "text": "58,000 / 100,000 tokens · exp 2027-01-15",
                      "utilization": 0.42,
                      "balance": 58000,
                      "currency": "TOKENS"
                    }
                  }
                },
                {
                  "id": "acc-grok",
                  "name": "grok-1",
                  "type": "apikey",
                  "provider": "codex",
                  "preset": "grok",
                  "upstream": "https://api.x.ai",
                  "defaultModel": "grok-4-1-fast-non-reasoning",
                  "status": "error",
                  "unavailable": "auth",
                  "lastError": {"reason": "auth", "status": 401, "error": "Unauthorized"}
                },
                {
                  "id": "acc-ollama",
                  "name": "local-ollama",
                  "type": "apikey",
                  "provider": "codex",
                  "preset": "ollama",
                  "upstream": "http://127.0.0.1:11434",
                  "allowPrivateUpstream": true
                }
              ]
            }
        """.trimIndent()

        val status = json.decodeFromString<StatusResponse>(payload)
        assertEquals(3, status.accounts.size)

        val mirai = status.accounts[0]
        assertTrue(mirai.isApiKey)
        assertTrue(mirai.isByokOrCustom)
        assertFalse(mirai.isLocalEndpoint)
        assertFalse(mirai.isGrok)
        assertTrue(mirai.restrictedAccess)
        assertEquals("API Key", mirai.displayPlan)
        assertEquals("MiraiAPI", mirai.effectiveUpstreamLabel)
        assertEquals("deepseek-v4.1-flash-1214", mirai.defaultModel)
        assertEquals("Balance", mirai.quota?.backend?.label)
        assertEquals(0.42, mirai.quota?.backend?.utilization ?: 0.0, 0.001)
        assertEquals(58000.0, mirai.quota?.backend?.balance ?: 0.0, 0.001)

        val grok = status.accounts[1]
        assertTrue(grok.isGrok)
        assertEquals("api.x.ai", grok.effectiveUpstreamLabel)
        val alerts = FleetAlertEvaluator.evaluate(status, null)
        assertTrue(alerts.any { it.key == "pool:acc-grok:auth" && it.title.startsWith("Grok:") })

        val ollama = status.accounts[2]
        assertTrue(ollama.isLocalEndpoint)
        assertTrue(ollama.allowPrivateUpstream)
    }

    @Test
    fun callsApiKeyAddEditAccountAccessAndClientGroupsEndpoints() = runTest {
        val calls = mutableListOf<String>()
        val api = AgentLbApiClient(
            OkHttpClient.Builder().addInterceptor { chain ->
                val req = chain.request()
                assertEquals("admin-secret", req.header("x-api-key"))
                val key = "${req.method} ${req.url.encodedPath}"
                calls += key
                val bodyText = req.body?.let { body ->
                    val buf = Buffer()
                    body.writeTo(buf)
                    buf.readUtf8()
                }.orEmpty()
                val payload = when (key) {
                    "POST /api/accounts/add" -> {
                        assertTrue(bodyText.contains("\"preset\":\"miraiapi\""))
                        assertTrue(bodyText.contains("\"mapAllModels\":true"))
                        """{"ok":true,"account":"mirai-1","provider":"anthropic","preset":"miraiapi"}"""
                    }
                    "POST /api/accounts/edit" -> {
                        assertTrue(bodyText.contains("\"id\":\"acc-mirai\""))
                        assertTrue(bodyText.contains("\"defaultModel\":\"deepseek-v4.1-flash-1214\""))
                        assertTrue(bodyText.contains("\"upstreamLabel\":\"\""))
                        """{"ok":true,"account":"mirai-renamed","oldName":"mirai-1","id":"acc-mirai"}"""
                    }
                    "GET /api/accounts/access" -> {
                        assertEquals("acc-mirai", req.url.queryParameter("id"))
                        """
                        {
                          "ok": true,
                          "restricted": true,
                          "allowedClients": ["laptop-1"],
                          "allowedClientGroups": ["dev-team"],
                          "clients": ["laptop-1", "server-2"],
                          "groups": [{"name":"dev-team","clients":["laptop-1"]}]
                        }
                        """.trimIndent()
                    }
                    "POST /api/accounts/access" -> {
                        if (bodyText.contains("\"allowedClients\":null")) {
                            """{"ok":true,"restricted":false,"allowedClients":null,"allowedClientGroups":null}"""
                        } else {
                            assertTrue(bodyText.contains("\"laptop-1\""))
                            assertTrue(bodyText.contains("\"dev-team\""))
                            """{"ok":true,"restricted":true,"allowedClients":["laptop-1"],"allowedClientGroups":["dev-team"]}"""
                        }
                    }
                    "GET /api/client-groups" -> """
                        {
                          "ok": true,
                          "groups": [{"name":"dev-team","clients":["laptop-1"],"accountIds":["acc-mirai"]}],
                          "clients": ["laptop-1", "server-2"],
                          "accounts": [{"id":"acc-mirai","name":"mirai-1","provider":"anthropic","restricted":true,"allowedClientsCount":1,"allowedClientGroups":["dev-team"]}]
                        }
                    """.trimIndent()
                    "POST /api/client-groups" -> {
                        assertTrue(bodyText.contains("\"previousName\":\"dev-team\""))
                        assertTrue(bodyText.contains("\"addAccountIds\":[\"acc-2\"]"))
                        assertTrue(bodyText.contains("\"removeAccountIds\":[\"acc-mirai\"]"))
                        """{"ok":true,"group":{"name":"core-team","clients":["laptop-1","server-2"]}}"""
                    }
                    "DELETE /api/client-groups" -> {
                        assertTrue(bodyText.contains("\"name\":\"core-team\""))
                        """{"ok":true,"deleted":"core-team"}"""
                    }
                    else -> error("Unexpected request: $key")
                }
                Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body(payload.toResponseBody())
                    .build()
            }.build(),
        )
        val cfg = ServerConfig(
            profiles = listOf(ServerProfile("p1", "Prod", "https://lb.example.test", "admin-secret")),
            activeProfileId = "p1",
        )

        val added = api.addApiKeyAccount(
            config = cfg,
            name = "mirai-1",
            provider = "anthropic",
            apiKey = "sk-test",
            preset = "miraiapi",
            upstream = "https://api.miraiapi.com",
            authMode = "bearer",
            defaultModel = "deepseek-v4.1-flash-1214",
            mapAllModels = true,
        )
        assertTrue(added.ok)
        assertEquals("mirai-1", added.account)

        val edited = api.editApiKeyAccount(
            config = cfg,
            idOrName = "acc-mirai",
            newName = "mirai-renamed",
            preset = "",
            defaultModel = "deepseek-v4.1-flash-1214",
            mapAllModels = true,
        )
        assertTrue(edited.ok)
        assertEquals("mirai-renamed", edited.account)

        val access = api.fetchAccountAccess(cfg, "acc-mirai")
        assertTrue(access.ok)
        assertTrue(access.restricted)
        assertEquals(listOf("laptop-1"), access.allowedClients)
        assertEquals(listOf("dev-team"), access.allowedClientGroups)

        val restrictedSave = api.updateAccountAccess(cfg, "acc-mirai", listOf("laptop-1"), listOf("dev-team"))
        assertTrue(restrictedSave.ok)
        assertTrue(restrictedSave.restricted)

        val openSave = api.updateAccountAccess(cfg, "acc-mirai", null, null)
        assertTrue(openSave.ok)
        assertFalse(openSave.restricted)
        assertNull(openSave.allowedClients)

        val groups = api.fetchClientGroups(cfg)
        assertTrue(groups.ok)
        assertEquals(1, groups.groups.size)
        assertEquals("dev-team", groups.groups.single().name)

        val savedGroup = api.saveClientGroup(
            config = cfg,
            name = "core-team",
            previousName = "dev-team",
            clients = listOf("laptop-1", "server-2"),
            addAccountIds = listOf("acc-2"),
            removeAccountIds = listOf("acc-mirai"),
        )
        assertTrue(savedGroup.ok)
        assertEquals("core-team", savedGroup.group?.name)

        val deletedGroup = api.deleteClientGroup(cfg, "core-team")
        assertTrue(deletedGroup.ok)
        assertEquals("core-team", deletedGroup.deleted)

        assertEquals(8, calls.size)
    }

    @Test
    fun poolAccountErrorHelperHandlesNonApiKeyDisplayPlan() {
        val oauth = PoolAccount(id = "o1", name = "claude-1", type = "oauth", provider = "anthropic", hasClaudeMax = true)
        assertFalse(oauth.isApiKey)
        assertEquals("Max", oauth.displayPlan)
        assertNull(oauth.effectiveUpstreamLabel)

        val errAcc = PoolAccount(
            id = "e1",
            name = "codex-1",
            provider = "codex",
            lastError = AccountError(reason = "auth", status = 401),
        )
        assertFalse(errAcc.isGrok)

        val customLan = PoolAccount(
            id = "lan1",
            name = "home-gpu",
            type = "apikey",
            provider = "codex",
            upstream = "http://192.168.1.50:8080",
            allowPrivateUpstream = true,
        )
        assertTrue(customLan.isLocalEndpoint)
    }
}
