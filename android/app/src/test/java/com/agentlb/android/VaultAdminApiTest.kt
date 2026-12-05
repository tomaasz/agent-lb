package com.agentlb.android

import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.VaultConfig
import com.agentlb.android.core.discoverVault
import com.agentlb.android.core.fetchVaultConfig
import com.agentlb.android.core.importVaultItem
import com.agentlb.android.core.saveVaultConfig
import com.agentlb.android.core.testVaultConnection
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VaultAdminApiTest {
    @Test
    fun loadsRedactedTokenStateAndTestsConnection() = runBlocking {
        val requests = mutableListOf<Request>()
        val client = client(requests) {
            if (it.method == "GET") {
                """{"ok":true,"config":{"enabled":true,"serviceAccountTokenSource":"env","serviceAccountToken":"ignored"},"cli":{"available":true,"version":"2.32.0"}}"""
            } else {
                """{"ok":true,"vaults":[{"id":"v","name":"Technical"}]}"""
            }
        }

        val configuration = client.fetchVaultConfig(server())
        val connection = client.testVaultConnection(server(), configuration.config)

        assertEquals("env", configuration.config.serviceAccountTokenSource)
        assertFalse(configuration.config.toString().contains("ignored"))
        assertEquals("2.32.0", configuration.cli?.version)
        assertEquals("Technical", connection.vaults.single().name)
        assertEquals(listOf("GET", "POST"), requests.map { it.method })
        assertEquals("/agent-lb/api/vault/config", requests[0].url.encodedPath)
        assertEquals("/agent-lb/api/vault/test-connection", requests[1].url.encodedPath)
        assertEquals("test-admin-key", requests[0].header("x-api-key"))
    }

    @Test
    fun omitsBlankTokenAndPreservesSavedLimits() = runBlocking {
        val requests = mutableListOf<Request>()
        val client = client(requests) { """{"ok":true,"config":{}}""" }

        client.saveVaultConfig(
            server(),
            VaultConfig(mode = "connect", timeoutMs = 42_000, maxItems = 12),
            token = " ",
        )

        val body = requests.single().bodyText()
        assertEquals("/agent-lb/api/vault/config", requests.single().url.encodedPath)
        assertTrue(body.contains("\"timeoutMs\":42000"))
        assertTrue(body.contains("\"maxItems\":12"))
        assertTrue(body.contains("\"connectUrl\":null"))
        assertFalse(body.contains("Token"))
    }

    @Test
    fun onlySendsNewTokenToHttpsServerUnderTheActiveModeKey() = runBlocking {
        val requests = mutableListOf<Request>()
        val client = client(requests) { """{"ok":true,"config":{}}""" }
        val configuration = VaultConfig(mode = "connect")

        val failure = runCatching {
            client.saveVaultConfig(server("http"), configuration, token = "fixture-token")
        }.exceptionOrNull()
        assertTrue(failure is IllegalArgumentException)
        assertTrue(requests.isEmpty())

        client.saveVaultConfig(server(), configuration, token = " fixture-token ")
        val body = requests.single().bodyText()
        assertTrue(body.contains("\"connectToken\":\"fixture-token\""))
        assertFalse(body.contains("serviceAccountToken"))
    }

    @Test
    fun switchesToServerEnvironmentOnlyOnRequestAndRejectsCredentialsInConnectUrl() = runBlocking {
        val requests = mutableListOf<Request>()
        val client = client(requests) { """{"ok":true,"config":{}}""" }
        val configuration = VaultConfig(mode = "connect")

        assertTrue(
            runCatching {
                client.saveVaultConfig(
                    server(),
                    configuration.copy(connectUrl = "https://fixture:password@connect.example.test"),
                )
            }.exceptionOrNull() is IllegalArgumentException,
        )
        assertTrue(requests.isEmpty())

        client.saveVaultConfig(server(), configuration, useEnvironmentToken = true)

        val body = requests.single().bodyText()
        assertTrue(body.contains("\"clearConnectToken\":true"))
        assertFalse(body.contains("\"connectToken\""))
        assertFalse(body.contains("\"clearServiceAccountToken\""))
    }

    @Test
    fun discoveryProbesOnlyWhenRequestedAndImportSendsOnlyItemReference() = runBlocking {
        val requests = mutableListOf<Request>()
        val client = client(requests) {
            if (it.url.encodedPath.endsWith("/discover")) {
                """{"ok":true,"counts":{"recommended":1,"needs_oauth":1},"candidates":[{"itemId":"i","vaultId":"v","recommendation":"recommended","canDirectImport":true,"apiKey":"ignored"},{"itemId":"oauth","recommendation":"needs_oauth"}]}"""
            } else {
                """{"ok":true,"action":"updated","account":{"name":"Claude"}}"""
            }
        }

        val report = client.discoverVault(server())
        client.discoverVault(server(), probe = true)
        val imported = client.importVaultItem(server(), report.candidates.first())

        assertEquals(1, report.counts.recommended)
        assertEquals(1, report.counts.needsOauth)
        assertTrue(report.candidates.first().canImport)
        assertFalse(report.candidates.last().canImport)
        assertFalse(report.candidates.first().toString().contains("ignored"))
        assertEquals("updated", imported.action)
        assertEquals("Claude", imported.account.name)
        assertEquals("""{"probe":false}""", requests[0].bodyText())
        assertEquals("""{"probe":true}""", requests[1].bodyText())
        assertEquals("/agent-lb/api/vault/import", requests[2].url.encodedPath)
        assertEquals("""{"itemId":"i","vaultId":"v"}""", requests[2].bodyText())
    }

    private fun server(scheme: String = "https"): ServerConfig =
        ServerConfig(profiles = listOf(ServerProfile("test", "Test", "$scheme://example.test", "test-admin-key")))

    private fun client(
        requests: MutableList<Request>,
        response: (Request) -> String,
    ): AgentLbApiClient = AgentLbApiClient(
        OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requests += request
            Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .body(response(request).toResponseBody())
                .build()
        }.build(),
    )

    private fun Request.bodyText(): String = Buffer().also { body?.writeTo(it) }.readUtf8()
}
