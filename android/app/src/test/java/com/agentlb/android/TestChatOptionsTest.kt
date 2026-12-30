package com.agentlb.android

import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.AgyAccount
import com.agentlb.android.core.AgyAccountsResponse
import com.agentlb.android.core.AgyModelCatalog
import com.agentlb.android.core.ChatModel
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.TestChatRequest
import com.agentlb.android.ui.chatModelsFor
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Test

class TestChatOptionsTest {
    @Test
    fun usesServerCatalogAndSendsSelectedIdsAndCodexEffort() = runTest {
        val requests = mutableListOf<String>()
        val api = AgentLbApiClient(OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("test-key", request.header("x-api-key"))
            requests += request.url.encodedPath
            val payload = when (request.url.encodedPath) {
                "/v1/models" -> {
                    assertEquals("GET", request.method)
                    """{"data":[{"id":"codex-id","name":"Codex Model","provider":"codex"},
                        {"id":"internal-id","provider":"codex","visibility":"hide"},
                        {"id":"claude-id","provider":"anthropic"}]}"""
                }
                "/api/test/chat" -> {
                    assertEquals("POST", request.method)
                    val buffer = Buffer()
                    checkNotNull(request.body).writeTo(buffer)
                    val json = AgentLbApiClient().json
                    assertEquals(
                        json.parseToJsonElement(
                            """{"provider":"codex","account":"Work account","model":"codex-id","message":"Test","effort":"high"}""",
                        ),
                        json.parseToJsonElement(buffer.readUtf8()),
                    )
                    """{"ok":true}"""
                }
                else -> error("Unexpected path: ${request.url.encodedPath}")
            }
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .body(payload.toResponseBody()).build()
        }.build())
        val config = ServerConfig(profiles = listOf(ServerProfile("test", "Test", "https://lb.example.test", "test-key")))

        val models = api.fetchChatModels(config)
        val model = chatModelsFor(models, "codex", null, null).single()
        assertEquals("Codex Model", model.displayName)
        api.sendTestChat(config, TestChatRequest("codex", "Work account", model.id, "Test", "high"))
        assertEquals(listOf("/v1/models", "/api/test/chat"), requests)
    }

    @Test
    fun usesSelectedAgyAccountCatalogAndFallsBackToPoolCatalog() {
        val agy = AgyAccountsResponse(
            models = listOf("pool-fallback"),
            accounts = listOf(
                AgyAccount(id = "agy-a", modelCatalog = AgyModelCatalog(models = listOf("shared", "account-only", "hidden"))),
                AgyAccount(id = "agy-b", modelCatalog = AgyModelCatalog(models = listOf("other"))),
            ),
        )
        val models = listOf(
            ChatModel("shared", "agy", "Friendly name"),
            ChatModel("hidden", "agy", visibility = "hidden"),
            ChatModel("claude", "anthropic"),
        )

        assertEquals(listOf("shared"), chatModelsFor(models, "agy", agy, null).map { it.id })
        assertEquals(listOf("Friendly name", "account-only"), chatModelsFor(models, "agy", agy, "agy-a").map { it.displayName })
        assertEquals(listOf("other"), chatModelsFor(models, "agy", agy, "agy-b").map { it.id })
        assertEquals(listOf("pool-fallback"), chatModelsFor(emptyList(), "agy", agy, null).map { it.id })
    }

    @Test
    fun prependsSelectedPoolAccountDefaultModelWhenMissingFromCatalog() {
        val models = listOf(
            ChatModel("claude-sonnet-4-6", "anthropic", "Claude Sonnet 4.6"),
        )
        val withMirai = chatModelsFor(models, "anthropic", null, null, accountDefaultModel = "deepseek-v4.1-flash-1214")
        assertEquals(listOf("deepseek-v4.1-flash-1214", "claude-sonnet-4-6"), withMirai.map { it.id })

        val noDuplicate = chatModelsFor(models, "anthropic", null, null, accountDefaultModel = "claude-sonnet-4-6")
        assertEquals(listOf("claude-sonnet-4-6"), noDuplicate.map { it.id })
    }
}
