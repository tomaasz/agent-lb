package com.agentlb.android

import com.agentlb.android.core.AgentLbApiClient
import com.agentlb.android.core.ServerConfig
import com.agentlb.android.core.ServerProfile
import com.agentlb.android.core.UserRole
import com.agentlb.android.core.createUser
import com.agentlb.android.core.deleteUser
import com.agentlb.android.core.fetchStationNames
import com.agentlb.android.core.fetchUserAudit
import com.agentlb.android.core.fetchUsers
import com.agentlb.android.core.resetUserPassword
import com.agentlb.android.core.revokeUserSessions
import com.agentlb.android.core.updateUser
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UsersAdminApiTest {
    private val config = ServerConfig(
        profiles = listOf(ServerProfile("test", "Test", "https://lb.example.test", "test-api-key")),
    )

    @Test
    fun readsUserUsageAndLoginAudit() = runTest {
        val api = api { request ->
            assertEquals("GET", request.method)
            assertNull(request.body)
            when (request.url.encodedPath) {
                "/agent-lb/api/users" -> """
                    {"ok":true,"users":[{"username":"Ania","role":"operator","disabled":true,
                      "clientName":"Laptop","loginCount":3,"lastLoginAt":1800000000000,
                      "tokenUsage":{"totalTokens":3000000001,"requests":6,"last7dTokens":24,
                      "last7dRequests":2,"daily7d":[{"date":"2026-12-05","tokens":24,"requests":2}]}},
                      {"username":"Bartek","role":"viewer","clientName":null,"tokenUsage":null}]}
                """.trimIndent()
                "/agent-lb/api/users/audit" ->
                    """{"ok":true,"auditLog":[{"timestamp":1800000000000,"action":"user.login","actor":"Ania","target":"Ania","role":"operator","details":"station=Laptop"}]}"""
                else -> error("Unexpected URL: ${request.url}")
            }
        }

        val users = api.fetchUsers(config)
        val ania = users.first()
        assertEquals(UserRole.OPERATOR, ania.role)
        assertTrue(ania.disabled)
        assertEquals("Laptop", ania.clientName)
        assertEquals(3L, ania.loginCount)
        assertEquals(1800000000000L, ania.lastLoginAt)
        assertEquals(3000000001L, ania.tokenUsage?.totalTokens)
        assertEquals(24L, ania.tokenUsage?.last7dTokens)
        assertEquals(2L, ania.tokenUsage?.last7dRequests)
        assertEquals("2026-12-05", ania.tokenUsage?.daily7d?.single()?.date)
        assertNull(users.last().tokenUsage)
        assertFalse(users.last().disabled)

        val login = api.fetchUserAudit(config).single()
        assertEquals("user.login", login.action)
        assertEquals("Ania", login.target)
        assertEquals("Ania", login.actor)
        assertEquals(1800000000000L, login.timestamp)
    }

    @Test
    fun readsStationNamesFromMaskedKeyList() = runTest {
        val api = api { request ->
            assertEquals("GET", request.method)
            assertEquals("/agent-lb/api/keys", request.url.encodedPath)
            """{"ok":true,"keys":[{"name":"Laptop","maskedKey":"••••"},{"name":"Telefon"},{"name":"Laptop"}]}"""
        }
        assertEquals(listOf("Laptop", "Telefon"), api.fetchStationNames(config))
    }

    @Test
    fun sendsSeparateUserMutationsAndExplicitlyClearsStationOnUpdate() = runTest {
        val requests = mutableListOf<Pair<String, String>>()
        val api = api { request ->
            assertEquals("POST", request.method)
            val buffer = Buffer()
            checkNotNull(request.body).writeTo(buffer)
            requests += request.url.encodedPath to buffer.readUtf8()
            """{"ok":true}"""
        }

        api.createUser(config, "Ania", "example-password", UserRole.VIEWER, "Laptop")
        api.updateUser(config, "Ania", UserRole.OPERATOR, clientName = "", disabled = true)
        api.updateUser(config, "Ania", disabled = false)
        api.resetUserPassword(config, "Ania", "different-example-password")
        api.revokeUserSessions(config, "Ania")
        api.deleteUser(config, "Ania")

        assertEquals(
            listOf(
                "/agent-lb/api/users" to """{"username":"Ania","password":"example-password","role":"viewer","clientName":"Laptop"}""",
                "/agent-lb/api/users/update" to """{"username":"Ania","role":"operator","clientName":null,"disabled":true}""",
                "/agent-lb/api/users/update" to """{"username":"Ania","disabled":false}""",
                "/agent-lb/api/users/update" to """{"username":"Ania","password":"different-example-password"}""",
                "/agent-lb/api/users/revoke" to """{"username":"Ania"}""",
                "/agent-lb/api/users/delete" to """{"username":"Ania"}""",
            ).map { (path, body) -> path to api.json.parseToJsonElement(body) },
            requests.map { (path, body) -> path to api.json.parseToJsonElement(body) },
        )
    }

    private fun api(response: (Request) -> String): AgentLbApiClient {
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("test-api-key", request.header("x-api-key"))
            Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .body(response(request).toResponseBody())
                .build()
        }.build()
        return AgentLbApiClient(http)
    }
}
